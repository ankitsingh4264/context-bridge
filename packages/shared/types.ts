export type HarnessKind = "antigravity" | "claude_code" | "codex" | "fixture";

export type DensityLevel = "full" | "balanced" | "compact" | "minimal";

export type LoopRisk = "none" | "warn" | "critical";

export type TargetHarness = "antigravity" | "claude_code";

export type ChunkId =
  | "goal"
  | "files"
  | "decisions"
  | "pitfalls"
  | "secrets"
  | "logs";

export interface LoopSignal {
  risk: LoopRisk;
  kind?: "exact_repeat" | "alternating_cycle" | "read_thrash" | "stderr_stagnation";
  reason?: string;
  count: number;
}

export interface MemoryChunk {
  id: ChunkId;
  label: string;
  note: string;
  baseTokens: number;
  kept: boolean;
  locked: boolean;
  items: string[];
}

export interface SessionSnapshot {
  id: string;
  harness: HarnessKind;
  nativeSessionId: string;
  title: string;
  workspacePath: string;
  gitBranch: string;
  model: string;
  transcriptPath: string;
  /** Active context window occupancy (latest main-chain post-compact turn, NOT cumulative) */
  activeInputTokens: number;
  activeOutputTokens: number;
  activeTotalTokens: number;
  contextWindowSize: number;
  usableWindowSize: number;
  /** Cumulative billed session totals across all deduplicated turns */
  cumulativeInputTokens: number;
  cumulativeCacheCreateTokens: number;
  cumulativeCacheReadTokens: number;
  cumulativeOutputTokens: number;
  cumulativeTotalTokens: number;
  cacheHitRatio: number;
  estCostUsd: number;
  /** Bloat & hygiene breakdown */
  logNoiseTokens: number;
  logNoisePct: number;
  secretsDetected: number;
  secretTypes: string[];
  justCompacted: boolean;
  loopSignal: LoopSignal;
  chunks: MemoryChunk[];
  isLive: boolean;
  lastActivityAt: number;
}

export interface HandoffRequest {
  sessionId: string;
  keptChunks: ChunkId[];
  density: DensityLevel;
  targetHarness: TargetHarness;
  savePitfallsToRules: boolean;
}

export interface HandoffPacket {
  id: string;
  sourceSessionId: string;
  sourceHarness: HarnessKind;
  targetHarness: TargetHarness;
  workspacePath: string;
  gitBranch: string;
  density: DensityLevel;
  goal: string;
  doneWithProof: string[];
  nextSteps: string[];
  decisions: string[];
  ruledOut: string[];
  openQuestions: string[];
  files: string[];
  verifyCmd: string;
  verbatimTail: Array<{ role: "user" | "assistant"; text: string }>;
  renderedMd: string;
  estTokens: number;
  originalTokens: number;
  reductionPct: number;
  secretsMasked: number;
  rulesSavedPath?: string;
  rulesSavedCount?: number;
  createdAt: number;
}

export interface HandoffSummary {
  id: string;
  sourceHarness: HarnessKind;
  workspacePath: string;
  goal: string;
  estTokens: number;
  createdAt: number;
}

export interface ObservationRecord {
  id: number;
  sessionId: string | null;
  workspacePath: string;
  harness: HarnessKind;
  kind: "decision" | "dead_end" | "bugfix" | "file_change" | "command" | "note";
  title: string;
  narrative: string;
  facts: string[];
  files: string[];
  verifyCmd?: string;
  rawRef?: string;
  contentHash: string;
  supersededBy?: number | null;
  estTokens: number;
  createdAt: number;
  deletedAt?: number | null;
}

export interface PluginInstallResult {
  antigravityPluginDir: string;
  antigravityInstalled: boolean;
  claudeCodeDetected: boolean;
  claudeCodeCommand: string;
  dbPath: string;
}

export const MOOD_ANGRY_THRESHOLD = 55_000;
export const MOOD_ANGRY_PCT = 80;
