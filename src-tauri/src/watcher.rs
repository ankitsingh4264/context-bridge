use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::{DateTime, Utc};
use notify::{Event, RecursiveMode, Watcher};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::hygiene::{
    detect_doom_loop, estimate_tokens, is_ignored_artifact_path, is_transient_infra_error,
    is_verification_command, prune_log_output, scrub_secrets, strip_antigravity_tool_header,
    unquote_arg_string, unwrap_user_input, SessionContextDetails, ToolCallEvent,
};
use crate::models::{
    ChunkId, HarnessKind, LoopKind, LoopRisk, LoopSignal, MemoryChunk, SessionSnapshot,
    VerbatimTurn,
};

#[derive(Debug, Clone)]
pub struct SessionEntry {
    pub snapshot: SessionSnapshot,
    pub details: SessionContextDetails,
}

#[derive(Debug, Clone)]
pub struct AntigravityMeta {
    pub conversation_id: String,
    pub title: String,
    pub workspace_path: String,
    pub transcript_path: String,
    pub is_live: bool,
    pub last_activity_at: i64,
}

pub fn model_window_sizes(model: &str) -> (u64, u64) {
    let m = model.to_lowercase();
    if m.contains("hydrogen") {
        (250_000, 200_000)
    } else if m.contains("carbon") {
        (500_000, 380_000)
    } else if m.contains("neon") || m.contains("opus-5-5") || m.contains("helium") {
        (1_000_000, 540_000)
    } else {
        (200_000, 160_000)
    }
}

pub fn estimate_cost_usd(
    model: &str,
    input_tokens: u64,
    cache_create_5m: u64,
    cache_create_1h: u64,
    cache_read: u64,
    output_tokens: u64,
) -> f64 {
    let m = model.to_lowercase();
    let (in_rate, out_rate) = if m.contains("opus") {
        (15.0, 75.0)
    } else if m.contains("haiku") || m.contains("flash") || m.contains("hydrogen") {
        (0.8, 4.0)
    } else if m.contains("neon") || m.contains("sonnet") || m.contains("carbon") {
        (3.0, 15.0)
    } else {
        (2.5, 10.0)
    };

    let c5_rate = in_rate * 1.25;
    let c1_rate = in_rate * 2.0;
    let cr_rate = in_rate * 0.1;

    let cost = (input_tokens as f64 * in_rate
        + cache_create_5m as f64 * c5_rate
        + cache_create_1h as f64 * c1_rate
        + cache_read as f64 * cr_rate
        + output_tokens as f64 * out_rate)
        / 1_000_000.0;

    (cost * 10_000.0).round() / 10_000.0
}

fn read_git_branch(workspace_path: &str) -> String {
    if workspace_path.is_empty() {
        return "main".to_string();
    }
    let head_path = Path::new(workspace_path).join(".git").join("HEAD");
    if let Ok(content) = fs::read_to_string(head_path) {
        let trimmed = content.trim();
        if let Some(branch) = trimmed.strip_prefix("ref: refs/heads/") {
            if !branch.is_empty() {
                return branch.to_string();
            }
        } else if trimmed.chars().count() >= 7 {
            return trimmed.chars().take(7).collect();
        }
    }
    "main".to_string()
}

fn parse_timestamp_ms(raw: &str) -> Option<i64> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw.trim()) {
        return Some(dt.timestamp_millis());
    }
    // Antigravity SQLite DATETIME format: "2026-12-30 13:18:43.025136+00:00"
    let normalized = raw.trim().replace(' ', "T");
    if let Ok(dt) = DateTime::parse_from_rfc3339(&normalized) {
        return Some(dt.timestamp_millis());
    }
    None
}

fn decode_file_uri(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed.strip_prefix("file://").unwrap_or(trimmed);
    let decoded = urlencoding::decode(stripped)
        .map(|cow| cow.into_owned())
        .unwrap_or_else(|_| stripped.to_string());
    if decoded.is_empty() {
        None
    } else {
        Some(decoded)
    }
}

fn resolve_antigravity_workspace(workspace_uris: &str, project_id: &str, home: &Path) -> String {
    if !workspace_uris.trim().is_empty() {
        if let Ok(arr) = serde_json::from_str::<Vec<String>>(workspace_uris) {
            for uri in arr {
                if let Some(path) = decode_file_uri(&uri) {
                    return path;
                }
            }
        } else if let Some(path) = decode_file_uri(workspace_uris) {
            return path;
        }
    }

    if !project_id.trim().is_empty() && project_id != "outside-of-project" {
        let project_json = home
            .join(".gemini")
            .join("config")
            .join("projects")
            .join(format!("{project_id}.json"));
        if let Ok(raw) = fs::read_to_string(project_json) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(resources) = v
                    .get("projectResources")
                    .and_then(|pr| pr.get("resources"))
                    .and_then(|r| r.as_array())
                {
                    for res in resources {
                        let uri = res
                            .get("folderUri")
                            .and_then(|u| u.as_str())
                            .or_else(|| {
                                res.get("gitFolder")
                                    .and_then(|gf| gf.get("folderUri"))
                                    .and_then(|u| u.as_str())
                            });
                        if let Some(u) = uri {
                            if let Some(path) = decode_file_uri(u) {
                                return path;
                            }
                        }
                    }
                }
            }
        }
    }

    String::new()
}

fn extract_path_from_args(args: &Value) -> Option<String> {
    for key in [
        "Path",
        "path",
        "file_path",
        "filePath",
        "TargetFile",
        "AbsolutePath",
        "DirectoryPath",
    ] {
        if let Some(p) = args.get(key).and_then(|v| v.as_str()) {
            let unquoted = unquote_arg_string(p);
            if !unquoted.is_empty() {
                return Some(unquoted);
            }
        }
    }
    None
}

fn extract_command_from_args(args: &Value) -> Option<String> {
    for key in ["CommandLine", "command", "cmd"] {
        if let Some(raw) = args.get(key).and_then(|v| v.as_str()) {
            let unquoted = unquote_arg_string(raw);
            if !unquoted.is_empty() {
                return Some(unquoted);
            }
        }
    }
    None
}

fn classify_tool_call(name: &str, args: &Value) -> (bool, bool, Option<String>, String) {
    let lower = name.to_lowercase();
    let is_read = lower.contains("read")
        || lower.contains("view")
        || lower.contains("grep")
        || lower.contains("glob")
        || lower.contains("list");
    let is_edit = lower.contains("edit")
        || lower.contains("write")
        || lower.contains("replace")
        || lower.contains("patch");
    let file_path = extract_path_from_args(args);

    let args_norm = if let Some(cmd) = extract_command_from_args(args) {
        cmd.split_whitespace().collect::<Vec<_>>().join(" ")
    } else if let Some(ref p) = file_path {
        p.clone()
    } else {
        let s = args.to_string();
        s.chars().take(140).collect()
    };

    (is_read, is_edit, file_path, args_norm)
}

/// Normalizes a candidate file path against `workspace_path` and filters out internal
/// harness/artifact directories (`.system_generated`, `browser_sandbox`, etc.) and
/// files outside the workspace.
fn normalize_workspace_file(raw: &str, workspace_path: &str) -> Option<String> {
    let unquoted = unquote_arg_string(raw);
    let cleaned = if let Some(decoded) = decode_file_uri(&unquoted) {
        decoded
    } else {
        unquoted
    };
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || is_ignored_artifact_path(trimmed) {
        return None;
    }

    let ws_trimmed = workspace_path.trim().trim_end_matches('/');
    if !ws_trimmed.is_empty() {
        let ws_dir = Path::new(ws_trimmed);
        let ws_exists = ws_dir.is_dir();

        if trimmed == ws_trimmed {
            return None;
        }

        let prefix = format!("{ws_trimmed}/");
        if let Some(rel) = trimmed.strip_prefix(&prefix) {
            let rel_clean = rel.trim_start_matches("./");
            if rel_clean.is_empty() || is_ignored_artifact_path(rel_clean) {
                return None;
            }
            if ws_exists && !ws_dir.join(rel_clean).is_file() {
                return None;
            }
            return Some(rel_clean.to_string());
        }

        // Reject absolute / home paths outside the active workspace
        if trimmed.starts_with('/') || trimmed.starts_with("~/") {
            return None;
        }

        let rel_clean = trimmed.trim_start_matches("./");
        if rel_clean.is_empty() || is_ignored_artifact_path(rel_clean) {
            return None;
        }
        if ws_exists && !ws_dir.join(rel_clean).is_file() {
            return None;
        }
        return Some(rel_clean.to_string());
    }

    let rel_clean = trimmed.trim_start_matches("./");
    if rel_clean.is_empty() || is_ignored_artifact_path(rel_clean) {
        return None;
    }
    Some(rel_clean.to_string())
}

fn push_unique_capped(target: &mut Vec<String>, item: String, max_len: usize) {
    let trimmed = item.trim();
    if trimmed.is_empty() || target.len() >= max_len {
        return;
    }
    let norm = trimmed.to_lowercase();
    if !target.iter().any(|existing| existing.to_lowercase() == norm) {
        target.push(trimmed.to_string());
    }
}

fn strip_bullet_prefix(line: &str) -> &str {
    let t = line.trim();
    for prefix in ["- ", "* ", "• "] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return rest.trim();
        }
    }
    t
}

fn strip_label_prefix<'a>(line: &'a str, labels: &[&str]) -> Option<&'a str> {
    let lower = line.to_lowercase();
    for label in labels {
        if lower.starts_with(label) {
            let rest = &line[label.len()..];
            if let Some(after_colon) = rest.trim_start().strip_prefix(':') {
                let body = after_colon.trim();
                if !body.is_empty() {
                    return Some(body);
                }
            }
        }
    }
    None
}

fn extract_structured_assistant_lines(
    clean: &str,
    decisions: &mut Vec<String>,
    pitfalls: &mut Vec<String>,
    done_with_proof: &mut Vec<String>,
    next_steps: &mut Vec<String>,
    open_questions: &mut Vec<String>,
) {
    for raw_line in clean.lines() {
        let line = strip_bullet_prefix(raw_line);
        if line.len() < 8 {
            continue;
        }
        let lower = line.to_lowercase();

        if let Some(val) = strip_label_prefix(
            line,
            &["decision", "architecture", "constraint", "chosen", "rule"],
        ) {
            push_unique_capped(decisions, val.to_string(), 8);
        } else if line.chars().count() <= 200
            && (lower.contains("decided to ")
                || lower.contains(" instead of ")
                || lower.contains("must never ")
                || lower.contains("must use "))
        {
            push_unique_capped(decisions, line.to_string(), 8);
        }

        if let Some(val) = strip_label_prefix(
            line,
            &["ruled-out", "ruled out", "dead-end", "dead end", "avoid", "pitfall"],
        ) {
            if !is_transient_infra_error(val) {
                push_unique_capped(pitfalls, val.to_string(), 8);
            }
        } else if lower.starts_with("do not:") && !is_transient_infra_error(line) {
            push_unique_capped(pitfalls, line.to_string(), 8);
        }

        if let Some(val) = strip_label_prefix(line, &["done", "completed", "verified", "proof"]) {
            push_unique_capped(done_with_proof, val.to_string(), 8);
        }

        if let Some(val) = strip_label_prefix(line, &["next", "next step", "todo", "remaining"]) {
            push_unique_capped(next_steps, val.to_string(), 8);
        }

        if let Some(val) =
            strip_label_prefix(line, &["open question", "question", "unresolved"])
        {
            push_unique_capped(open_questions, val.to_string(), 6);
        }
    }
}

fn is_ad_hoc_inspection_command(cmd: &str) -> bool {
    let lower = cmd.trim().to_lowercase();
    lower.contains('\n')
        || lower.starts_with("swift -e")
        || lower.starts_with("python3 -c")
        || lower.starts_with("python -c")
        || lower.starts_with("python3 - <<")
        || lower.starts_with("python - <<")
        || lower.starts_with("ps ")
        || lower.starts_with("lsof ")
        || lower.starts_with("pkill ")
}

fn pick_high_signal_error_line(body: &str) -> Option<String> {
    let cleaned = strip_antigravity_tool_header(body);
    let non_empty: Vec<&str> = cleaned
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if non_empty.is_empty() {
        return None;
    }

    for line in &non_empty {
        let lower = line.to_lowercase();
        if lower.contains("assertionerror")
            || lower.contains("typeerror")
            || lower.contains("referenceerror")
            || lower.contains("syntaxerror")
            || lower.contains("panicked at")
            || lower.contains("error[e")
            || lower.contains("error:")
            || lower.starts_with("fail ")
            || lower.contains("failed:")
        {
            return Some((*line).to_string());
        }
    }

    non_empty.first().map(|s| (*s).to_string())
}

#[derive(Debug, Clone)]
struct PendingToolCall {
    event_idx: usize,
    command: Option<String>,
}

/// Parses an Antigravity `transcript.jsonl` payload cleanly.
/// CRITICAL RULE: Active context MUST come from the latest `PLANNER_RESPONSE`
/// (`input_tokens + cache_read_tokens + output_tokens`), NEVER from `CHECKPOINT`.
pub fn parse_antigravity_transcript(jsonl: &str, meta: &AntigravityMeta) -> SessionEntry {
    // Deduplicate defensively by step_index (LWW)
    let mut steps: BTreeMap<i64, Value> = BTreeMap::new();
    for (idx, line) in jsonl.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
            let step_idx = v
                .get("step_index")
                .and_then(|s| s.as_i64())
                .unwrap_or(idx as i64);
            steps.insert(step_idx, v);
        }
    }

    let mut latest_planner_step: Option<i64> = None;
    let mut latest_checkpoint_step: Option<i64> = None;
    let mut active_input_tokens: u64 = 0;
    let mut active_output_tokens: u64 = 0;
    let mut model = String::from("gemini-4-neon-high");

    let mut cum_input: u64 = 0;
    let mut cum_cache_read: u64 = 0;
    let mut cum_output: u64 = 0;

    let mut secrets_detected: u64 = 0;
    let mut secret_types: BTreeSet<String> = BTreeSet::new();

    let mut log_noise_tokens: u64 = 0;
    let mut total_log_tokens: u64 = 0;

    let mut goal = String::new();
    let mut files_modified: BTreeSet<String> = BTreeSet::new();
    let mut files_read: BTreeSet<String> = BTreeSet::new();
    let mut decisions: Vec<String> = Vec::new();
    let mut pitfalls: Vec<String> = Vec::new();
    let mut done_with_proof: Vec<String> = Vec::new();
    let mut next_steps: Vec<String> = Vec::new();
    let mut open_questions: Vec<String> = Vec::new();
    let mut verify_cmd = String::new();
    let mut log_snippets: Vec<String> = Vec::new();
    let mut verbatim_tail: Vec<VerbatimTurn> = Vec::new();
    let mut tool_events: Vec<ToolCallEvent> = Vec::new();
    let mut pending_tools: VecDeque<PendingToolCall> = VecDeque::new();
    let mut latest_ts_ms = meta.last_activity_at;

    for (step_idx, rec) in &steps {
        let rec_type = rec.get("type").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(ts) = rec.get("created_at").and_then(|v| v.as_str()) {
            if let Some(ms) = parse_timestamp_ms(ts) {
                latest_ts_ms = latest_ts_ms.max(ms);
            }
        }

        let in_tok = rec.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
        let cache_tok = rec
            .get("cache_read_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let out_tok = rec
            .get("output_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        match rec_type {
            "PLANNER_RESPONSE" => {
                if let Some(m) = rec.get("model").and_then(|v| v.as_str()) {
                    if !m.is_empty() {
                        model = m.to_string();
                    }
                }
                cum_input += in_tok;
                cum_cache_read += cache_tok;
                cum_output += out_tok;

                if in_tok + cache_tok > 0 {
                    active_input_tokens = in_tok + cache_tok;
                    active_output_tokens = out_tok;
                    latest_planner_step = Some(*step_idx);
                }

                if let Some(content) = rec.get("content").and_then(|v| v.as_str()) {
                    let scrub = scrub_secrets(content);
                    secrets_detected += scrub.count;
                    for t in scrub.types {
                        secret_types.insert(t);
                    }
                    let clean = scrub.sanitized.trim();
                    if !clean.is_empty() {
                        verbatim_tail.push(VerbatimTurn {
                            role: "assistant".to_string(),
                            text: clean.to_string(),
                        });
                        extract_structured_assistant_lines(
                            clean,
                            &mut decisions,
                            &mut pitfalls,
                            &mut done_with_proof,
                            &mut next_steps,
                            &mut open_questions,
                        );
                    }
                }

                if let Some(calls) = rec.get("tool_calls").and_then(|v| v.as_array()) {
                    for call in calls {
                        let name = call.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                        let args = call.get("args").unwrap_or(&Value::Null);
                        let (is_read, is_edit, file_path, args_norm) =
                            classify_tool_call(name, args);

                        let normalized_file = file_path
                            .as_deref()
                            .and_then(|p| normalize_workspace_file(p, &meta.workspace_path));
                        if let Some(ref rel) = normalized_file {
                            if is_edit {
                                files_modified.insert(rel.clone());
                            } else if is_read {
                                files_read.insert(rel.clone());
                            }
                        }

                        let mut scrubbed_cmd: Option<String> = None;
                        if let Some(cmd) = extract_command_from_args(args) {
                            let scrub = scrub_secrets(&cmd);
                            secrets_detected += scrub.count;
                            for t in scrub.types {
                                secret_types.insert(t);
                            }
                            let c = scrub.sanitized;
                            if is_verification_command(&c) {
                                verify_cmd = c.clone();
                            }
                            scrubbed_cmd = Some(c);
                        }

                        let event_idx = tool_events.len();
                        tool_events.push(ToolCallEvent {
                            name: name.to_string(),
                            args_norm,
                            file_path: normalized_file.or(file_path),
                            is_read,
                            is_edit,
                            is_error: false,
                            error_text: None,
                        });
                        pending_tools.push_back(PendingToolCall {
                            event_idx,
                            command: scrubbed_cmd,
                        });
                    }
                }
            }
            "CHECKPOINT" => {
                // Count checkpoint call toward cumulative spend, NEVER active context!
                cum_input += in_tok;
                cum_cache_read += cache_tok;
                cum_output += out_tok;
                latest_checkpoint_step = Some(*step_idx);
            }
            "USER_INPUT" => {
                if let Some(content) = rec.get("content").and_then(|v| v.as_str()) {
                    let scrub = scrub_secrets(content);
                    secrets_detected += scrub.count;
                    for t in scrub.types {
                        secret_types.insert(t);
                    }
                    let unwrapped = unwrap_user_input(&scrub.sanitized);
                    if !unwrapped.is_empty() {
                        if goal.is_empty() {
                            if let Some(first) = unwrapped
                                .lines()
                                .map(str::trim)
                                .find(|l| !l.is_empty())
                            {
                                goal = first.chars().take(220).collect();
                            }
                        }
                        verbatim_tail.push(VerbatimTurn {
                            role: "user".to_string(),
                            text: unwrapped,
                        });
                    }
                }
            }
            "ERROR_MESSAGE" => {
                // Harness/API transport error record: scrub secrets for telemetry only,
                // never treat transient API/MCP/network errors as coding dead ends.
                for field in ["error", "content"] {
                    if let Some(raw) = rec.get(field).and_then(|v| v.as_str()) {
                        let scrub = scrub_secrets(raw);
                        secrets_detected += scrub.count;
                        for t in scrub.types {
                            secret_types.insert(t);
                        }
                    }
                }
            }
            "GENERIC" => {
                let pending = pending_tools.pop_front();
                let exit_code = rec.get("exit_code").and_then(|v| v.as_i64());
                let err_str = rec.get("error").and_then(|v| v.as_str()).unwrap_or("");
                let content_str = rec.get("content").and_then(|v| v.as_str()).unwrap_or("");

                let combined = if !err_str.is_empty() {
                    err_str
                } else {
                    content_str
                };
                if !combined.is_empty() {
                    let scrub = scrub_secrets(combined);
                    secrets_detected += scrub.count;
                    for t in scrub.types {
                        secret_types.insert(t);
                    }
                    let raw_tok = estimate_tokens(&scrub.sanitized);
                    total_log_tokens += raw_tok;
                    let stripped = strip_antigravity_tool_header(&scrub.sanitized);
                    let (pruned, saved) = prune_log_output(&stripped);
                    log_noise_tokens += saved + (raw_tok.saturating_sub(estimate_tokens(&pruned)));
                    // Also count verbose shell output above 400 tokens as partial log noise
                    if raw_tok > 400 && saved == 0 {
                        log_noise_tokens += raw_tok * 6 / 10;
                    }

                    let is_err = exit_code.map(|c| c != 0).unwrap_or(false) || !err_str.is_empty();

                    if is_err {
                        let is_infra = is_transient_infra_error(err_str)
                            || is_transient_infra_error(&scrub.sanitized)
                            || is_transient_infra_error(&pruned);

                        if !is_infra {
                            if let Some(ref p) = pending {
                                if let Some(ev) = tool_events.get_mut(p.event_idx) {
                                    ev.is_error = true;
                                    ev.error_text = Some(pruned.clone());
                                }
                            } else if let Some(last_ev) = tool_events.last_mut() {
                                last_ev.is_error = true;
                                last_ev.error_text = Some(pruned.clone());
                            } else {
                                tool_events.push(ToolCallEvent {
                                    name: "command".to_string(),
                                    args_norm: "stderr".to_string(),
                                    file_path: None,
                                    is_read: false,
                                    is_edit: false,
                                    is_error: true,
                                    error_text: Some(pruned.clone()),
                                });
                            }

                            let from_ad_hoc = pending
                                .as_ref()
                                .and_then(|p| p.command.as_deref())
                                .map(is_ad_hoc_inspection_command)
                                .unwrap_or(false);

                            if !from_ad_hoc {
                                let err_line = if !err_str.trim().is_empty() {
                                    Some(err_str.trim().to_string())
                                } else {
                                    pick_high_signal_error_line(&pruned)
                                };
                                if let Some(line) = err_line {
                                    if !is_transient_infra_error(&line) {
                                        let msg = format!("Failed: {}", line.trim());
                                        push_unique_capped(&mut pitfalls, msg, 8);
                                    }
                                }
                            }
                            if log_snippets.len() < 4 && !pruned.is_empty() {
                                log_snippets.push(pruned);
                            }
                        }
                    } else if exit_code == Some(0) {
                        if let Some(cmd) = pending.as_ref().and_then(|p| p.command.as_deref()) {
                            if is_verification_command(cmd) {
                                push_unique_capped(
                                    &mut done_with_proof,
                                    format!("Command passed (exit 0): `{cmd}`"),
                                    6,
                                );
                            }
                        } else if let Some(line) = stripped
                            .lines()
                            .map(str::trim)
                            .find(|l| !l.is_empty() && *l != "OK" && !l.starts_with("Showing lines "))
                        {
                            push_unique_capped(
                                &mut done_with_proof,
                                format!("Command passed (exit 0): {line}"),
                                6,
                            );
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let just_compacted = match (latest_checkpoint_step, latest_planner_step) {
        (Some(cp), Some(pl)) => cp > pl,
        (Some(_), None) => true,
        _ => false,
    };

    let active_total_tokens = active_input_tokens + active_output_tokens;
    let cum_total = cum_input + cum_cache_read + cum_output;
    let cache_denom = (cum_input + cum_cache_read).max(1) as f64;
    let cache_hit_ratio = ((cum_cache_read as f64 / cache_denom) * 1000.0).round() / 1000.0;
    let (context_window_size, usable_window_size) = model_window_sizes(&model);
    let est_cost_usd = estimate_cost_usd(&model, cum_input, 0, 0, cum_cache_read, cum_output);

    let loop_signal = detect_doom_loop(&tool_events);

    let effective_noise = log_noise_tokens.min(active_total_tokens);
    let log_noise_pct = if active_total_tokens > 0 {
        ((effective_noise as f64 / active_total_tokens as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    if goal.is_empty() {
        goal = meta.title.clone();
    }
    if next_steps.is_empty() {
        next_steps.push("Resume active task from verified workspace state and run verify command.".into());
    }
    let mut files_vec: Vec<String> = files_modified.iter().cloned().collect();
    for f in &files_read {
        if !files_modified.contains(f) {
            files_vec.push(f.clone());
        }
    }

    if done_with_proof.is_empty() && !files_vec.is_empty() {
        done_with_proof.push(format!(
            "Inspected/updated {} workspace files in current session",
            files_vec.len()
        ));
    }

    let chunks = build_chunks_for_session(
        &goal,
        &files_vec,
        &decisions,
        &pitfalls,
        secrets_detected,
        effective_noise.max(total_log_tokens / 2),
        active_total_tokens,
    );

    let git_branch = read_git_branch(&meta.workspace_path);

    let snapshot = SessionSnapshot {
        id: format!("antigravity:{}", meta.conversation_id),
        harness: HarnessKind::Antigravity,
        native_session_id: meta.conversation_id.clone(),
        title: if meta.title.trim().is_empty() {
            goal.chars().take(64).collect()
        } else {
            meta.title.clone()
        },
        workspace_path: meta.workspace_path.clone(),
        git_branch,
        model,
        transcript_path: meta.transcript_path.clone(),
        active_input_tokens,
        active_output_tokens,
        active_total_tokens,
        context_window_size,
        usable_window_size,
        cumulative_input_tokens: cum_input,
        cumulative_cache_create_tokens: 0,
        cumulative_cache_read_tokens: cum_cache_read,
        cumulative_output_tokens: cum_output,
        cumulative_total_tokens: cum_total,
        cache_hit_ratio,
        est_cost_usd,
        log_noise_tokens: effective_noise,
        log_noise_pct,
        secrets_detected,
        secret_types: secret_types.into_iter().collect(),
        just_compacted,
        loop_signal,
        chunks,
        is_live: meta.is_live,
        last_activity_at: latest_ts_ms,
    };

    let details = SessionContextDetails {
        goal,
        done_with_proof,
        next_steps,
        open_questions,
        verify_cmd,
        verbatim_tail,
        log_snippets,
    };

    SessionEntry { snapshot, details }
}

/// Scans real Antigravity sessions from `~/.gemini/antigravity/conversation_summaries.db` (READ-ONLY).
pub fn scan_antigravity_sessions(home: &Path) -> Vec<SessionEntry> {
    let ag_dir = home.join(".gemini").join("antigravity");
    let db_path = ag_dir.join("conversation_summaries.db");
    if !db_path.exists() {
        return Vec::new();
    }

    let conn = match Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };
    let _ = conn.busy_timeout(Duration::from_millis(1200));

    let mut stmt = match conn.prepare(
        r#"
        SELECT conversation_id, title, step_count, last_modified_time, last_user_input_time,
               workspace_uris, status, project_id, not_fully_idle
        FROM conversation_summaries
        WHERE nesting_depth = 0 AND killed = 0
        ORDER BY
          (CASE WHEN status = 'CASCADE_RUN_STATUS_RUNNING' THEN 2
                WHEN not_fully_idle = 1 THEN 1
                ELSE 0 END) DESC,
          last_modified_time DESC
        LIMIT 8
        "#,
    ) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };

    let rows = match stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?.unwrap_or_default(),
            row.get::<_, Option<String>>(3)?.unwrap_or_default(),
            row.get::<_, Option<String>>(5)?.unwrap_or_default(),
            row.get::<_, Option<String>>(6)?.unwrap_or_default(),
            row.get::<_, Option<String>>(7)?.unwrap_or_default(),
            row.get::<_, Option<i64>>(8)?.unwrap_or(0),
        ))
    }) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };

    let mut entries = Vec::new();
    for row in rows.flatten() {
        let (conv_id, title, last_mod, workspace_uris, status, project_id, not_fully_idle) = row;
        let transcript_file = ag_dir
            .join("brain")
            .join(&conv_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");

        if !transcript_file.exists() {
            continue;
        }
        let jsonl = match fs::read_to_string(&transcript_file) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let workspace_path = resolve_antigravity_workspace(&workspace_uris, &project_id, home);
        let last_activity_at = parse_timestamp_ms(&last_mod).unwrap_or_else(|| {
            fs::metadata(&transcript_file)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or_else(|| Utc::now().timestamp_millis())
        });

        let meta = AntigravityMeta {
            conversation_id: conv_id,
            title,
            workspace_path,
            transcript_path: transcript_file.to_string_lossy().to_string(),
            is_live: status == "CASCADE_RUN_STATUS_RUNNING" || not_fully_idle != 0,
            last_activity_at,
        };

        let entry = parse_antigravity_transcript(&jsonl, &meta);
        if entry.snapshot.active_total_tokens > 0 || entry.snapshot.is_live {
            entries.push(entry);
        }
    }

    entries
}

#[derive(Debug, Clone)]
struct ClaudeTurn {
    order: usize,
    is_sidechain: bool,
    compact_seq: u64,
    model: String,
    input_tokens: u64,
    cache_create_total: u64,
    cache_create_5m: u64,
    cache_create_1h: u64,
    cache_read_tokens: u64,
    output_tokens: u64,
    cost_usd: Option<f64>,
    stop_reason: Option<String>,
}

/// Parses a Claude Code JSONL transcript with:
/// - Last-Write-Wins (LWW) deduplication on `${message.id}:${requestId}`
/// - Exclusion of `isSidechain`, `isApiErrorMessage`, `<synthetic>` from active context
/// - Active context reset on `subtype == "compact_boundary"`
/// - Additive Anthropic cache math (`input + cache_create + cache_read`)
pub fn parse_claude_code_transcript(
    jsonl: &str,
    session_id_fallback: &str,
    transcript_path: &str,
) -> Option<SessionEntry> {
    let mut dedup_turns: HashMap<String, ClaudeTurn> = HashMap::new();
    let mut compact_seq: u64 = 0;
    let mut saw_main_turn_after_compact = false;

    let mut native_session_id = session_id_fallback.to_string();
    let mut workspace_path = String::new();
    let mut git_branch = String::new();
    let mut latest_model = String::from("claude-sonnet-4-6");
    let mut last_activity_at: i64 = 0;

    let mut secrets_detected: u64 = 0;
    let mut secret_types: BTreeSet<String> = BTreeSet::new();
    let mut log_noise_tokens: u64 = 0;

    let mut goal = String::new();
    let mut files_modified: BTreeSet<String> = BTreeSet::new();
    let mut files_read: BTreeSet<String> = BTreeSet::new();
    let mut decisions: Vec<String> = Vec::new();
    let mut pitfalls: Vec<String> = Vec::new();
    let mut done_with_proof: Vec<String> = Vec::new();
    let mut next_steps: Vec<String> = Vec::new();
    let mut open_questions: Vec<String> = Vec::new();
    let mut verify_cmd = String::new();
    let mut verbatim_tail: Vec<VerbatimTurn> = Vec::new();
    let mut log_snippets: Vec<String> = Vec::new();
    let mut tool_events: Vec<ToolCallEvent> = Vec::new();

    for (line_idx, line) in jsonl.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let rec: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };

        if let Some(sid) = rec.get("sessionId").and_then(|v| v.as_str()) {
            if !sid.is_empty() {
                native_session_id = sid.to_string();
            }
        }
        if workspace_path.is_empty() {
            if let Some(cwd) = rec.get("cwd").and_then(|v| v.as_str()) {
                if !cwd.is_empty() {
                    workspace_path = cwd.to_string();
                }
            }
        }
        if let Some(br) = rec.get("gitBranch").and_then(|v| v.as_str()) {
            if !br.is_empty() {
                git_branch = br.to_string();
            }
        }
        if let Some(ts) = rec.get("timestamp").and_then(|v| v.as_str()) {
            if let Some(ms) = parse_timestamp_ms(ts) {
                last_activity_at = last_activity_at.max(ms);
            }
        }

        let rec_type = rec.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let subtype = rec.get("subtype").and_then(|v| v.as_str()).unwrap_or("");
        let is_sidechain = rec
            .get("isSidechain")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let is_api_error = rec
            .get("isApiErrorMessage")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        if rec_type == "system" && subtype == "compact_boundary" {
            compact_seq += 1;
            saw_main_turn_after_compact = false;
            continue;
        }

        if rec_type == "user" && !is_sidechain {
            if let Some(msg) = rec.get("message") {
                if let Some(content_str) = msg.get("content").and_then(|c| c.as_str()) {
                    let scrub = scrub_secrets(content_str);
                    secrets_detected += scrub.count;
                    for t in scrub.types {
                        secret_types.insert(t);
                    }
                    let clean = unwrap_user_input(&scrub.sanitized);
                    if !clean.is_empty() {
                        if goal.is_empty() {
                            if let Some(first) = clean.lines().map(str::trim).find(|l| !l.is_empty()) {
                                goal = first.chars().take(220).collect();
                            }
                        }
                        verbatim_tail.push(VerbatimTurn {
                            role: "user".to_string(),
                            text: clean,
                        });
                    }
                } else if let Some(blocks) = msg.get("content").and_then(|c| c.as_array()) {
                    for b in blocks {
                        let btype = b.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        if btype == "tool_result" {
                            let is_err = b
                                .get("is_error")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let txt = b
                                .get("content")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if !txt.is_empty() {
                                let scrub = scrub_secrets(txt);
                                secrets_detected += scrub.count;
                                for t in scrub.types {
                                    secret_types.insert(t);
                                }
                                let (pruned, saved) = prune_log_output(&scrub.sanitized);
                                log_noise_tokens += saved;
                                if is_err && !is_transient_infra_error(&pruned) {
                                    if let Some(last_ev) = tool_events.last_mut() {
                                        last_ev.is_error = true;
                                        last_ev.error_text = Some(pruned.clone());
                                    }
                                    if let Some(line) = pick_high_signal_error_line(&pruned) {
                                        if !is_transient_infra_error(&line) {
                                            push_unique_capped(
                                                &mut pitfalls,
                                                format!("Failed: {}", line.trim()),
                                                8,
                                            );
                                        }
                                    }
                                    if log_snippets.len() < 4 {
                                        log_snippets.push(pruned);
                                    }
                                }
                            }
                        } else if btype == "text" {
                            if let Some(txt) = b.get("text").and_then(|v| v.as_str()) {
                                let scrub = scrub_secrets(txt);
                                secrets_detected += scrub.count;
                                for t in scrub.types {
                                    secret_types.insert(t);
                                }
                                let clean = unwrap_user_input(&scrub.sanitized);
                                if !clean.is_empty() {
                                    if goal.is_empty() {
                                        if let Some(first) = clean.lines().map(str::trim).find(|l| !l.is_empty()) {
                                            goal = first.chars().take(220).collect();
                                        }
                                    }
                                    verbatim_tail.push(VerbatimTurn {
                                        role: "user".to_string(),
                                        text: clean,
                                    });
                                }
                            }
                        }
                    }
                }
            }
            continue;
        }

        if rec_type != "assistant" || is_api_error {
            continue;
        }

        let msg = match rec.get("message") {
            Some(m) => m,
            None => continue,
        };
        let model = msg
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or("claude-sonnet-4-6");
        if model == "<synthetic>" {
            continue;
        }

        // Inspect content blocks (tool_use + text) on main chain
        if !is_sidechain {
            if let Some(blocks) = msg.get("content").and_then(|c| c.as_array()) {
                for b in blocks {
                    let btype = b.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if btype == "tool_use" {
                        let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("tool");
                        let input = b.get("input").unwrap_or(&Value::Null);
                        let (is_read, is_edit, file_path, args_norm) =
                            classify_tool_call(name, input);
                        let normalized_file = file_path
                            .as_deref()
                            .and_then(|p| normalize_workspace_file(p, &workspace_path));
                        if let Some(ref rel) = normalized_file {
                            if is_edit {
                                files_modified.insert(rel.clone());
                            } else if is_read {
                                files_read.insert(rel.clone());
                            }
                        }
                        if let Some(cmd) = extract_command_from_args(input) {
                            let scrubbed = scrub_secrets(&cmd).sanitized;
                            if is_verification_command(&scrubbed) {
                                verify_cmd = scrubbed;
                            }
                        }
                        tool_events.push(ToolCallEvent {
                            name: name.to_string(),
                            args_norm,
                            file_path: normalized_file.or(file_path),
                            is_read,
                            is_edit,
                            is_error: false,
                            error_text: None,
                        });
                    } else if btype == "text" {
                        if let Some(txt) = b.get("text").and_then(|v| v.as_str()) {
                            let scrub = scrub_secrets(txt);
                            secrets_detected += scrub.count;
                            for t in scrub.types {
                                secret_types.insert(t);
                            }
                            let clean = scrub.sanitized.trim();
                            if !clean.is_empty() {
                                verbatim_tail.push(VerbatimTurn {
                                    role: "assistant".to_string(),
                                    text: clean.to_string(),
                                });
                                extract_structured_assistant_lines(
                                    clean,
                                    &mut decisions,
                                    &mut pitfalls,
                                    &mut done_with_proof,
                                    &mut next_steps,
                                    &mut open_questions,
                                );
                            }
                        }
                    }
                }
            }
        }

        let usage = match msg.get("usage") {
            Some(u) if u.is_object() => u,
            _ => continue,
        };

        let msg_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
        let req_id = rec.get("requestId").and_then(|v| v.as_str()).unwrap_or("");
        let uuid = rec.get("uuid").and_then(|v| v.as_str()).unwrap_or("");

        let dedup_key = if !msg_id.is_empty() && !req_id.is_empty() {
            format!("{msg_id}:{req_id}")
        } else if !msg_id.is_empty() {
            msg_id.to_string()
        } else if !uuid.is_empty() {
            uuid.to_string()
        } else {
            format!("line:{line_idx}")
        };

        let input_tokens = usage
            .get("input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let cache_create_total = usage
            .get("cache_creation_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let cache_read_tokens = usage
            .get("cache_read_input_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let output_tokens = usage
            .get("output_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        let cc_obj = usage.get("cache_creation");
        let cache_create_5m = cc_obj
            .and_then(|c| c.get("ephemeral_5m_input_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(cache_create_total);
        let cache_create_1h = cc_obj
            .and_then(|c| c.get("ephemeral_1h_input_tokens"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        let stop_reason = msg
            .get("stop_reason")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let cost_usd = rec.get("costUSD").and_then(|v| v.as_f64());

        let new_turn = ClaudeTurn {
            order: line_idx,
            is_sidechain,
            compact_seq,
            model: model.to_string(),
            input_tokens,
            cache_create_total,
            cache_create_5m,
            cache_create_1h,
            cache_read_tokens,
            output_tokens,
            cost_usd,
            stop_reason: stop_reason.clone(),
        };

        // Last-Write-Wins upsert (prefer non-null stop_reason or higher output_tokens)
        let should_replace = match dedup_turns.get(&dedup_key) {
            None => true,
            Some(prev) => {
                new_turn.stop_reason.is_some()
                    || prev.stop_reason.is_none()
                    || new_turn.output_tokens >= prev.output_tokens
            }
        };
        if should_replace {
            dedup_turns.insert(dedup_key, new_turn);
        }

        if !is_sidechain {
            latest_model = model.to_string();
            saw_main_turn_after_compact = true;
        }
    }

    if dedup_turns.is_empty() && compact_seq == 0 {
        return None;
    }

    // Active context = latest !is_sidechain turn at current compact_seq
    let latest_main = dedup_turns
        .values()
        .filter(|t| !t.is_sidechain && t.compact_seq == compact_seq)
        .max_by_key(|t| t.order);

    let (active_input_tokens, active_output_tokens) = match latest_main {
        Some(t) => (
            t.input_tokens + t.cache_create_total + t.cache_read_tokens,
            t.output_tokens,
        ),
        None => (0, 0),
    };
    let active_total_tokens = active_input_tokens + active_output_tokens;
    let just_compacted = compact_seq > 0 && !saw_main_turn_after_compact;

    let mut cum_input: u64 = 0;
    let mut cum_cache_create: u64 = 0;
    let mut cum_cache_read: u64 = 0;
    let mut cum_output: u64 = 0;
    let mut est_cost: f64 = 0.0;

    for t in dedup_turns.values() {
        cum_input += t.input_tokens;
        cum_cache_create += t.cache_create_total;
        cum_cache_read += t.cache_read_tokens;
        cum_output += t.output_tokens;
        est_cost += t.cost_usd.unwrap_or_else(|| {
            estimate_cost_usd(
                &t.model,
                t.input_tokens,
                t.cache_create_5m,
                t.cache_create_1h,
                t.cache_read_tokens,
                t.output_tokens,
            )
        });
    }

    let cum_total = cum_input + cum_cache_create + cum_cache_read + cum_output;
    let cache_denom = (cum_input + cum_cache_create + cum_cache_read).max(1) as f64;
    let cache_hit_ratio = ((cum_cache_read as f64 / cache_denom) * 1000.0).round() / 1000.0;
    let (context_window_size, usable_window_size) = model_window_sizes(&latest_model);
    let loop_signal = detect_doom_loop(&tool_events);

    if git_branch.is_empty() {
        git_branch = read_git_branch(&workspace_path);
    }
    if last_activity_at == 0 {
        last_activity_at = Utc::now().timestamp_millis();
    }
    let now_ms = Utc::now().timestamp_millis();
    let is_live = now_ms.saturating_sub(last_activity_at) < 5 * 60 * 1000;

    if goal.is_empty() {
        let short_id: String = native_session_id.chars().take(8).collect();
        goal = format!("Claude Code session {short_id}");
    }
    let mut files_vec: Vec<String> = files_modified.iter().cloned().collect();
    for f in &files_read {
        if !files_modified.contains(f) {
            files_vec.push(f.clone());
        }
    }
    if done_with_proof.is_empty() && !files_vec.is_empty() {
        done_with_proof.push(format!(
            "Tracked {} workspace files across deduplicated turns",
            files_vec.len()
        ));
    }
    if next_steps.is_empty() {
        next_steps.push("Continue in fresh chat with distilled handoff packet.".into());
    }
    let effective_noise = log_noise_tokens.min(active_total_tokens);
    let log_noise_pct = if active_total_tokens > 0 {
        ((effective_noise as f64 / active_total_tokens as f64) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    let chunks = build_chunks_for_session(
        &goal,
        &files_vec,
        &decisions,
        &pitfalls,
        secrets_detected,
        effective_noise,
        active_total_tokens,
    );

    let snapshot = SessionSnapshot {
        id: format!("claude_code:{native_session_id}"),
        harness: HarnessKind::ClaudeCode,
        native_session_id,
        title: goal.chars().take(64).collect(),
        workspace_path,
        git_branch,
        model: latest_model,
        transcript_path: transcript_path.to_string(),
        active_input_tokens,
        active_output_tokens,
        active_total_tokens,
        context_window_size,
        usable_window_size,
        cumulative_input_tokens: cum_input,
        cumulative_cache_create_tokens: cum_cache_create,
        cumulative_cache_read_tokens: cum_cache_read,
        cumulative_output_tokens: cum_output,
        cumulative_total_tokens: cum_total,
        cache_hit_ratio,
        est_cost_usd: (est_cost * 10_000.0).round() / 10_000.0,
        log_noise_tokens: effective_noise,
        log_noise_pct,
        secrets_detected,
        secret_types: secret_types.into_iter().collect(),
        just_compacted,
        loop_signal,
        chunks,
        is_live,
        last_activity_at,
    };

    let details = SessionContextDetails {
        goal,
        done_with_proof,
        next_steps,
        open_questions,
        verify_cmd,
        verbatim_tail,
        log_snippets,
    };

    Some(SessionEntry { snapshot, details })
}

pub fn claude_project_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs_out = Vec::new();
    if let Ok(env_dirs) = std::env::var("CLAUDE_CONFIG_DIR") {
        for raw in env_dirs.split(',') {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                dirs_out.push(PathBuf::from(trimmed).join("projects"));
            }
        }
    }
    dirs_out.push(home.join(".config").join("claude").join("projects"));
    dirs_out.push(home.join(".claude").join("projects"));
    dirs_out
}

/// Scans Claude Code JSONL transcripts in priority order (`CLAUDE_CONFIG_DIR` -> `~/.config/claude/projects/` -> `~/.claude/projects/`).
/// Gracefully returns empty if Claude Code is not installed on this machine.
pub fn scan_claude_code_sessions(home: &Path) -> Vec<SessionEntry> {
    let mut candidate_files: Vec<(SystemTime, PathBuf)> = Vec::new();
    let mut seen_dirs: BTreeSet<PathBuf> = BTreeSet::new();

    for root in claude_project_dirs(home) {
        if !root.exists() || !root.is_dir() || !seen_dirs.insert(root.clone()) {
            continue;
        }
        let Ok(proj_entries) = fs::read_dir(&root) else {
            continue;
        };
        for proj in proj_entries.flatten() {
            let p = proj.path();
            if !p.is_dir() {
                continue;
            }
            let Ok(files) = fs::read_dir(&p) else {
                continue;
            };
            for f in files.flatten() {
                let fp = f.path();
                let name = fp.file_name().and_then(|s| s.to_str()).unwrap_or("");
                if !name.ends_with(".jsonl") || name.starts_with("agent-") {
                    continue;
                }
                let mtime = f
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(UNIX_EPOCH);
                candidate_files.push((mtime, fp));
            }
        }
    }

    candidate_files.sort_by(|a, b| b.0.cmp(&a.0));
    candidate_files.truncate(8);

    let mut entries = Vec::new();
    for (_, path) in candidate_files {
        let Ok(content) = fs::read_to_string(&path) else {
            continue;
        };
        let fallback_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("claude-session");
        if let Some(entry) =
            parse_claude_code_transcript(&content, fallback_id, &path.to_string_lossy())
        {
            entries.push(entry);
        }
    }

    entries
}

fn build_chunks_for_session(
    goal: &str,
    files: &[String],
    decisions: &[String],
    pitfalls: &[String],
    secrets_detected: u64,
    log_noise_tokens: u64,
    active_total_tokens: u64,
) -> Vec<MemoryChunk> {
    let goal_tok = estimate_tokens(goal).max(320);
    let files_tok = files
        .iter()
        .map(|f| estimate_tokens(f) + 12)
        .sum::<u64>()
        .max(480);
    let dec_tok = decisions
        .iter()
        .map(|d| estimate_tokens(d) + 20)
        .sum::<u64>()
        .max(420);
    let pit_tok = pitfalls
        .iter()
        .map(|p| estimate_tokens(p) + 20)
        .sum::<u64>()
        .max(360);
    let logs_tok = log_noise_tokens.max(active_total_tokens.saturating_sub(goal_tok + files_tok + dec_tok + pit_tok));

    vec![
        MemoryChunk {
            id: ChunkId::Goal,
            label: "Goal".into(),
            note: "Active task & immediate next step".into(),
            base_tokens: goal_tok,
            kept: true,
            locked: false,
            items: vec![goal.to_string()],
        },
        MemoryChunk {
            id: ChunkId::Files,
            label: "Files".into(),
            note: format!("{} exact paths + verify command", files.len()),
            base_tokens: files_tok,
            kept: true,
            locked: false,
            items: files.to_vec(),
        },
        MemoryChunk {
            id: ChunkId::Decisions,
            label: "Decisions".into(),
            note: "Architecture choices & rationale".into(),
            base_tokens: dec_tok,
            kept: true,
            locked: false,
            items: decisions.to_vec(),
        },
        MemoryChunk {
            id: ChunkId::Pitfalls,
            label: "Pitfalls".into(),
            note: "Ruled-out dead ends & loop traps".into(),
            base_tokens: pit_tok,
            kept: true,
            locked: false,
            items: pitfalls.to_vec(),
        },
        MemoryChunk {
            id: ChunkId::Secrets,
            label: "Secrets".into(),
            note: if secrets_detected > 0 {
                format!("{secrets_detected} masked before export")
            } else {
                "Auto-scrubbed (always on)".into()
            },
            base_tokens: 0,
            kept: true,
            locked: true,
            items: if secrets_detected > 0 {
                vec![format!("{secrets_detected} secret values masked automatically")]
            } else {
                vec!["Zero raw credentials detected; scrubber armed".into()]
            },
        },
        MemoryChunk {
            id: ChunkId::Logs,
            label: "Logs".into(),
            note: "Verbose test/build stdout noise".into(),
            base_tokens: logs_tok,
            kept: false,
            locked: false,
            items: vec!["Verbose terminal & retry output (dropped by default)".into()],
        },
    ]
}

/// Built-in realistic demo sessions so users can test every mood, doom-loop alert,
/// secret redaction badge, density tier, and transfer flow immediately.
pub fn builtin_demo_sessions() -> Vec<SessionEntry> {
    let now = Utc::now().timestamp_millis();
    let workspace = "~/projects/context-bridge";

    let ag_bloated = SessionEntry {
        snapshot: SessionSnapshot {
            id: "fixture:ag-bloated".into(),
            harness: HarnessKind::Fixture,
            native_session_id: "ag-bloated".into(),
            title: "Demo: Antigravity Bloated (72.4k)".into(),
            workspace_path: workspace.into(),
            git_branch: "main".into(),
            model: "gemini-4-neon-high".into(),
            transcript_path: "fixtures/bloated-antigravity.jsonl".into(),
            active_input_tokens: 69_120,
            active_output_tokens: 3_290,
            active_total_tokens: 72_410,
            context_window_size: 200_000,
            usable_window_size: 160_000,
            cumulative_input_tokens: 184_200,
            cumulative_cache_create_tokens: 0,
            cumulative_cache_read_tokens: 612_400,
            cumulative_output_tokens: 18_940,
            cumulative_total_tokens: 815_540,
            cache_hit_ratio: 0.769,
            est_cost_usd: 1.0204,
            log_noise_tokens: 48_620,
            log_noise_pct: 67.1,
            secrets_detected: 2,
            secret_types: vec!["openai_api_key".into(), "google_api_key".into()],
            just_compacted: false,
            loop_signal: LoopSignal {
                risk: LoopRisk::Critical,
                kind: Some(LoopKind::ExactRepeat),
                reason: Some("Repeated failing `npm test` 4x with identical SQLite FTS5 trigger error".into()),
                count: 4,
            },
            chunks: vec![
                MemoryChunk {
                    id: ChunkId::Goal,
                    label: "Goal".into(),
                    note: "Ship Meld floating overlay + MCP bridge".into(),
                    base_tokens: 1_240,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Wire SQLite WAL/FTS5 shared memory store between Tauri 2 Rust backend and stdio MCP server".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Files,
                    label: "Files".into(),
                    note: "6 exact paths + verify cmd".into(),
                    base_tokens: 3_180,
                    kept: true,
                    locked: false,
                    items: vec![
                        "packages/core/store.ts".into(),
                        "packages/core/distiller.ts".into(),
                        "packages/mcp/server.ts".into(),
                        "src-tauri/src/db.rs".into(),
                        "src-tauri/src/watcher.rs".into(),
                        "src/App.tsx".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Decisions,
                    label: "Decisions".into(),
                    note: "4 locked architecture choices".into(),
                    base_tokens: 4_850,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Open ~/.gemini/antigravity/conversation_summaries.db strictly READ-ONLY with SQLITE_OPEN_NO_MUTEX".into(),
                        "Compute Antigravity active context from latest PLANNER_RESPONSE only; ignore CHECKPOINT cache_read_tokens".into(),
                        "Enforce 3-layer progressive disclosure MCP (6 tools <800 schema tokens total)".into(),
                        "Use shared WAL SQLite DB at ~/Library/Application Support/Meld/meld.db with tombstone-safe content_hash".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Pitfalls,
                    label: "Pitfalls".into(),
                    note: "3 dead ends (auto-seeded from loop)".into(),
                    base_tokens: 3_620,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Do not pick newest transcript.jsonl by mtime — 52/62 local chats are nesting_depth=1 subagents".into(),
                        "Do not read active context from CHECKPOINT steps (inflates to ~530k right before compaction reset)".into(),
                        "Do not use external-content FTS5 without BEFORE/AFTER delete triggers or stale rowids cause corrupt matches".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Secrets,
                    label: "Secrets".into(),
                    note: "2 keys masked before export".into(),
                    base_tokens: 0,
                    kept: true,
                    locked: true,
                    items: vec![
                        "Masked openai_api_key ([REDACTED:OPENAI_KEY])".into(),
                        "Masked google_api_key ([REDACTED:GOOGLE_API_KEY])".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Logs,
                    label: "Logs".into(),
                    note: "48.6k tok retry/test stdout noise".into(),
                    base_tokens: 59_520,
                    kept: false,
                    locked: false,
                    items: vec![
                        "4x repeated vitest stack traces & npm build spinner output (dropped by default)".into(),
                    ],
                },
            ],
            is_live: false,
            last_activity_at: now - 12_000,
        },
        details: SessionContextDetails {
            goal: "Wire SQLite WAL/FTS5 shared memory store between Tauri 2 Rust backend and stdio MCP server with lossless handoff packets".into(),
            done_with_proof: vec![
                "Verified Antigravity active context formula against 68 local transcripts (input_tokens + cache_read_tokens + output_tokens)".into(),
                "Implemented 5-table WAL + FTS5 schema with tombstone-safe observation upserts".into(),
                "Secret scrubber verified 100% redaction on OpenAI, Google, Anthropic, GitHub, JWT, PEM, and <private> spans".into(),
            ],
            next_steps: vec![
                "Run `npm test && cargo test` after fixing FTS5 external-content update trigger".into(),
                "Install ~/.gemini/config/plugins/meld/ plugin bundle and verify `meld_get_handoff` from fresh session".into(),
            ],
            open_questions: vec![
                "Should Meld auto-suggest handoff at 75% usable headroom or wait for 55k token threshold?".into(),
            ],
            verify_cmd: "npm test && (cd src-tauri && cargo test)".into(),
            verbatim_tail: vec![
                VerbatimTurn {
                    role: "user".into(),
                    text: "Context is past 72k and vitest keeps failing on the same FTS5 lock — distill the exact decisions, files, and dead ends so I can continue cleanly.".into(),
                },
                VerbatimTurn {
                    role: "assistant".into(),
                    text: "Isolated the root cause to missing FTS5 AFTER UPDATE sync trigger and noisy retry logs (67% of active context). Ready to hand off clean 8-section state.".into(),
                },
            ],
            log_snippets: vec![
                "SqliteError: SQLITE_CORRUPT_VTAB in observations_fts on UPDATE without delete+insert trigger".into(),
            ],
        },
    };

    let cc_bloated = SessionEntry {
        snapshot: SessionSnapshot {
            id: "fixture:cc-bloated".into(),
            harness: HarnessKind::Fixture,
            native_session_id: "cc-bloated".into(),
            title: "Demo: Claude Code Loop (68.9k)".into(),
            workspace_path: workspace.into(),
            git_branch: "feat/claude-lww-parser".into(),
            model: "claude-sonnet-4-6".into(),
            transcript_path: "fixtures/bloated-claude-code.jsonl".into(),
            active_input_tokens: 65_780,
            active_output_tokens: 3_140,
            active_total_tokens: 68_920,
            context_window_size: 200_000,
            usable_window_size: 160_000,
            cumulative_input_tokens: 92_400,
            cumulative_cache_create_tokens: 128_600,
            cumulative_cache_read_tokens: 540_200,
            cumulative_output_tokens: 16_410,
            cumulative_total_tokens: 777_610,
            cache_hit_ratio: 0.71,
            est_cost_usd: 1.1678,
            log_noise_tokens: 44_180,
            log_noise_pct: 64.1,
            secrets_detected: 1,
            secret_types: vec!["anthropic_api_key".into()],
            just_compacted: false,
            loop_signal: LoopSignal {
                risk: LoopRisk::Critical,
                kind: Some(LoopKind::AlternatingCycle),
                reason: Some("Alternating Edit -> Bash cycle repeated 3x on packages/core/parsers/claudeCodeParser.ts".into()),
                count: 3,
            },
            chunks: vec![
                MemoryChunk {
                    id: ChunkId::Goal,
                    label: "Goal".into(),
                    note: "Fix LWW dedup & compact_boundary reset".into(),
                    base_tokens: 1_120,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Ensure Claude Code DAG parser uses Last-Write-Wins on message.id:requestId and resets active window after compact_boundary".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Files,
                    label: "Files".into(),
                    note: "4 exact paths + verify cmd".into(),
                    base_tokens: 2_640,
                    kept: true,
                    locked: false,
                    items: vec![
                        "packages/core/parsers/claudeCodeParser.ts".into(),
                        "packages/core/doomLoop.ts".into(),
                        "src-tauri/src/watcher.rs".into(),
                        "tests/core.test.ts".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Decisions,
                    label: "Decisions".into(),
                    note: "3 parser invariants".into(),
                    base_tokens: 3_980,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Always sum Anthropic input_tokens + cache_creation_input_tokens + cache_read_input_tokens (mutually exclusive)".into(),
                        "Exclude isSidechain=true, isApiErrorMessage=true, and model='<synthetic>' from live context window occupancy".into(),
                        "Prefer JSONL record `cwd` field over reversing hyphenated project directory slugs".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Pitfalls,
                    label: "Pitfalls".into(),
                    note: "2 streaming traps".into(),
                    base_tokens: 2_890,
                    kept: true,
                    locked: false,
                    items: vec![
                        "First-write-wins Set dedup captures partial streaming output_tokens=4 and undercounts output 2-3x".into(),
                        "Do not mix OpenAI subset cached_input_tokens formula with Anthropic additive cache tokens".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Secrets,
                    label: "Secrets".into(),
                    note: "1 key masked before export".into(),
                    base_tokens: 0,
                    kept: true,
                    locked: true,
                    items: vec!["Masked anthropic_api_key ([REDACTED:ANTHROPIC_KEY])".into()],
                },
                MemoryChunk {
                    id: ChunkId::Logs,
                    label: "Logs".into(),
                    note: "44.2k tok retry/diff logs".into(),
                    base_tokens: 58_290,
                    kept: false,
                    locked: false,
                    items: vec!["3x alternating edit/test failure transcripts (dropped by default)".into()],
                },
            ],
            is_live: false,
            last_activity_at: now - 45_000,
        },
        details: SessionContextDetails {
            goal: "Complete Claude Code JSONL parser with LWW streaming dedup and compact_boundary window reset".into(),
            done_with_proof: vec![
                "LWW map keyed by `${message.id}:${requestId}` retains final stop_reason and exact output_tokens".into(),
                "compact_boundary increments epoch so pre-compact turns never inflate active fill".into(),
            ],
            next_steps: vec![
                "Break the alternating Edit/Bash retry loop by transferring clean spec to a fresh Antigravity or Claude Code chat".into(),
                "Verify `npm test` green across both bloated fixtures".into(),
            ],
            open_questions: Vec::new(),
            verify_cmd: "npm test".into(),
            verbatim_tail: vec![
                VerbatimTurn {
                    role: "user".into(),
                    text: "Why is active_output_tokens still showing 4 instead of 842 on streaming chunks?".into(),
                },
                VerbatimTurn {
                    role: "assistant".into(),
                    text: "Switched dedup from first-write-wins to Last-Write-Wins upsert preferring non-null stop_reason.".into(),
                },
            ],
            log_snippets: vec!["AssertionError: expected 4 to equal 842 in streaming dedup test".into()],
        },
    };

    let ag_healthy = SessionEntry {
        snapshot: SessionSnapshot {
            id: "fixture:ag-healthy".into(),
            harness: HarnessKind::Fixture,
            native_session_id: "ag-healthy".into(),
            title: "Demo: Antigravity Healthy (18.4k)".into(),
            workspace_path: workspace.into(),
            git_branch: "main".into(),
            model: "gemini-4-neon-high".into(),
            transcript_path: "fixtures/healthy-antigravity.jsonl".into(),
            active_input_tokens: 17_120,
            active_output_tokens: 1_280,
            active_total_tokens: 18_400,
            context_window_size: 200_000,
            usable_window_size: 160_000,
            cumulative_input_tokens: 24_600,
            cumulative_cache_create_tokens: 0,
            cumulative_cache_read_tokens: 51_200,
            cumulative_output_tokens: 4_120,
            cumulative_total_tokens: 79_920,
            cache_hit_ratio: 0.675,
            est_cost_usd: 0.151,
            log_noise_tokens: 2_150,
            log_noise_pct: 11.7,
            secrets_detected: 0,
            secret_types: Vec::new(),
            just_compacted: false,
            loop_signal: LoopSignal::none(),
            chunks: vec![
                MemoryChunk {
                    id: ChunkId::Goal,
                    label: "Goal".into(),
                    note: "Polish smoked-glass overlay animations".into(),
                    base_tokens: 920,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Verify smooth 248x148 -> 432x672 bottom-right anchored window expansion on macOS".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Files,
                    label: "Files".into(),
                    note: "3 exact paths + verify cmd".into(),
                    base_tokens: 1_480,
                    kept: true,
                    locked: false,
                    items: vec![
                        "src-tauri/src/lib.rs".into(),
                        "src/components/MeldMascot.tsx".into(),
                        "src/styles.css".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Decisions,
                    label: "Decisions".into(),
                    note: "2 clean UI rules".into(),
                    base_tokens: 1_640,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Keep transparent Tauri window backdrop with zero color bleed outside mascot rim and eyes".into(),
                        "Enable set_visible_on_all_workspaces(true) so overlay floats above fullscreen Spaces".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Pitfalls,
                    label: "Pitfalls".into(),
                    note: "0 active traps".into(),
                    base_tokens: 420,
                    kept: true,
                    locked: false,
                    items: vec![
                        "Anchor bottom-right physical coordinates before resizing to prevent window jump on Retina displays".into(),
                    ],
                },
                MemoryChunk {
                    id: ChunkId::Secrets,
                    label: "Secrets".into(),
                    note: "Clean — 0 detected".into(),
                    base_tokens: 0,
                    kept: true,
                    locked: true,
                    items: vec!["Zero credentials present; scrubber armed".into()],
                },
                MemoryChunk {
                    id: ChunkId::Logs,
                    label: "Logs".into(),
                    note: "2.2k tok clean build output".into(),
                    base_tokens: 13_940,
                    kept: false,
                    locked: false,
                    items: vec!["Clean vite + cargo check output".into()],
                },
            ],
            is_live: false,
            last_activity_at: now - 90_000,
        },
        details: SessionContextDetails {
            goal: "Verify smooth bottom-right anchored Tauri 2 window expand/collapse and mascot mood transitions".into(),
            done_with_proof: vec![
                "Confirmed transparent frameless window renders cleanly with macOSPrivateApi enabled".into(),
            ],
            next_steps: vec!["Run final visual check in Tauri dev window".into()],
            open_questions: Vec::new(),
            verify_cmd: "npm run typecheck && npm run build:ui".into(),
            verbatim_tail: vec![
                VerbatimTurn {
                    role: "user".into(),
                    text: "Check that the mascot stays calm green below 55k tokens.".into(),
                },
                VerbatimTurn {
                    role: "assistant".into(),
                    text: "Active context is 18.4k (11.5% of usable window) with zero loop signals — green rim active.".into(),
                },
            ],
            log_snippets: Vec::new(),
        },
    };

    vec![ag_bloated, cc_bloated, ag_healthy]
}

/// Thread-safe registry holding live discovered sessions + built-in demo fixtures.
pub struct SessionRegistry {
    entries: Mutex<Vec<SessionEntry>>,
}

impl SessionRegistry {
    pub fn new() -> Self {
        let reg = Self {
            entries: Mutex::new(Vec::new()),
        };
        reg.refresh();
        reg
    }

    pub fn refresh(&self) -> Vec<SessionEntry> {
        let mut combined = Vec::new();
        if let Some(home) = dirs::home_dir() {
            combined.extend(scan_antigravity_sessions(&home));
            combined.extend(scan_claude_code_sessions(&home));
        }
        combined.extend(builtin_demo_sessions());

        if let Ok(mut guard) = self.entries.lock() {
            *guard = combined.clone();
        }
        combined
    }

    pub fn list_snapshots(&self) -> Vec<SessionSnapshot> {
        let entries = self.refresh();
        entries.into_iter().map(|e| e.snapshot).collect()
    }

    pub fn find_entry(&self, session_id: &str) -> Option<SessionEntry> {
        if let Ok(guard) = self.entries.lock() {
            if let Some(found) = guard.iter().find(|e| e.snapshot.id == session_id) {
                return Some(found.clone());
            }
        }
        let refreshed = self.refresh();
        refreshed.into_iter().find(|e| e.snapshot.id == session_id)
    }

    pub fn has_live_claude_code(&self) -> bool {
        if let Ok(guard) = self.entries.lock() {
            return guard
                .iter()
                .any(|e| e.snapshot.harness == HarnessKind::ClaudeCode && e.snapshot.is_live);
        }
        false
    }
}

/// Spawns a lightweight `notify` filesystem watcher + periodic refresh thread.
/// Emits `"meld://session-update"` to the frontend whenever the active live session changes.
pub fn start_background_watcher(app: AppHandle, registry: Arc<SessionRegistry>) {
    std::thread::spawn(move || {
        let (tx, rx) = std::sync::mpsc::channel::<notify::Result<Event>>();
        let mut watcher = notify::recommended_watcher(move |res| {
            let _ = tx.send(res);
        })
        .ok();

        if let (Some(ref mut w), Some(home)) = (&mut watcher, dirs::home_dir()) {
            let ag_dir = home.join(".gemini").join("antigravity");
            if ag_dir.exists() {
                let _ = w.watch(&ag_dir, RecursiveMode::NonRecursive);
            }
            let ag_brain = ag_dir.join("brain");
            if ag_brain.exists() {
                let _ = w.watch(&ag_brain, RecursiveMode::Recursive);
            }
            for cc_dir in claude_project_dirs(&home) {
                if cc_dir.exists() {
                    let _ = w.watch(&cc_dir, RecursiveMode::Recursive);
                }
            }
        }

        let mut last_sig: Option<(String, u64, i64, LoopRisk)> = None;

        loop {
            // Drain any bursty FSEvents or wake periodically every 2.5s
            let _ = rx.recv_timeout(Duration::from_millis(2500));
            while rx.try_recv().is_ok() {}

            let entries = registry.refresh();
            if let Some(active) = entries
                .iter()
                .find(|e| e.snapshot.is_live)
                .or_else(|| entries.iter().find(|e| e.snapshot.harness != HarnessKind::Fixture))
            {
                let s = &active.snapshot;
                let sig = (
                    s.id.clone(),
                    s.active_total_tokens,
                    s.last_activity_at,
                    s.loop_signal.risk,
                );
                if last_sig.as_ref() != Some(&sig) {
                    last_sig = Some(sig);
                    let _ = app.emit("meld://session-update", s);
                }
            }
        }
    });
}
