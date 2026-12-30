import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { HarnessKind, SessionSnapshot } from "../../shared/types.js";
import {
  classifyToolEvent,
  detectAllLoopSignals,
  detectDoomLoop,
  type ToolEvent,
} from "../doomLoop.js";
import { extractErrorFrames, pruneLogOutput } from "../logPruner.js";
import { scrubSecrets } from "../secretScanner.js";
import { countTokens } from "../tokenizer.js";
import {
  buildMemoryChunks,
  dedupeStrings,
  estimateTurnCostUsd,
  extractMentionedPaths,
  extractStructuredSignalsFromTurns,
  filterWorkspaceFilePath,
  getModelSpec,
  isTransientInfraError,
  isVerificationCommand,
  stripAntigravityToolHeader,
  unwrapUserInput,
  type CommandRecord,
  type ParsedSessionTranscript,
  type VerbatimTurn,
} from "./common.js";

interface AntigravityToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

interface AntigravityRecord {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  model?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  content?: string;
  thinking?: string;
  tool_calls?: AntigravityToolCall[];
  exit_code?: number;
  error?: string;
  error_code?: number;
  truncated_fields?: string[];
  cwd?: string;
  git_branch?: string;
}

export interface AntigravitySummaryRow {
  conversationId: string;
  title: string;
  stepCount: number;
  lastModifiedTime: string;
  lastUserInputTime: string;
  workspacePath: string;
  status: string;
  projectId: string;
  notFullyIdle: boolean;
  transcriptPath: string;
}

export interface AntigravityDiscoveryOptions {
  antigravityDir?: string;
  configDir?: string;
  dbPath?: string;
  limit?: number;
}

export interface ParseAntigravityOptions {
  sessionId?: string;
  title?: string;
  workspacePath?: string;
  gitBranch?: string;
  harness?: HarnessKind;
  isLive?: boolean;
}

function parseWorkspaceFromUris(rawUris: string | null | undefined): string {
  if (!rawUris) return "";
  try {
    const parsed: unknown = JSON.parse(rawUris);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string" && item.trim().length > 0) {
          return item.startsWith("file://")
            ? decodeURIComponent(item.slice("file://".length))
            : item;
        }
      }
    }
  } catch {
    // Fallback if plain string URI
    if (rawUris.startsWith("file://")) {
      try {
        return decodeURIComponent(rawUris.slice("file://".length));
      } catch {
        return rawUris.slice("file://".length);
      }
    }
  }
  return "";
}

function resolveProjectWorkspacePath(
  projectId: string | null | undefined,
  configDir: string,
): string {
  if (!projectId || projectId === "outside-of-project") return "";
  const projectFile = path.join(configDir, "projects", `${projectId}.json`);
  if (!fs.existsSync(projectFile)) return "";
  try {
    const data = JSON.parse(fs.readFileSync(projectFile, "utf8")) as {
      projectResources?: {
        resources?: Array<{
          folderUri?: string;
          gitFolder?: { folderUri?: string };
        }>;
      };
    };
    const resources = data.projectResources?.resources ?? [];
    for (const res of resources) {
      const uri = res.folderUri ?? res.gitFolder?.folderUri;
      if (uri) {
        return uri.startsWith("file://")
          ? decodeURIComponent(uri.slice("file://".length))
          : uri;
      }
    }
  } catch {
    return "";
  }
  return "";
}

/**
 * Discovers primary (nesting_depth = 0, killed = 0) Antigravity sessions
 * by reading `~/.gemini/antigravity/conversation_summaries.db` in read-only mode.
 */
export function discoverAntigravitySummaries(
  options?: AntigravityDiscoveryOptions,
): AntigravitySummaryRow[] {
  const home = os.homedir();
  const antigravityDir =
    options?.antigravityDir ?? path.join(home, ".gemini", "antigravity");
  const configDir = options?.configDir ?? path.join(home, ".gemini", "config");
  const dbPath =
    options?.dbPath ?? path.join(antigravityDir, "conversation_summaries.db");
  const limit = options?.limit ?? 10;

  if (!fs.existsSync(dbPath)) {
    return [];
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    const stmt = db.prepare(`
      SELECT conversation_id, title, step_count, last_modified_time, last_user_input_time,
             workspace_uris, status, project_id, not_fully_idle
      FROM conversation_summaries
      WHERE nesting_depth = 0 AND killed = 0
      ORDER BY
        (CASE WHEN status = 'CASCADE_RUN_STATUS_RUNNING' THEN 2
              WHEN not_fully_idle = 1 THEN 1
              ELSE 0 END) DESC,
        last_modified_time DESC
      LIMIT ?
    `);

    const rows = stmt.all(limit) as Array<Record<string, unknown>>;
    const results: AntigravitySummaryRow[] = [];

    for (const row of rows) {
      const conversationId = String(row.conversation_id ?? "");
      if (!conversationId) continue;
      const projectId = String(row.project_id ?? "");
      let workspacePath = parseWorkspaceFromUris(
        typeof row.workspace_uris === "string" ? row.workspace_uris : "",
      );
      if (!workspacePath) {
        workspacePath = resolveProjectWorkspacePath(projectId, configDir);
      }

      const transcriptPath = path.join(
        antigravityDir,
        "brain",
        conversationId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );

      results.push({
        conversationId,
        title: String(row.title ?? "Antigravity Session"),
        stepCount: Number(row.step_count ?? 0),
        lastModifiedTime: String(row.last_modified_time ?? ""),
        lastUserInputTime: String(row.last_user_input_time ?? ""),
        workspacePath,
        status: String(row.status ?? "CASCADE_RUN_STATUS_IDLE"),
        projectId,
        notFullyIdle: Boolean(Number(row.not_fully_idle ?? 0)),
        transcriptPath,
      });
    }

    return results;
  } catch {
    return [];
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Parses an Antigravity `transcript.jsonl` file into a full SessionSnapshot + distillation signals.
 *
 * Verified token math:
 * - Active context comes ONLY from the latest `PLANNER_RESPONSE` (`input_tokens + cache_read_tokens + output_tokens`).
 * - NEVER reads active context from `CHECKPOINT` records.
 * - Sets `justCompacted = true` when a `CHECKPOINT` has a higher `step_index` than the latest `PLANNER_RESPONSE`.
 * - Cumulative spend sums across all deduplicated token-bearing records (`PLANNER_RESPONSE` + `CHECKPOINT`).
 */
export function parseAntigravityTranscript(
  transcriptPath: string,
  options?: ParseAntigravityOptions,
): ParsedSessionTranscript {
  const rawContent = fs.readFileSync(transcriptPath, "utf8");
  return parseAntigravityTranscriptContent(rawContent, transcriptPath, options);
}

export function parseAntigravityTranscriptContent(
  rawContent: string,
  transcriptPath: string,
  options?: ParseAntigravityOptions,
): ParsedSessionTranscript {
  const lines = rawContent.split("\n");
  const rawTranscriptTokens = countTokens(rawContent);

  // Deduplicate defensively by step_index (Last-Write-Wins) while preserving byte offsets
  const dedupedByStep = new Map<
    number,
    { record: AntigravityRecord; lineNo: number; byteStart: number }
  >();
  let fallbackStep = 0;
  let byteCursor = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const byteStart = byteCursor;
    byteCursor += Buffer.byteLength(line, "utf8") + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;

    try {
      const rec = JSON.parse(trimmed) as AntigravityRecord;
      const stepIdx =
        typeof rec.step_index === "number" ? rec.step_index : fallbackStep++;
      dedupedByStep.set(stepIdx, {
        record: rec,
        lineNo: i + 1,
        byteStart,
      });
    } catch {
      // Skip malformed partial trailing JSONL lines safely
    }
  }

  const orderedEntries = Array.from(dedupedByStep.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v);

  let workspacePath = options?.workspacePath ?? "";
  let gitBranch = options?.gitBranch ?? "main";
  let model = "gemini-4-neon-high";
  let lastActivityAt = 0;

  // Token tracking
  let latestPlanner: AntigravityRecord | null = null;
  let latestPlannerStep = -1;
  let latestCheckpointStep = -1;

  let cumulativeInputTokens = 0;
  let cumulativeCacheReadTokens = 0;
  let cumulativeOutputTokens = 0;
  let estCostUsd = 0;

  // Hygiene & structured extraction
  let secretsDetected = 0;
  const secretTypesSet = new Set<string>();
  let logNoiseTokens = 0;
  const prunedLogs: string[] = [];
  const rawRefs: string[] = [];

  const filesReadSet = new Set<string>();
  const filesModifiedSet = new Set<string>();
  const commands: CommandRecord[] = [];
  const toolEvents: ToolEvent[] = [];
  const verbatimTurns: VerbatimTurn[] = [];
  const extraDoneProof: string[] = [];

  const nativeSessionId =
    options?.sessionId ??
    path.basename(transcriptPath, path.extname(transcriptPath));

  // Pending tool calls from the latest PLANNER_RESPONSE awaiting GENERIC results
  const pendingTools: ToolEvent[] = [];

  const scanAndRecordSecrets = (text: string | undefined): string => {
    if (!text) return "";
    const res = scrubSecrets(text);
    secretsDetected += res.count;
    for (const t of res.types) secretTypesSet.add(t);
    return res.sanitized;
  };

  for (const { record, byteStart } of orderedEntries) {
    const stepIndex = typeof record.step_index === "number" ? record.step_index : 0;

    if (record.cwd && !workspacePath) {
      workspacePath = record.cwd;
    }
    if (record.git_branch) {
      gitBranch = record.git_branch;
    }
    if (record.created_at) {
      const ts = Date.parse(record.created_at);
      if (!Number.isNaN(ts) && ts > lastActivityAt) {
        lastActivityAt = ts;
      }
    }

    const inTok = Number(record.input_tokens ?? 0);
    const cacheReadTok = Number(record.cache_read_tokens ?? 0);
    const outTok = Number(record.output_tokens ?? 0);
    const recModel = record.model || model;

    if (record.type === "PLANNER_RESPONSE") {
      if (record.model) model = record.model;

      // Active context: ONLY from latest PLANNER_RESPONSE with prompt tokens > 0
      if (inTok + cacheReadTok > 0) {
        latestPlanner = record;
        latestPlannerStep = stepIndex;
      }

      // Cumulative billing across all PLANNER_RESPONSE turns
      if (inTok > 0 || cacheReadTok > 0 || outTok > 0) {
        cumulativeInputTokens += inTok;
        cumulativeCacheReadTokens += cacheReadTok;
        cumulativeOutputTokens += outTok;
        estCostUsd += estimateTurnCostUsd({
          model: recModel,
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadTokens: cacheReadTok,
        });
      }

      const scrubbedContent = scanAndRecordSecrets(record.content);
      scanAndRecordSecrets(record.thinking);
      scanAndRecordSecrets(record.error);

      if (scrubbedContent.trim()) {
        verbatimTurns.push({
          role: "assistant",
          text: scrubbedContent,
          stepIndex,
          timestamp: record.created_at ? Date.parse(record.created_at) : undefined,
        });
        for (const p of extractMentionedPaths(scrubbedContent, workspacePath)) {
          const cleanPath = filterWorkspaceFilePath(p, workspacePath);
          if (cleanPath) filesReadSet.add(cleanPath);
        }
      }

      // Record tool calls
      if (Array.isArray(record.tool_calls)) {
        for (const tc of record.tool_calls) {
          const toolName = tc.name ?? "unknown";
          const argsStr = tc.args ? JSON.stringify(tc.args) : "";
          scanAndRecordSecrets(argsStr);

          const ev: ToolEvent = {
            tool: toolName,
            args: tc.args,
            stepIndex,
          };
          const info = classifyToolEvent(ev);
          ev.isEdit = info.isEdit;
          ev.isRead = info.isRead;
          const cleanTarget = info.targetFile
            ? filterWorkspaceFilePath(info.targetFile, workspacePath)
            : null;
          ev.targetFile = cleanTarget ?? undefined;
          ev.command = info.command || undefined;

          if (ev.targetFile) {
            if (info.isEdit) {
              filesModifiedSet.add(ev.targetFile);
            } else if (info.isRead) {
              filesReadSet.add(ev.targetFile);
            }
          }

          toolEvents.push(ev);
          pendingTools.push(ev);
        }
      }
    } else if (record.type === "CHECKPOINT") {
      // NEVER use CHECKPOINT for active context!
      latestCheckpointStep = stepIndex;

      // Track cumulative compaction spend
      if (inTok > 0 || cacheReadTok > 0 || outTok > 0) {
        cumulativeInputTokens += inTok;
        cumulativeCacheReadTokens += cacheReadTok;
        cumulativeOutputTokens += outTok;
        estCostUsd += estimateTurnCostUsd({
          model: recModel,
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadTokens: cacheReadTok,
        });
      }
      scanAndRecordSecrets(record.content);
    } else if (record.type === "USER_INPUT") {
      const scrubbed = scanAndRecordSecrets(record.content);
      const unwrapped = unwrapUserInput(scrubbed);
      if (unwrapped.trim()) {
        verbatimTurns.push({
          role: "user",
          text: unwrapped,
          stepIndex,
          timestamp: record.created_at ? Date.parse(record.created_at) : undefined,
        });
        for (const p of extractMentionedPaths(unwrapped, workspacePath)) {
          const cleanPath = filterWorkspaceFilePath(p, workspacePath);
          if (cleanPath) filesReadSet.add(cleanPath);
        }
      }
    } else if (record.type === "ERROR_MESSAGE") {
      // Harness/API transport error record: scrub secrets for telemetry only,
      // never record transient API/MCP/network errors as coding dead ends.
      scanAndRecordSecrets(record.error);
      scanAndRecordSecrets(record.content);
    } else if (record.type === "GENERIC") {
      const rawBody = [record.content ?? "", record.error ?? ""]
        .filter(Boolean)
        .join("\n");
      const scrubbed = scanAndRecordSecrets(rawBody);
      const stripped = stripAntigravityToolHeader(scrubbed);

      const exitCode =
        typeof record.exit_code === "number" ? record.exit_code : undefined;
      const isError =
        record.status === "ERROR" ||
        (exitCode !== undefined && exitCode !== 0) ||
        Boolean(record.error);
      const isInfra =
        isError &&
        (isTransientInfraError(record.error ?? "") ||
          isTransientInfraError(stripped));

      const pruned = pruneLogOutput(stripped, {
        sourceRef: `${nativeSessionId}:step:${stepIndex}`,
        startByte: byteStart,
      });

      logNoiseTokens += pruned.savedTokens;
      for (const ref of pruned.rawRefs) rawRefs.push(ref);

      // Attach outcome to oldest pending tool call
      const pending = pendingTools.shift();
      if (pending) {
        pending.exitCode = exitCode;
        pending.isError = isError && !isInfra;
        if (isError && !isInfra) {
          const errFrames = extractErrorFrames(stripped, 8);
          pending.stderr =
            errFrames.length > 0 ? errFrames.join("\n") : pruned.pruned.slice(0, 400);
        }
        if (pending.command) {
          const errFrames =
            isError && !isInfra ? extractErrorFrames(stripped, 3) : [];
          commands.push({
            command: pending.command,
            exitCode,
            errorSummary: errFrames[0],
            rawRef:
              pruned.rawRefs[0] ?? `${nativeSessionId}:step:${stepIndex}:byte:${byteStart}`,
          });
          if (!isError && exitCode === 0 && isVerificationCommand(pending.command)) {
            extraDoneProof.push(`Command passed: \`${pending.command}\` (exit 0)`);
          }
        }
      }

      if (pruned.savedTokens > 20 || (isError && !isInfra)) {
        const snippet = pruned.pruned.slice(0, 600);
        if (snippet) prunedLogs.push(snippet);
      }

      for (const p of extractMentionedPaths(stripped, workspacePath)) {
        const cleanPath = filterWorkspaceFilePath(p, workspacePath);
        if (cleanPath) filesReadSet.add(cleanPath);
      }
    } else if (record.type === "SYSTEM_MESSAGE") {
      scanAndRecordSecrets(record.content);
    }
  }

  // Compute active context ONLY from latest PLANNER_RESPONSE
  const activeInputTokens = latestPlanner
    ? Number(latestPlanner.input_tokens ?? 0) +
      Number(latestPlanner.cache_read_tokens ?? 0)
    : 0;
  const activeOutputTokens = latestPlanner
    ? Number(latestPlanner.output_tokens ?? 0)
    : 0;
  const activeTotalTokens = activeInputTokens + activeOutputTokens;

  // Flag justCompacted if latest CHECKPOINT occurred after latest PLANNER_RESPONSE
  const justCompacted =
    latestCheckpointStep >= 0 && latestCheckpointStep > latestPlannerStep;

  const cumulativeTotalTokens =
    cumulativeInputTokens + cumulativeCacheReadTokens + cumulativeOutputTokens;
  const cacheHitRatio =
    cumulativeInputTokens + cumulativeCacheReadTokens > 0
      ? cumulativeCacheReadTokens /
        (cumulativeInputTokens + cumulativeCacheReadTokens)
      : 0;

  const modelSpec = getModelSpec(model);
  const allLoopSignals = detectAllLoopSignals(toolEvents);
  const loopSignal = detectDoomLoop(toolEvents);

  const structured = extractStructuredSignalsFromTurns(verbatimTurns);

  // Auto-seed ruledOut dead-ends from detected doom loops
  const loopDeadEnds = allLoopSignals
    .filter((s) => s.reason)
    .map((s) => `Avoid retry loop (${s.kind}): ${s.reason}`);

  const ruledOut = dedupeStrings(
    [...loopDeadEnds, ...structured.ruledOut].filter((item) => !isTransientInfraError(item)),
    10,
  );
  const doneWithProof = dedupeStrings(
    [...structured.doneWithProof, ...extraDoneProof],
    8,
  );

  // Infer verifyCmd from latest genuine terminating verification command
  const verifyCmd =
    [...commands]
      .reverse()
      .find((c) => isVerificationCommand(c.command))
      ?.command ??
    "npm test";

  // Infer nextSteps if none explicitly stated
  const failingCmd = [...commands]
    .reverse()
    .find((c) => c.exitCode !== undefined && c.exitCode !== 0);
  const nextSteps = dedupeStrings(
    [
      ...structured.nextSteps,
      ...(failingCmd
        ? [
            `Fix failing verification command \`${failingCmd.command}\`${failingCmd.errorSummary ? ` (${failingCmd.errorSummary})` : ""}`,
          ]
        : []),
    ],
    8,
  );

  const filesModified = Array.from(filesModifiedSet);
  const filesRead = Array.from(filesReadSet).filter(
    (f) => !filesModifiedSet.has(f),
  );
  const allFiles = dedupeStrings([...filesModified, ...filesRead], 24);

  const logNoisePct =
    rawTranscriptTokens > 0
      ? Math.min(100, Math.round((logNoiseTokens / rawTranscriptTokens) * 100))
      : 0;

  const secretTypes = Array.from(secretTypesSet).sort();
  const harness: HarnessKind = options?.harness ?? "antigravity";

  const chunks = buildMemoryChunks({
    goal: structured.goal,
    files: allFiles,
    verifyCmd,
    decisions: structured.decisions,
    doneWithProof,
    ruledOut,
    openQuestions: structured.openQuestions,
    secretsDetected,
    secretTypes,
    logNoiseTokens,
    prunedLogs,
  });

  const snapshot: SessionSnapshot = {
    id: `${harness}:${nativeSessionId}`,
    harness,
    nativeSessionId,
    title: options?.title ?? structured.goal.slice(0, 72),
    workspacePath: workspacePath || process.cwd(),
    gitBranch,
    model,
    transcriptPath,
    activeInputTokens,
    activeOutputTokens,
    activeTotalTokens,
    contextWindowSize: modelSpec.windowSize,
    usableWindowSize: modelSpec.usableWindowSize,
    cumulativeInputTokens,
    cumulativeCacheCreateTokens: 0,
    cumulativeCacheReadTokens,
    cumulativeOutputTokens,
    cumulativeTotalTokens,
    cacheHitRatio: Number(cacheHitRatio.toFixed(4)),
    estCostUsd: Number(estCostUsd.toFixed(4)),
    logNoiseTokens,
    logNoisePct,
    secretsDetected,
    secretTypes,
    justCompacted,
    loopSignal,
    chunks,
    isLive: options?.isLive ?? false,
    lastActivityAt: lastActivityAt || Date.now(),
  };

  return {
    snapshot,
    rawTranscriptTokens,
    goal: structured.goal,
    doneWithProof,
    nextSteps,
    decisions: structured.decisions,
    ruledOut,
    openQuestions: structured.openQuestions,
    filesRead,
    filesModified,
    commands,
    verifyCmd,
    prunedLogs,
    rawRefs: dedupeStrings(rawRefs, 16),
    toolEvents,
    allLoopSignals,
    verbatimTurns,
  };
}

/**
 * Discovers and parses active primary Antigravity sessions on this host.
 */
export function discoverAntigravitySessions(
  options?: AntigravityDiscoveryOptions,
): ParsedSessionTranscript[] {
  const summaries = discoverAntigravitySummaries(options);
  const parsed: ParsedSessionTranscript[] = [];

  for (const summary of summaries) {
    if (!fs.existsSync(summary.transcriptPath)) continue;
    try {
      const result = parseAntigravityTranscript(summary.transcriptPath, {
        sessionId: summary.conversationId,
        title: summary.title,
        workspacePath: summary.workspacePath,
        harness: "antigravity",
        isLive:
          summary.status === "CASCADE_RUN_STATUS_RUNNING" ||
          summary.notFullyIdle,
      });
      parsed.push(result);
    } catch {
      // Skip unreadable/corrupted individual transcript cleanly
    }
  }

  return parsed;
}
