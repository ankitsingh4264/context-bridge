use serde::{Deserialize, Serialize};

pub const MOOD_ANGRY_THRESHOLD: u64 = 55_000;
pub const MOOD_ANGRY_PCT: u64 = 80;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessKind {
    Antigravity,
    ClaudeCode,
    Codex,
    Fixture,
}

impl HarnessKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            HarnessKind::Antigravity => "antigravity",
            HarnessKind::ClaudeCode => "claude_code",
            HarnessKind::Codex => "codex",
            HarnessKind::Fixture => "fixture",
        }
    }

    pub fn from_db_str(s: &str) -> Self {
        match s {
            "antigravity" => HarnessKind::Antigravity,
            "claude_code" => HarnessKind::ClaudeCode,
            "codex" => HarnessKind::Codex,
            _ => HarnessKind::Fixture,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DensityLevel {
    Full,
    Balanced,
    Compact,
    Minimal,
}

impl DensityLevel {
    pub fn as_str(&self) -> &'static str {
        match self {
            DensityLevel::Full => "full",
            DensityLevel::Balanced => "balanced",
            DensityLevel::Compact => "compact",
            DensityLevel::Minimal => "minimal",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoopRisk {
    None,
    Warn,
    Critical,
}

impl LoopRisk {
    pub fn as_str(&self) -> &'static str {
        match self {
            LoopRisk::None => "none",
            LoopRisk::Warn => "warn",
            LoopRisk::Critical => "critical",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TargetHarness {
    Antigravity,
    ClaudeCode,
}

impl TargetHarness {
    pub fn as_str(&self) -> &'static str {
        match self {
            TargetHarness::Antigravity => "antigravity",
            TargetHarness::ClaudeCode => "claude_code",
        }
    }

    pub fn rules_filename(&self) -> &'static str {
        match self {
            TargetHarness::Antigravity => "GEMINI.md",
            TargetHarness::ClaudeCode => "CLAUDE.md",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChunkId {
    Goal,
    Files,
    Decisions,
    Pitfalls,
    Secrets,
    Logs,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LoopKind {
    ExactRepeat,
    AlternatingCycle,
    ReadThrash,
    StderrStagnation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopSignal {
    pub risk: LoopRisk,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<LoopKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub count: u32,
}

impl LoopSignal {
    pub fn none() -> Self {
        Self {
            risk: LoopRisk::None,
            kind: None,
            reason: None,
            count: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryChunk {
    pub id: ChunkId,
    pub label: String,
    pub note: String,
    pub base_tokens: u64,
    pub kept: bool,
    pub locked: bool,
    pub items: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub id: String,
    pub harness: HarnessKind,
    pub native_session_id: String,
    pub title: String,
    pub workspace_path: String,
    pub git_branch: String,
    pub model: String,
    pub transcript_path: String,
    pub active_input_tokens: u64,
    pub active_output_tokens: u64,
    pub active_total_tokens: u64,
    pub context_window_size: u64,
    pub usable_window_size: u64,
    pub cumulative_input_tokens: u64,
    pub cumulative_cache_create_tokens: u64,
    pub cumulative_cache_read_tokens: u64,
    pub cumulative_output_tokens: u64,
    pub cumulative_total_tokens: u64,
    pub cache_hit_ratio: f64,
    pub est_cost_usd: f64,
    pub log_noise_tokens: u64,
    pub log_noise_pct: f64,
    pub secrets_detected: u64,
    pub secret_types: Vec<String>,
    pub just_compacted: bool,
    pub loop_signal: LoopSignal,
    pub chunks: Vec<MemoryChunk>,
    pub is_live: bool,
    pub last_activity_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRequest {
    pub session_id: String,
    pub kept_chunks: Vec<ChunkId>,
    pub density: DensityLevel,
    pub target_harness: TargetHarness,
    pub save_pitfalls_to_rules: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerbatimTurn {
    pub role: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPacket {
    pub id: String,
    pub source_session_id: String,
    pub source_harness: HarnessKind,
    pub target_harness: TargetHarness,
    pub workspace_path: String,
    pub git_branch: String,
    pub density: DensityLevel,
    pub goal: String,
    pub done_with_proof: Vec<String>,
    pub next_steps: Vec<String>,
    pub decisions: Vec<String>,
    pub ruled_out: Vec<String>,
    pub open_questions: Vec<String>,
    pub files: Vec<String>,
    pub verify_cmd: String,
    pub verbatim_tail: Vec<VerbatimTurn>,
    pub rendered_md: String,
    pub est_tokens: u64,
    pub original_tokens: u64,
    pub reduction_pct: f64,
    pub secrets_masked: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules_saved_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules_saved_count: Option<u64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffSummary {
    pub id: String,
    pub source_harness: HarnessKind,
    pub workspace_path: String,
    pub goal: String,
    pub est_tokens: u64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationRecord {
    pub id: i64,
    pub session_id: Option<String>,
    pub workspace_path: String,
    pub harness: HarnessKind,
    pub kind: String,
    pub title: String,
    pub narrative: String,
    pub facts: Vec<String>,
    pub files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verify_cmd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_ref: Option<String>,
    pub content_hash: String,
    pub superseded_by: Option<i64>,
    pub est_tokens: u64,
    pub created_at: i64,
    pub deleted_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInstallResult {
    pub antigravity_plugin_dir: String,
    pub antigravity_installed: bool,
    pub claude_code_detected: bool,
    pub claude_code_command: String,
    pub db_path: String,
}
