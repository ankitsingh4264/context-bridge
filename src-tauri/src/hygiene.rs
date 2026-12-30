use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::Utc;
use regex::Regex;

use crate::models::{
    ChunkId, DensityLevel, HandoffPacket, HandoffRequest, LoopKind, LoopRisk, LoopSignal,
    SessionSnapshot, TargetHarness, VerbatimTurn,
};

#[derive(Debug, Clone)]
pub struct ScrubResult {
    pub sanitized: String,
    pub count: u64,
    pub types: Vec<String>,
}

struct CompiledRules {
    private_span: Regex,
    pem_block: Regex,
    anthropic_key: Regex,
    openai_key: Regex,
    google_key: Regex,
    github_token: Regex,
    aws_key: Regex,
    jwt_token: Regex,
    bearer_token: Regex,
    env_secret: Regex,
    ansi_escape: Regex,
    spinner_line: Regex,
    passing_test_line: Regex,
    xml_meta_blocks: Regex,
    user_request_block: Regex,
    xml_wrapper_line: Regex,
    verify_cmd_pattern: Regex,
    non_verify_cmd_pattern: Regex,
}

fn rules() -> &'static CompiledRules {
    static RULES: OnceLock<CompiledRules> = OnceLock::new();
    RULES.get_or_init(|| CompiledRules {
        private_span: Regex::new(r"(?is)<private>[\s\S]*?</private>").unwrap(),
        pem_block: Regex::new(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
        )
        .unwrap(),
        anthropic_key: Regex::new(r"\bsk-ant-[A-Za-z0-9_\-]{12,}\b").unwrap(),
        openai_key: Regex::new(r"\bsk-(?:proj-|live-|test-|svcacct-)?[A-Za-z0-9_\-]{16,}\b")
            .unwrap(),
        google_key: Regex::new(r"\bAIza[0-9A-Za-z_\-]{20,}\b").unwrap(),
        github_token: Regex::new(
            r"\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,})\b",
        )
        .unwrap(),
        aws_key: Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap(),
        jwt_token: Regex::new(r"\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\b")
            .unwrap(),
        bearer_token: Regex::new(r"(?i)\b(Bearer\s+)([A-Za-z0-9._\-~+/]{12,}=*)").unwrap(),
        env_secret: Regex::new(
            r#"(?im)^(\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET)[A-Z0-9_]*\s*=\s*)(["']?)([^\s"'\r\n#]{6,})(["']?)"#,
        )
        .unwrap(),
        ansi_escape: Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07").unwrap(),
        spinner_line: Regex::new(r"^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\\-]\s+(?:Loading|Compiling|Downloading|Installing|Building|Running)").unwrap(),
        passing_test_line: Regex::new(r"^\s*(?:✓|✔|PASS|ok\s+\d+|test\s+\S+\s+\.\.\.\s+ok)").unwrap(),
        xml_meta_blocks: Regex::new(
            r"(?is)<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?</(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>",
        )
        .unwrap(),
        user_request_block: Regex::new(r"(?is)<USER_REQUEST>([\s\S]*?)</USER_REQUEST>").unwrap(),
        xml_wrapper_line: Regex::new(
            r"(?i)^\s*</?(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>\s*$",
        )
        .unwrap(),
        verify_cmd_pattern: Regex::new(
            r"(?i)(?:^|[;&|]\s*|\s)(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|build(?::[a-z0-9_-]+)?|eval|lint|check)\b|(?:npx\s+)?(?:vitest|jest|pytest|playwright|tsc)\b|cargo\s+(?:test|check|clippy|build)\b|go\s+test\b|make\s+test\b)",
        )
        .unwrap(),
        non_verify_cmd_pattern: Regex::new(
            r"(?i)\b(?:tauri:dev|npm\s+run\s+dev|pnpm\s+dev|yarn\s+dev|vite\s+dev)\b|(?:^|[;&|]\s*)(?:swift\s+-e|python3?\s+-(?:c|-)|ps\s|lsof\s|pkill\s)",
        )
        .unwrap(),
    })
}

/// Decodes Antigravity's double-JSON-encoded string arguments (e.g. `"\"/path/to/file\""`
/// or `"\"export PATH=\\\"...\\\" && npm test\""`) back into clean unescaped strings.
pub fn unquote_arg_string(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        if let Ok(decoded) = serde_json::from_str::<String>(trimmed) {
            return decoded.trim().to_string();
        }
    }
    trimmed.to_string()
}

/// Unwraps Antigravity `<USER_REQUEST>` XML envelopes and strips `<ADDITIONAL_METADATA>`,
/// `<USER_SETTINGS_CHANGE>`, and `<SYSTEM_MESSAGE>` wrapper blocks.
pub fn unwrap_user_input(raw: &str) -> String {
    let r = rules();
    let without_meta = r.xml_meta_blocks.replace_all(raw, "");

    let extracted: Vec<String> = r
        .user_request_block
        .captures_iter(&without_meta)
        .filter_map(|cap| cap.get(1).map(|m| m.as_str().trim().to_string()))
        .filter(|s| !s.is_empty())
        .collect();

    if !extracted.is_empty() {
        return extracted.join("\n").trim().to_string();
    }

    without_meta
        .lines()
        .filter(|line| !r.xml_wrapper_line.is_match(line))
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// Strips Antigravity `GENERIC` tool-result metadata headers (`Created At:`, `Completed At:`,
/// `Command exited with code N.`, `Command output:`, sandbox notice boilerplate).
pub fn strip_antigravity_tool_header(raw: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    let mut in_header = true;

    for line in raw.lines() {
        let trimmed = line.trim();
        if in_header {
            let lower = trimmed.to_lowercase();
            if trimmed.is_empty()
                || lower.starts_with("created at:")
                || lower.starts_with("completed at:")
                || lower.starts_with("command exited with code")
                || lower == "command output:"
                || lower.starts_with("there were sandbox errors")
                || lower.starts_with("tool is running as a background task")
                || lower.starts_with("task description:")
                || lower.starts_with("task logs are available at:")
            {
                continue;
            }
            in_header = false;
        }
        lines.push(line);
    }

    lines.join("\n").trim().to_string()
}

/// Returns true for transient harness/API/network/MCP transport errors that should NEVER
/// be recorded as coding dead ends or persisted into `GEMINI.md` / `CLAUDE.md`.
pub fn is_transient_infra_error(text: &str) -> bool {
    let lower = text.to_lowercase();
    const PATTERNS: &[&str] = &[
        "api error (attempt",
        "stream reading error",
        "connection reset by peer",
        "operation timed out",
        "daily-cloudcode-pa.googleapis.com",
        "streamgeneratecontent",
        "loadcodeassist",
        "read tcp ",
        "dial tcp ",
        "tls handshake timeout",
        "econnreset",
        "etimedout",
        "econnrefused",
        "enotfound",
        "broken pipe",
        "tool call limit",
        "mcp_rate_limit",
        "rate_limit",
        "rate limit",
        "upgrade your plan",
        "quota exceeded",
        "429 too many requests",
        "502 bad gateway",
        "503 service unavailable",
        "rejected by transport",
        "has no sign-in",
        "not authenticated",
        "tool execution was canceled",
        "cancelled by user",
        "canceled by user",
        "there were sandbox errors",
        "operation not permitted",
    ];
    PATTERNS.iter().any(|pat| lower.contains(pat))
}

/// Returns true for internal harness/artifact/build directories that should be excluded from
/// `## 7. Exact Files` in handoff packets.
pub fn is_ignored_artifact_path(path: &str) -> bool {
    let norm = path.replace('\\', "/").to_lowercase();
    const SEGMENTS: &[&str] = &[
        "/.system_generated/",
        "/browser_sandbox/",
        "/.user_uploaded/",
        "/.gemini/antigravity/",
        "/.gemini/config/",
        "/.claude/projects/",
        "/node_modules/",
        "/src-tauri/target/",
        "/target/debug/",
        "/target/release/",
        "/dist/",
        "/dist-mcp/",
        "/.git/",
    ];
    const PREFIXES: &[&str] = &[
        ".system_generated/",
        "browser_sandbox/",
        ".user_uploaded/",
        "node_modules/",
        "src-tauri/target/",
        "target/",
        "dist/",
        "dist-mcp/",
        ".git/",
    ];
    SEGMENTS.iter().any(|s| norm.contains(s))
        || PREFIXES.iter().any(|p| norm.starts_with(p))
}

/// Returns true when a shell command is a genuine terminating verification command
/// (tests, typecheck, build, lint, eval) rather than a dev server or ad-hoc inspection script.
pub fn is_verification_command(cmd: &str) -> bool {
    let clean = unquote_arg_string(cmd);
    if clean.is_empty() || clean.contains('\n') || clean.chars().count() > 260 {
        return false;
    }
    let r = rules();
    if r.non_verify_cmd_pattern.is_match(&clean) {
        return false;
    }
    r.verify_cmd_pattern.is_match(&clean)
}

/// Mandatory deterministic pre-storage and pre-output secret scrubber.
/// Idempotent: already-redacted `[REDACTED:...]` placeholders are never re-counted.
pub fn scrub_secrets(input: &str) -> ScrubResult {
    let r = rules();
    let mut text = input.to_string();
    let mut total_count: u64 = 0;
    let mut detected_types: BTreeSet<String> = BTreeSet::new();

    let mut apply_simple = |re: &Regex, label: &str, replacement: &str, buf: &mut String| {
        let mut local_hits: u64 = 0;
        let replaced = re.replace_all(buf, |caps: &regex::Captures| {
            let m = caps.get(0).map(|x| x.as_str()).unwrap_or("");
            if m.contains("[REDACTED:") {
                m.to_string()
            } else {
                local_hits += 1;
                replacement.to_string()
            }
        });
        if local_hits > 0 {
            total_count += local_hits;
            detected_types.insert(label.to_string());
            *buf = replaced.into_owned();
        }
    };

    apply_simple(&r.private_span, "private_span", "[REDACTED:PRIVATE]", &mut text);
    apply_simple(&r.pem_block, "pem_private_key", "[REDACTED:PEM_KEY]", &mut text);
    apply_simple(&r.anthropic_key, "anthropic_api_key", "[REDACTED:ANTHROPIC_KEY]", &mut text);
    apply_simple(&r.openai_key, "openai_api_key", "[REDACTED:OPENAI_KEY]", &mut text);
    apply_simple(&r.google_key, "google_api_key", "[REDACTED:GOOGLE_API_KEY]", &mut text);
    apply_simple(&r.github_token, "github_token", "[REDACTED:GITHUB_TOKEN]", &mut text);
    apply_simple(&r.aws_key, "aws_access_key", "[REDACTED:AWS_ACCESS_KEY]", &mut text);
    apply_simple(&r.jwt_token, "jwt_token", "[REDACTED:JWT]", &mut text);

    // Bearer token preserves "Bearer " prefix
    {
        let mut local_hits: u64 = 0;
        let replaced = r.bearer_token.replace_all(&text, |caps: &regex::Captures| {
            let prefix = caps.get(1).map(|m| m.as_str()).unwrap_or("Bearer ");
            let val = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            if val.starts_with("[REDACTED:") {
                caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string()
            } else {
                local_hits += 1;
                format!("{prefix}[REDACTED:BEARER_TOKEN]")
            }
        });
        if local_hits > 0 {
            total_count += local_hits;
            detected_types.insert("bearer_token".to_string());
            text = replaced.into_owned();
        }
    }

    // .env key=value secrets
    {
        let mut local_hits: u64 = 0;
        let replaced = r.env_secret.replace_all(&text, |caps: &regex::Captures| {
            let prefix = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let q1 = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let val = caps.get(3).map(|m| m.as_str()).unwrap_or("");
            let q2 = caps.get(4).map(|m| m.as_str()).unwrap_or("");
            if val.starts_with("[REDACTED:") {
                caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string()
            } else {
                local_hits += 1;
                format!("{prefix}{q1}[REDACTED:ENV_SECRET]{q2}")
            }
        });
        if local_hits > 0 {
            total_count += local_hits;
            detected_types.insert("env_secret".to_string());
            text = replaced.into_owned();
        }
    }

    ScrubResult {
        sanitized: text,
        count: total_count,
        types: detected_types.into_iter().collect(),
    }
}

/// Strip ANSI escape sequences, progress spinners, and repetitive passing test spam
/// while keeping error lines and structural summaries intact.
pub fn prune_log_output(raw: &str) -> (String, u64) {
    let r = rules();
    let original_tokens = estimate_tokens(raw);
    let no_ansi = r.ansi_escape.replace_all(raw, "");

    let mut kept_lines: Vec<String> = Vec::new();
    let mut suppressed_pass_count: usize = 0;

    for line in no_ansi.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if r.spinner_line.is_match(line) {
            continue;
        }
        if r.passing_test_line.is_match(line) {
            suppressed_pass_count += 1;
            continue;
        }
        kept_lines.push(line.to_string());
    }

    if suppressed_pass_count > 0 {
        kept_lines.push(format!("[... {suppressed_pass_count} passing lines pruned ...]"));
    }

    let pruned = kept_lines.join("\n");
    let pruned_tokens = estimate_tokens(&pruned);
    let saved_tokens = original_tokens.saturating_sub(pruned_tokens);
    (pruned, saved_tokens)
}

/// Fast BPE-calibrated token estimator (matches cl100k_base closely on code + markdown).
pub fn estimate_tokens(text: &str) -> u64 {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return 0;
    }
    let char_est = (trimmed.chars().count() as f64 / 3.8).ceil() as u64;
    let word_est = (trimmed.split_whitespace().count() as f64 * 1.32).ceil() as u64;
    ((char_est + word_est) / 2).max(1)
}

/// Normalized tool-call event fed into the 4-signal doom-loop detector.
#[derive(Debug, Clone)]
pub struct ToolCallEvent {
    pub name: String,
    pub args_norm: String,
    pub file_path: Option<String>,
    pub is_read: bool,
    pub is_edit: bool,
    pub is_error: bool,
    pub error_text: Option<String>,
}

fn tokenize_error(text: &str) -> HashSet<String> {
    text.to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|tok| {
            tok.len() >= 2 && !tok.chars().all(|c| c.is_ascii_digit())
        })
        .map(|s| s.to_string())
        .collect()
}

pub fn jaccard_similarity(a: &str, b: &str) -> f64 {
    let set_a = tokenize_error(a);
    let set_b = tokenize_error(b);
    if set_a.is_empty() && set_b.is_empty() {
        return 0.0;
    }
    let intersection = set_a.intersection(&set_b).count() as f64;
    let union = set_a.union(&set_b).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        intersection / union
    }
}

/// 4-signal sliding-window doom-loop detector:
/// 1. Period-2 alternating `A -> B -> A -> B` cycle (>= 3 cycles)
/// 2. Stderr stagnation (Jaccard similarity > 0.8 across 3 consecutive errors)
/// 3. Exact tool-call repeat (>= 3 identical tool+args calls)
/// 4. Read thrash (>= 4 reads of the same file with 0 edits)
pub fn detect_doom_loop(events: &[ToolCallEvent]) -> LoopSignal {
    if events.is_empty() {
        return LoopSignal::none();
    }

    let window_start = events.len().saturating_sub(16);
    let window = &events[window_start..];

    // Signal 1: Alternating A -> B -> A -> B cycle (>= 3 pairs = 6 calls)
    if window.len() >= 6 {
        let sigs: Vec<String> = window
            .iter()
            .map(|e| format!("{}:{}", e.name, e.args_norm))
            .collect();
        let mut best_cycles: u32 = 0;
        let mut best_pair: Option<(&str, &str)> = None;

        for start in 0..=sigs.len().saturating_sub(6) {
            let a = &sigs[start];
            let b = &sigs[start + 1];
            if a == b {
                continue;
            }
            let mut cycles: u32 = 1;
            let mut idx = start + 2;
            while idx + 1 < sigs.len() && &sigs[idx] == a && &sigs[idx + 1] == b {
                cycles += 1;
                idx += 2;
            }
            if cycles >= 3 && cycles > best_cycles {
                best_cycles = cycles;
                best_pair = Some((
                    window[start].name.as_str(),
                    window[start + 1].name.as_str(),
                ));
            }
        }

        if let Some((a_name, b_name)) = best_pair {
            return LoopSignal {
                risk: LoopRisk::Critical,
                kind: Some(LoopKind::AlternatingCycle),
                reason: Some(format!(
                    "Alternating {a_name} -> {b_name} cycle repeated {best_cycles}x without convergence"
                )),
                count: best_cycles,
            };
        }
    }

    // Signal 2: Exact tool-call repeat >= 3 (takes priority over stderr stagnation when tool+args are identical)
    let mut counts: HashMap<String, (u32, String, bool)> = HashMap::new();
    for ev in window {
        let key = format!("{}:{}", ev.name, ev.args_norm);
        let entry = counts
            .entry(key)
            .or_insert_with(|| (0, ev.name.clone(), false));
        entry.0 += 1;
        if ev.is_error {
            entry.2 = true;
        }
    }
    if let Some((_, (cnt, tool_name, had_err))) = counts
        .into_iter()
        .filter(|(_, (cnt, _, _))| *cnt >= 3)
        .max_by_key(|(_, (cnt, _, _))| *cnt)
    {
        let risk = if cnt >= 4 || had_err {
            LoopRisk::Critical
        } else {
            LoopRisk::Warn
        };
        return LoopSignal {
            risk,
            kind: Some(LoopKind::ExactRepeat),
            reason: Some(format!(
                "Repeated identical `{tool_name}` invocation {cnt}x in recent window"
            )),
            count: cnt,
        };
    }

    // Signal 3: Stderr Jaccard similarity > 0.8 across 3 consecutive errors (even with varying commands)
    let recent_errors: Vec<&str> = window
        .iter()
        .filter(|e| e.is_error)
        .filter_map(|e| e.error_text.as_deref())
        .filter(|s| !s.trim().is_empty())
        .collect();

    if recent_errors.len() >= 3 {
        let tail = &recent_errors[recent_errors.len() - 3..];
        let j1 = jaccard_similarity(tail[0], tail[1]);
        let j2 = jaccard_similarity(tail[1], tail[2]);
        if j1 > 0.8 && j2 > 0.8 {
            let avg = ((j1 + j2) * 50.0).round() as u32;
            return LoopSignal {
                risk: LoopRisk::Critical,
                kind: Some(LoopKind::StderrStagnation),
                reason: Some(format!(
                    "3 consecutive errors with {avg}% identical stderr fingerprint"
                )),
                count: recent_errors.len() as u32,
            };
        }
    }

    // Signal 4: Read thrash (>= 4 reads of the same file with 0 edits since last edit)
    let mut read_counts: HashMap<&str, u32> = HashMap::new();
    for ev in window {
        if ev.is_edit {
            read_counts.clear();
        } else if ev.is_read {
            if let Some(ref p) = ev.file_path {
                *read_counts.entry(p.as_str()).or_insert(0) += 1;
            }
        }
    }
    if let Some((path, cnt)) = read_counts
        .into_iter()
        .filter(|(_, cnt)| *cnt >= 4)
        .max_by_key(|(_, cnt)| *cnt)
    {
        let short_name = Path::new(path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(path);
        return LoopSignal {
            risk: LoopRisk::Warn,
            kind: Some(LoopKind::ReadThrash),
            reason: Some(format!(
                "Read `{short_name}` {cnt}x with zero edits in between"
            )),
            count: cnt,
        };
    }

    LoopSignal::none()
}

/// Extra deterministic context captured by the watcher to populate the 8-section handoff packet.
#[derive(Debug, Clone, Default)]
pub struct SessionContextDetails {
    pub goal: String,
    pub done_with_proof: Vec<String>,
    pub next_steps: Vec<String>,
    pub open_questions: Vec<String>,
    pub verify_cmd: String,
    pub verbatim_tail: Vec<VerbatimTurn>,
    pub log_snippets: Vec<String>,
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = chars[..max_chars.saturating_sub(1)].iter().collect();
        out.push('…');
        out
    }
}

fn compress_item(s: &str, density: DensityLevel) -> String {
    match density {
        DensityLevel::Full => s.trim().to_string(),
        DensityLevel::Balanced => truncate_str(s.trim(), 200),
        DensityLevel::Compact => truncate_str(s.trim(), 120),
        DensityLevel::Minimal => truncate_str(s.trim(), 78),
    }
}

/// Deterministic 8-section handoff packet builder + 4-tier density compressor.
/// Runs mandatory secret scrubbing on every field and the final rendered Markdown.
pub fn build_handoff_packet(
    session: &SessionSnapshot,
    details: &SessionContextDetails,
    request: &HandoffRequest,
) -> HandoffPacket {
    let kept: HashSet<ChunkId> = request.kept_chunks.iter().copied().collect();
    let keep_goal = kept.contains(&ChunkId::Goal) || kept.is_empty();
    let keep_files = kept.contains(&ChunkId::Files);
    let keep_decisions = kept.contains(&ChunkId::Decisions);
    let keep_pitfalls = kept.contains(&ChunkId::Pitfalls);
    let keep_logs = kept.contains(&ChunkId::Logs);

    let (max_items, max_tail_turns, max_tail_chars) = match request.density {
        DensityLevel::Full => (10usize, 3usize, 560usize),
        DensityLevel::Balanced => (5usize, 2usize, 280usize),
        DensityLevel::Compact => (3usize, 1usize, 160usize),
        DensityLevel::Minimal => (2usize, 0usize, 0usize),
    };

    let chunk_items = |id: ChunkId| -> Vec<String> {
        session
            .chunks
            .iter()
            .find(|c| c.id == id)
            .map(|c| c.items.clone())
            .unwrap_or_default()
    };

    let mut total_secrets_masked = session.secrets_detected;

    let mut scrub_and_count = |raw: &str| -> String {
        let res = scrub_secrets(raw);
        total_secrets_masked += res.count;
        res.sanitized
    };

    let raw_goal_candidate = if !details.goal.trim().is_empty() {
        unwrap_user_input(&details.goal)
    } else if let Some(first) = chunk_items(ChunkId::Goal).first() {
        unwrap_user_input(first)
    } else {
        session.title.clone()
    };
    let raw_goal = if raw_goal_candidate.trim().is_empty() {
        session.title.clone()
    } else {
        raw_goal_candidate
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or(&session.title)
            .to_string()
    };
    let goal = compress_item(&scrub_and_count(&raw_goal), request.density);

    let done_with_proof: Vec<String> = if keep_goal {
        details
            .done_with_proof
            .iter()
            .take(max_items)
            .map(|s| compress_item(&scrub_and_count(s), request.density))
            .collect()
    } else {
        Vec::new()
    };

    let next_steps: Vec<String> = if keep_goal {
        details
            .next_steps
            .iter()
            .take(max_items)
            .map(|s| compress_item(&scrub_and_count(s), request.density))
            .collect()
    } else {
        Vec::new()
    };

    let decisions: Vec<String> = if keep_decisions {
        chunk_items(ChunkId::Decisions)
            .into_iter()
            .take(max_items)
            .map(|s| compress_item(&scrub_and_count(&s), request.density))
            .collect()
    } else {
        Vec::new()
    };

    let mut ruled_out: Vec<String> = if keep_pitfalls {
        chunk_items(ChunkId::Pitfalls)
            .into_iter()
            .filter(|s| !is_transient_infra_error(s))
            .take(max_items)
            .map(|s| compress_item(&scrub_and_count(&s), request.density))
            .collect()
    } else {
        Vec::new()
    };

    // Auto-seed doom-loop signal into Ruled-Out Approaches when Pitfalls are kept
    if keep_pitfalls && session.loop_signal.risk != LoopRisk::None {
        if let Some(ref reason) = session.loop_signal.reason {
            let loop_note = format!("Avoid retry loop: {}", scrub_and_count(reason));
            if !ruled_out
                .iter()
                .any(|x| x.to_lowercase().contains(&reason.to_lowercase()))
            {
                ruled_out.insert(0, compress_item(&loop_note, request.density));
                ruled_out.truncate(max_items);
            }
        }
    }

    let open_questions: Vec<String> = if keep_goal && request.density != DensityLevel::Minimal {
        details
            .open_questions
            .iter()
            .take(max_items.min(3))
            .map(|s| compress_item(&scrub_and_count(s), request.density))
            .collect()
    } else {
        Vec::new()
    };

    // Keep file paths & verify command 100% verbatim (never truncate paths!)
    let files: Vec<String> = if keep_files {
        let file_limit = match request.density {
            DensityLevel::Full => 16,
            DensityLevel::Balanced => 10,
            DensityLevel::Compact => 6,
            DensityLevel::Minimal => 5,
        };
        chunk_items(ChunkId::Files)
            .into_iter()
            .map(|s| unquote_arg_string(&s))
            .filter(|s| !s.is_empty() && !is_ignored_artifact_path(s))
            .take(file_limit)
            .map(|s| scrub_and_count(&s))
            .collect()
    } else {
        Vec::new()
    };

    let verify_cmd = if keep_files || keep_goal {
        let cleaned_cmd = unquote_arg_string(&details.verify_cmd);
        scrub_and_count(&cleaned_cmd)
    } else {
        String::new()
    };

    let verbatim_tail: Vec<VerbatimTurn> = if max_tail_turns > 0 {
        let start = details.verbatim_tail.len().saturating_sub(max_tail_turns);
        details.verbatim_tail[start..]
            .iter()
            .map(|turn| {
                let text_clean = if turn.role == "user" {
                    unwrap_user_input(&turn.text)
                } else {
                    turn.text.clone()
                };
                VerbatimTurn {
                    role: turn.role.clone(),
                    text: truncate_str(&scrub_and_count(&text_clean), max_tail_chars),
                }
            })
            .filter(|turn| !turn.text.trim().is_empty())
            .collect()
    } else {
        Vec::new()
    };

    let pruned_logs: Vec<String> = if keep_logs {
        details
            .log_snippets
            .iter()
            .take(max_items)
            .map(|snippet| {
                let (pruned, _) = prune_log_output(snippet);
                truncate_str(&scrub_and_count(&pruned), 240)
            })
            .collect()
    } else {
        Vec::new()
    };

    drop(scrub_and_count);

    // Render fixed 8-section Markdown packet
    let mut md = String::with_capacity(2048);
    md.push_str("# Meld Handoff Packet\n\n");
    md.push_str(&format!(
        "- **Source**: `{}` ({}) -> **Target**: `{}`\n",
        session.harness.as_str(),
        session.model,
        request.target_harness.as_str()
    ));
    md.push_str(&format!(
        "- **Workspace**: `{}` (branch `{}`)\n",
        session.workspace_path, session.git_branch
    ));
    md.push_str(&format!(
        "- **Density**: `{}` | **Secrets masked**: `{}`\n\n",
        request.density.as_str(),
        total_secrets_masked
    ));

    md.push_str("## 1. Goal\n");
    md.push_str(&format!("{goal}\n\n"));

    md.push_str("## 2. Completed + Verification Proof\n");
    if done_with_proof.is_empty() {
        md.push_str("- (Omitted by selection)\n\n");
    } else {
        for item in &done_with_proof {
            md.push_str(&format!("- {item}\n"));
        }
        md.push('\n');
    }

    md.push_str("## 3. Immediate Next Steps\n");
    if next_steps.is_empty() {
        md.push_str("- Continue from verified workspace state.\n\n");
    } else {
        for (i, item) in next_steps.iter().enumerate() {
            md.push_str(&format!("{}. {item}\n", i + 1));
        }
        md.push('\n');
    }

    md.push_str("## 4. Architectural Decisions + Rationale\n");
    if decisions.is_empty() {
        md.push_str("- (None kept)\n\n");
    } else {
        for item in &decisions {
            md.push_str(&format!("- {item}\n"));
        }
        md.push('\n');
    }

    md.push_str("## 5. Ruled-Out Approaches / Dead Ends\n");
    if ruled_out.is_empty() {
        md.push_str("- (None recorded)\n\n");
    } else {
        for item in &ruled_out {
            md.push_str(&format!("- {item}\n"));
        }
        md.push('\n');
    }

    md.push_str("## 6. Open Questions\n");
    if open_questions.is_empty() {
        md.push_str("- None blocking.\n\n");
    } else {
        for item in &open_questions {
            md.push_str(&format!("- {item}\n"));
        }
        md.push('\n');
    }

    md.push_str("## 7. Exact Files & Verify Command\n");
    if files.is_empty() {
        md.push_str("- (No files selected)\n");
    } else {
        for f in &files {
            md.push_str(&format!("- `{f}`\n"));
        }
    }
    if !verify_cmd.trim().is_empty() {
        md.push_str(&format!("\n**Verify:** `{verify_cmd}`\n\n"));
    } else {
        md.push('\n');
    }

    if !pruned_logs.is_empty() {
        md.push_str("### Selected Log Pointers\n");
        for clean in &pruned_logs {
            md.push_str(&format!("- {clean}\n"));
        }
        md.push('\n');
    }

    md.push_str("## 8. Verbatim Tail\n");
    if verbatim_tail.is_empty() {
        md.push_str("- (Omitted at minimal density)\n");
    } else {
        for turn in &verbatim_tail {
            md.push_str(&format!("**{}:** {}\n\n", turn.role, turn.text));
        }
    }

    // Final safety-net scrub pass on rendered Markdown
    let final_scrub = scrub_secrets(&md);
    total_secrets_masked += final_scrub.count;
    let rendered_md = final_scrub.sanitized;

    let est_tokens = estimate_tokens(&rendered_md);
    let original_tokens = session.active_total_tokens.max(1);
    let reduction_pct = if original_tokens > est_tokens {
        (((original_tokens - est_tokens) as f64 / original_tokens as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    HandoffPacket {
        id: generate_ulid(),
        source_session_id: session.id.clone(),
        source_harness: session.harness,
        target_harness: request.target_harness,
        workspace_path: session.workspace_path.clone(),
        git_branch: session.git_branch.clone(),
        density: request.density,
        goal,
        done_with_proof,
        next_steps,
        decisions,
        ruled_out,
        open_questions,
        files,
        verify_cmd,
        verbatim_tail,
        rendered_md,
        est_tokens,
        original_tokens: session.active_total_tokens,
        reduction_pct,
        secrets_masked: total_secrets_masked,
        rules_saved_path: None,
        rules_saved_count: None,
        created_at: Utc::now().timestamp_millis(),
    }
}

const PITFALLS_START: &str = "<!-- MELD:PITFALLS -->";
const PITFALLS_END: &str = "<!-- /MELD:PITFALLS -->";

/// Safely appends and deduplicates distilled pitfalls into `GEMINI.md` or `CLAUDE.md`
/// under a `<!-- MELD:PITFALLS -->` section, scrubbing secrets and writing atomically.
pub fn append_pitfalls_to_rules(
    workspace_path: &Path,
    target_harness: TargetHarness,
    pitfalls: &[String],
) -> Result<(String, u64), String> {
    if !workspace_path.exists() || !workspace_path.is_dir() {
        return Err(format!(
            "Workspace directory does not exist: {}",
            workspace_path.display()
        ));
    }

    let cleaned: Vec<String> = pitfalls
        .iter()
        .map(|p| scrub_secrets(p).sanitized.trim().to_string())
        .filter(|p| !p.is_empty() && !is_transient_infra_error(p))
        .collect();

    let target_file = workspace_path.join(target_harness.rules_filename());
    let existing = if target_file.exists() {
        fs::read_to_string(&target_file).map_err(|e| format!("Failed reading rules file: {e}"))?
    } else {
        String::new()
    };

    if cleaned.is_empty() {
        return Ok((target_file.to_string_lossy().to_string(), 0));
    }

    let mut existing_bullets: Vec<String> = Vec::new();
    let mut seen_norm: HashSet<String> = HashSet::new();

    let (before, after) = if let Some(start_idx) = existing.find(PITFALLS_START) {
        let after_start = start_idx + PITFALLS_START.len();
        let (section_body, rest) = if let Some(end_rel) = existing[after_start..].find(PITFALLS_END)
        {
            let end_abs = after_start + end_rel;
            (
                &existing[after_start..end_abs],
                &existing[end_abs + PITFALLS_END.len()..],
            )
        } else {
            (&existing[after_start..], "")
        };

        for line in section_body.lines() {
            let trimmed = line.trim();
            if let Some(item) = trimmed.strip_prefix("- ") {
                let norm = item.trim().to_lowercase();
                if !norm.is_empty() && seen_norm.insert(norm) {
                    existing_bullets.push(item.trim().to_string());
                }
            }
        }
        (&existing[..start_idx], rest)
    } else {
        (existing.as_str(), "")
    };

    let mut newly_added: u64 = 0;
    for item in cleaned {
        let norm = item.to_lowercase();
        if seen_norm.insert(norm) {
            existing_bullets.push(item);
            newly_added += 1;
        }
    }

    let mut section = String::new();
    section.push_str(PITFALLS_START);
    section.push_str("\n## Meld Distilled Pitfalls (Do Not Repeat)\n");
    for bullet in &existing_bullets {
        section.push_str(&format!("- {bullet}\n"));
    }
    section.push_str(PITFALLS_END);

    let mut combined = String::new();
    let before_trimmed = before.trim_end();
    if !before_trimmed.is_empty() {
        combined.push_str(before_trimmed);
        combined.push_str("\n\n");
    }
    combined.push_str(&section);
    let after_trimmed = after.trim_start();
    if !after_trimmed.is_empty() {
        combined.push_str("\n\n");
        combined.push_str(after_trimmed);
    } else {
        combined.push('\n');
    }

    // Atomic temp-file + rename write
    let tmp_path = workspace_path.join(format!(
        ".{}.meld.tmp",
        target_harness.rules_filename()
    ));
    fs::write(&tmp_path, combined.as_bytes())
        .map_err(|e| format!("Failed writing temp rules file: {e}"))?;
    fs::rename(&tmp_path, &target_file)
        .map_err(|e| format!("Failed atomically moving rules file: {e}"))?;

    Ok((target_file.to_string_lossy().to_string(), newly_added))
}

/// Generate a 26-character Crockford Base32 ULID without extra crate dependencies.
pub fn generate_ulid() -> String {
    const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);

    // SplitMix64 mixing for 80 bits of randomness
    let mut s1 = now_ms ^ (nanos.wrapping_mul(0x9E37_79B9_7F4A_7C15)) ^ (seq.wrapping_mul(0xBF58_476D_1CE4_E5B9));
    s1 = (s1 ^ (s1 >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    s1 = (s1 ^ (s1 >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    let r1 = s1 ^ (s1 >> 31);

    let mut s2 = r1.wrapping_add(0x9E37_79B9_7F4A_7C15).wrapping_add(seq);
    s2 = (s2 ^ (s2 >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    let r2 = s2 ^ (s2 >> 27);

    let mut out = [0u8; 26];
    // 10 chars timestamp (48 bits)
    let mut t = now_ms;
    for i in (0..10).rev() {
        out[i] = ALPHABET[(t & 31) as usize];
        t >>= 5;
    }
    // 16 chars random (80 bits)
    let mut hi = r1;
    for i in 10..22 {
        out[i] = ALPHABET[(hi & 31) as usize];
        hi >>= 5;
    }
    let mut lo = r2;
    for i in 22..26 {
        out[i] = ALPHABET[(lo & 31) as usize];
        lo >>= 5;
    }

    String::from_utf8(out.to_vec()).unwrap_or_else(|_| format!("MELD{now_ms}{seq}"))
}
