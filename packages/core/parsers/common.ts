import path from "node:path";
import type {
  LoopSignal,
  MemoryChunk,
  SessionSnapshot,
} from "../../shared/types.js";
import type { ToolEvent } from "../doomLoop.js";
import { countTokens } from "../tokenizer.js";

export interface VerbatimTurn {
  role: "user" | "assistant";
  text: string;
  stepIndex?: number;
  timestamp?: number;
}

export interface CommandRecord {
  command: string;
  exitCode?: number;
  errorSummary?: string;
  rawRef?: string;
}

export interface ParsedSessionTranscript {
  snapshot: SessionSnapshot;
  rawTranscriptTokens: number;
  goal: string;
  doneWithProof: string[];
  nextSteps: string[];
  decisions: string[];
  ruledOut: string[];
  openQuestions: string[];
  filesRead: string[];
  filesModified: string[];
  commands: CommandRecord[];
  verifyCmd: string;
  prunedLogs: string[];
  rawRefs: string[];
  toolEvents: ToolEvent[];
  allLoopSignals: LoopSignal[];
  verbatimTurns: VerbatimTurn[];
}

const MODEL_PRICING_PER_M: Array<{
  match: RegExp;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  windowSize: number;
  usableWindowSize: number;
}> = [
  {
    match: /opus/i,
    input: 15,
    output: 75,
    cacheRead: 1.5,
    cacheWrite5m: 18.75,
    cacheWrite1h: 30,
    windowSize: 200_000,
    usableWindowSize: 160_000,
  },
  {
    match: /sonnet/i,
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6,
    windowSize: 200_000,
    usableWindowSize: 160_000,
  },
  {
    match: /haiku/i,
    input: 0.8,
    output: 4,
    cacheRead: 0.08,
    cacheWrite5m: 1,
    cacheWrite1h: 1.6,
    windowSize: 200_000,
    usableWindowSize: 160_000,
  },
  {
    match: /gemini-4-hydrogen/i,
    input: 1.25,
    output: 10,
    cacheRead: 0.125,
    cacheWrite5m: 1.56,
    cacheWrite1h: 2.5,
    windowSize: 200_000,
    usableWindowSize: 160_000,
  },
  {
    match: /gemini-4-carbon/i,
    input: 2.0,
    output: 12,
    cacheRead: 0.2,
    cacheWrite5m: 2.5,
    cacheWrite1h: 4.0,
    windowSize: 400_000,
    usableWindowSize: 320_000,
  },
  {
    match: /gemini-4-neon|gemini-helium|gemini-2\.5-pro|gemini-3/i,
    input: 2.5,
    output: 15,
    cacheRead: 0.25,
    cacheWrite5m: 3.125,
    cacheWrite1h: 5.0,
    windowSize: 1_000_000,
    usableWindowSize: 525_000,
  },
];

export function getModelSpec(model: string) {
  for (const spec of MODEL_PRICING_PER_M) {
    if (spec.match.test(model)) {
      // Honor explicit [1m] suffix on Claude models
      if (/\[1m\]/i.test(model)) {
        return { ...spec, windowSize: 1_000_000, usableWindowSize: 800_000 };
      }
      return spec;
    }
  }
  return {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite5m: 3.75,
    cacheWrite1h: 6,
    windowSize: 200_000,
    usableWindowSize: 160_000,
  };
}

export function estimateTurnCostUsd(params: {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreate5mTokens?: number;
  cacheCreate1hTokens?: number;
}): number {
  const spec = getModelSpec(params.model);
  const perM = 1_000_000;
  return (
    (params.inputTokens * spec.input) / perM +
    (params.outputTokens * spec.output) / perM +
    (params.cacheReadTokens * spec.cacheRead) / perM +
    ((params.cacheCreate5mTokens ?? 0) * spec.cacheWrite5m) / perM +
    ((params.cacheCreate1hTokens ?? 0) * spec.cacheWrite1h) / perM
  );
}

const XML_META_BLOCKS_PATTERN =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>/gi;
const USER_REQUEST_BLOCK_PATTERN = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi;
const XML_WRAPPER_LINE_PATTERN =
  /^\s*<\/?(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>\s*$/i;

const TRANSIENT_INFRA_PATTERNS = [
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
] as const;

const IGNORED_PATH_SEGMENTS = [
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
] as const;

const IGNORED_PATH_PREFIXES = [
  ".system_generated/",
  "browser_sandbox/",
  ".user_uploaded/",
  "node_modules/",
  "src-tauri/target/",
  "target/",
  "dist/",
  "dist-mcp/",
  ".git/",
] as const;

const VERIFY_CMD_PATTERN =
  /(?:^|[;&|]\s*|\s)(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|build(?::[a-z0-9_-]+)?|eval|lint|check)\b|(?:npx\s+)?(?:vitest|jest|pytest|playwright|tsc)\b|cargo\s+(?:test|check|clippy|build)\b|go\s+test\b|make\s+test\b)/i;

const NON_VERIFY_CMD_PATTERN =
  /\b(?:tauri:dev|npm\s+run\s+dev|pnpm\s+dev|yarn\s+dev|vite\s+dev)\b|(?:^|[;&|]\s*)(?:swift\s+-e|python3?\s+-(?:c|-)|ps\s|lsof\s|pkill\s)/i;

/**
 * Decodes Antigravity's double-JSON-encoded string arguments (e.g. `"\"/path\""`
 * or `"\"export PATH=\\\"...\\\" && npm test\""`) back into clean unescaped strings.
 */
export function unquoteArgString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
    } catch {
      // Keep original string if not valid JSON-encoded literal
    }
  }
  return trimmed;
}

/**
 * Unwraps Antigravity `<USER_REQUEST>` XML envelopes and strips `<ADDITIONAL_METADATA>`,
 * `<USER_SETTINGS_CHANGE>`, and `<SYSTEM_MESSAGE>` blocks.
 */
export function unwrapUserInput(raw: string): string {
  if (!raw) return "";
  const withoutMeta = raw.replace(XML_META_BLOCKS_PATTERN, "");
  const extracted: string[] = [];
  USER_REQUEST_BLOCK_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = USER_REQUEST_BLOCK_PATTERN.exec(withoutMeta)) !== null) {
    const inner = match[1].trim();
    if (inner) extracted.push(inner);
  }
  if (extracted.length > 0) {
    return extracted.join("\n").trim();
  }
  return withoutMeta
    .split("\n")
    .filter((line) => !XML_WRAPPER_LINE_PATTERN.test(line))
    .join("\n")
    .trim();
}

/**
 * Strips Antigravity `GENERIC` tool-result metadata headers (`Created At:`, `Completed At:`,
 * `Command exited with code N.`, `Command output:`, sandbox notices).
 */
export function stripAntigravityToolHeader(raw: string): string {
  if (!raw) return "";
  const lines = raw.split("\n");
  const out: string[] = [];
  let inHeader = true;
  for (const line of lines) {
    const trimmed = line.trim();
    if (inHeader) {
      const lower = trimmed.toLowerCase();
      if (
        !trimmed ||
        lower.startsWith("created at:") ||
        lower.startsWith("completed at:") ||
        lower.startsWith("command exited with code") ||
        lower === "command output:" ||
        lower.startsWith("there were sandbox errors") ||
        lower.startsWith("tool is running as a background task") ||
        lower.startsWith("task description:") ||
        lower.startsWith("task logs are available at:")
      ) {
        continue;
      }
      inHeader = false;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}

/**
 * Returns true for transient harness/API/network/MCP transport errors that should NEVER
 * be captured as coding dead ends or persisted into `GEMINI.md` / `CLAUDE.md`.
 */
export function isTransientInfraError(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  return TRANSIENT_INFRA_PATTERNS.some((pat) => lower.includes(pat));
}

/**
 * Returns true for internal harness/artifact/build directories that should be excluded
 * from `## 7. Exact Files` in handoff packets.
 */
export function isIgnoredArtifactPath(rawPath: string): boolean {
  const norm = rawPath.replace(/\\/g, "/").toLowerCase();
  return (
    IGNORED_PATH_SEGMENTS.some((seg) => norm.includes(seg)) ||
    IGNORED_PATH_PREFIXES.some((pre) => norm.startsWith(pre))
  );
}

/**
 * Returns true when a shell command is a genuine terminating verification command
 * (tests, typecheck, build, lint, eval) rather than a dev server or ad-hoc inspection script.
 */
export function isVerificationCommand(cmd: string): boolean {
  const clean = unquoteArgString(cmd);
  if (!clean || clean.includes("\n") || clean.length > 260) return false;
  if (NON_VERIFY_CMD_PATTERN.test(clean)) return false;
  return VERIFY_CMD_PATTERN.test(clean);
}

/**
 * Normalizes a file path relative to workspacePath when inside workspace.
 */
export function normalizeWorkspacePath(
  rawPath: string,
  workspacePath: string,
): string {
  const unquoted = unquoteArgString(rawPath);
  const cleaned = unquoted.replace(/^["'`]|["'`]$/g, "").trim();
  if (!cleaned) return "";
  if (cleaned.startsWith("file://")) {
    try {
      return normalizeWorkspacePath(
        decodeURIComponent(cleaned.slice("file://".length)),
        workspacePath,
      );
    } catch {
      return cleaned;
    }
  }
  if (workspacePath && path.isAbsolute(cleaned)) {
    const resolvedWs = path.resolve(workspacePath);
    const resolvedTarget = path.resolve(cleaned);
    if (
      resolvedTarget === resolvedWs ||
      resolvedTarget.startsWith(`${resolvedWs}${path.sep}`)
    ) {
      const rel = path.relative(resolvedWs, resolvedTarget);
      return rel.split(path.sep).join("/");
    }
  }
  return cleaned.replace(/^\.\//, "");
}

/**
 * Filters a candidate file path to real workspace files, excluding internal harness
 * artifacts (`.system_generated`, `browser_sandbox`, etc.) and outside-workspace paths.
 */
export function filterWorkspaceFilePath(
  rawPath: string,
  workspacePath: string,
): string | null {
  const normalized = normalizeWorkspacePath(rawPath, workspacePath);
  if (!normalized || isIgnoredArtifactPath(normalized)) {
    return null;
  }
  if (workspacePath && (path.isAbsolute(normalized) || normalized.startsWith("~/"))) {
    return null;
  }
  return normalized;
}

const PATH_MENTION_PATTERN =
  /(?:^|[\s`"'(\[])((?:packages|src|src-tauri|tests|fixtures|plugin|scripts)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+|package\.json|tsconfig(?:\.[A-Za-z]+)?\.json|vite\.config\.ts|GEMINI\.md|CLAUDE\.md)\b/g;

export function extractMentionedPaths(
  text: string,
  workspacePath: string,
): string[] {
  if (!text) return [];
  const results = new Set<string>();
  PATH_MENTION_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PATH_MENTION_PATTERN.exec(text)) !== null) {
    const candidate = normalizeWorkspacePath(match[1], workspacePath);
    if (candidate) results.add(candidate);
  }
  return Array.from(results);
}

export function dedupeStrings(items: string[], maxItems?: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = raw.trim().replace(/\s+/g, " ");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
      if (maxItems && out.length >= maxItems) break;
    }
  }
  return out;
}

/**
 * Extracts explicit architectural decisions, ruled-out approaches, next steps,
 * completed proof items, and open questions from scrubbed conversation turns.
 */
export function extractStructuredSignalsFromTurns(turns: VerbatimTurn[]): {
  goal: string;
  decisions: string[];
  ruledOut: string[];
  nextSteps: string[];
  doneWithProof: string[];
  openQuestions: string[];
} {
  let goal = "";
  const decisions: string[] = [];
  const ruledOut: string[] = [];
  const nextSteps: string[] = [];
  const doneWithProof: string[] = [];
  const openQuestions: string[] = [];

  for (const turn of turns) {
    const text =
      turn.role === "user" ? unwrapUserInput(turn.text) : turn.text.trim();
    if (!text) continue;

    if (!goal && turn.role === "user") {
      const firstLine = text
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !XML_WRAPPER_LINE_PATTERN.test(l));
      if (firstLine) {
        goal = firstLine.slice(0, 220);
      }
    }

    const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const rawLine of lines) {
      const line = rawLine.replace(/^[-*•]\s+/, "").trim();
      if (line.length < 8) continue;

      if (/^(?:Decision|Architecture|Constraint|Chosen|Rule)\s*:/i.test(line)) {
        decisions.push(line.replace(/^(?:Decision|Architecture|Constraint|Chosen|Rule)\s*:\s*/i, ""));
      } else if (
        turn.role === "assistant" &&
        /\b(?:decided to|using .+ instead of|kept .+ because|must never|must use)\b/i.test(line) &&
        line.length <= 200
      ) {
        decisions.push(line);
      }

      if (/^(?:Ruled[- ]out|Dead[- ]end|Avoid|Pitfall|Do not)\s*:/i.test(line)) {
        const cleanedPitfall = line.replace(
          /^(?:Ruled[- ]out|Dead[- ]end|Avoid|Pitfall)\s*:\s*/i,
          "",
        );
        if (!isTransientInfraError(cleanedPitfall)) {
          ruledOut.push(cleanedPitfall);
        }
      }

      if (/^(?:Next|Next step|TODO|Remaining)\s*:/i.test(line)) {
        nextSteps.push(
          line.replace(/^(?:Next|Next step|TODO|Remaining)\s*:\s*/i, ""),
        );
      }

      if (/^(?:Done|Completed|Verified|Proof)\s*:/i.test(line)) {
        doneWithProof.push(
          line.replace(/^(?:Done|Completed|Verified|Proof)\s*:\s*/i, ""),
        );
      }

      if (/^(?:Open question|Question|Unresolved)\s*:/i.test(line)) {
        openQuestions.push(
          line.replace(/^(?:Open question|Question|Unresolved)\s*:\s*/i, ""),
        );
      }
    }
  }

  return {
    goal: goal || "Continue active engineering session cleanly without context rot.",
    decisions: dedupeStrings(decisions, 8),
    ruledOut: dedupeStrings(ruledOut, 8),
    nextSteps: dedupeStrings(nextSteps, 8),
    doneWithProof: dedupeStrings(doneWithProof, 8),
    openQuestions: dedupeStrings(openQuestions, 6),
  };
}

/**
 * Builds the 6 UI/handoff MemoryChunk cards matching packages/shared/types.ts.
 */
export function buildMemoryChunks(params: {
  goal: string;
  files: string[];
  verifyCmd: string;
  decisions: string[];
  doneWithProof: string[];
  ruledOut: string[];
  openQuestions: string[];
  secretsDetected: number;
  secretTypes: string[];
  logNoiseTokens: number;
  prunedLogs: string[];
}): MemoryChunk[] {
  const goalItems = [params.goal].filter(Boolean);
  const fileItems = [
    ...params.files,
    ...(params.verifyCmd ? [`verify: ${params.verifyCmd}`] : []),
  ];
  const decisionItems = dedupeStrings([
    ...params.decisions,
    ...params.doneWithProof,
  ]);
  const pitfallItems = dedupeStrings([
    ...params.ruledOut,
    ...params.openQuestions,
  ]);
  const secretItems =
    params.secretsDetected > 0
      ? [
          `${params.secretsDetected} secrets auto-masked (${params.secretTypes.join(", ")})`,
        ]
      : ["0 secrets detected (scrubber armed)"];
  const logItems = params.prunedLogs.slice(0, 4);

  return [
    {
      id: "goal",
      label: "Goal",
      note: "Primary objective & active task",
      baseTokens: Math.max(40, countTokens(goalItems.join("\n"))),
      kept: true,
      locked: false,
      items: goalItems,
    },
    {
      id: "files",
      label: "Files",
      note: `${params.files.length} workspace paths + verify cmd`,
      baseTokens: Math.max(30, countTokens(fileItems.join("\n"))),
      kept: true,
      locked: false,
      items: fileItems,
    },
    {
      id: "decisions",
      label: "Decisions",
      note: `${decisionItems.length} architectural choices & proofs`,
      baseTokens: Math.max(30, countTokens(decisionItems.join("\n"))),
      kept: true,
      locked: false,
      items: decisionItems,
    },
    {
      id: "pitfalls",
      label: "Pitfalls",
      note: `${pitfallItems.length} dead ends & loop traps`,
      baseTokens: Math.max(30, countTokens(pitfallItems.join("\n"))),
      kept: true,
      locked: false,
      items: pitfallItems,
    },
    {
      id: "secrets",
      label: "Secrets",
      note:
        params.secretsDetected > 0
          ? `${params.secretsDetected} masked automatically`
          : "Always masked before storage",
      baseTokens: 0,
      kept: true,
      locked: true,
      items: secretItems,
    },
    {
      id: "logs",
      label: "Logs",
      note: "Verbose test/terminal output (dropped by default)",
      baseTokens: Math.max(0, params.logNoiseTokens),
      kept: false,
      locked: false,
      items: logItems,
    },
  ];
}
