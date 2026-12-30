import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  unwrapUserInput,
  type CommandRecord,
  type ParsedSessionTranscript,
  type VerbatimTurn,
} from "./common.js";

interface ClaudeUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
}

interface ClaudeContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | Array<{ type?: string; text?: string }>;
  is_error?: boolean;
}

interface ClaudeJsonlRecord {
  type?: string;
  subtype?: string | null;
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  requestId?: string;
  costUSD?: number;
  message?: {
    id?: string;
    role?: string;
    model?: string;
    stop_reason?: string | null;
    content?: string | ClaudeContentBlock[];
    usage?: ClaudeUsage;
  };
}

interface DedupedAssistantTurn {
  dedupKey: string;
  orderIndex: number;
  compactEpoch: number;
  isSidechain: boolean;
  model: string;
  stopReason: string | null;
  inputTokens: number;
  cacheCreateTokens: number;
  cacheCreate5m: number;
  cacheCreate1h: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUSD?: number;
  timestamp: number;
}

export interface ClaudeDiscoveryOptions {
  claudeConfigDir?: string;
  homeDir?: string;
  limit?: number;
}

export interface ParseClaudeCodeOptions {
  sessionId?: string;
  title?: string;
  workspacePath?: string;
  harness?: HarnessKind;
  isLive?: boolean;
}

/**
 * Returns Claude Code projects root directories in verified priority order:
 * 1. CLAUDE_CONFIG_DIR (single or comma-separated list) -> <dir>/projects
 * 2. ~/.config/claude/projects
 * 3. ~/.claude/projects
 */
export function resolveClaudeProjectDirs(
  options?: ClaudeDiscoveryOptions,
): string[] {
  const home = options?.homeDir ?? os.homedir();
  const envDir = options?.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? "";
  const candidates: string[] = [];

  if (envDir.trim().length > 0) {
    for (const part of envDir.split(",")) {
      const trimmed = part.trim();
      if (trimmed) {
        candidates.push(path.join(trimmed, "projects"));
      }
    }
  }

  candidates.push(path.join(home, ".config", "claude", "projects"));
  candidates.push(path.join(home, ".claude", "projects"));

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved) && fs.existsSync(resolved)) {
      seen.add(resolved);
      existing.push(resolved);
    }
  }
  return existing;
}

/**
 * Scans Claude Code projects directories for top-level JSONL transcripts.
 * Gracefully returns [] when Claude Code is absent on the host.
 */
export function discoverClaudeCodeTranscriptPaths(
  options?: ClaudeDiscoveryOptions,
): string[] {
  const projectRoots = resolveClaudeProjectDirs(options);
  if (projectRoots.length === 0) {
    return [];
  }

  const found: Array<{ filePath: string; mtimeMs: number }> = [];
  const seenFiles = new Set<string>();

  for (const root of projectRoots) {
    let projectSlugs: fs.Dirent[];
    try {
      projectSlugs = fs.readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const slug of projectSlugs) {
      if (!slug.isDirectory()) continue;
      const slugDir = path.join(root, slug.name);
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(slugDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        // Skip sibling subagent sidechain logs
        if (entry.name.startsWith("agent-")) continue;

        const fullPath = path.resolve(slugDir, entry.name);
        if (seenFiles.has(fullPath)) continue;
        seenFiles.add(fullPath);

        try {
          const stat = fs.statSync(fullPath);
          found.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
        } catch {
          // Ignore vanished files
        }
      }
    }
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const limit = options?.limit ?? 10;
  return found.slice(0, limit).map((f) => f.filePath);
}

function extractBlockText(content: ClaudeContentBlock["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => (typeof item?.text === "string" ? item.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * Parses a Claude Code DAG JSONL transcript with:
 * - Last-Write-Wins (LWW) streaming deduplication on `${message.id}:${requestId}`
 * - Exclusion of `isSidechain`, `isApiErrorMessage`, and `<synthetic>` from active context
 * - Active context reset after `subtype === "compact_boundary"`
 * - Anthropic additive cache token math (`input + cache_creation + cache_read`)
 */
export function parseClaudeCodeTranscript(
  transcriptPath: string,
  options?: ParseClaudeCodeOptions,
): ParsedSessionTranscript {
  const rawContent = fs.readFileSync(transcriptPath, "utf8");
  return parseClaudeCodeTranscriptContent(rawContent, transcriptPath, options);
}

export function parseClaudeCodeTranscriptContent(
  rawContent: string,
  transcriptPath: string,
  options?: ParseClaudeCodeOptions,
): ParsedSessionTranscript {
  const lines = rawContent.split("\n");
  const rawTranscriptTokens = countTokens(rawContent);

  let workspacePath = options?.workspacePath ?? "";
  let gitBranch = "main";
  let nativeSessionId =
    options?.sessionId ??
    path.basename(transcriptPath, path.extname(transcriptPath));
  let model = "claude-sonnet-4-6";
  let lastActivityAt = 0;

  let compactEpoch = 0;
  let lastCompactOrder = -1;
  let lastMainAssistantOrder = -1;

  // LWW deduplication map for assistant usage turns
  const dedupedTurns = new Map<string, DedupedAssistantTurn>();
  // LWW deduplication map for assistant content/tool blocks per message key
  const seenToolUseIds = new Set<string>();
  const toolEventByUseId = new Map<string, ToolEvent>();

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

  const scanAndRecordSecrets = (text: string | undefined): string => {
    if (!text) return "";
    const res = scrubSecrets(text);
    secretsDetected += res.count;
    for (const t of res.types) secretTypesSet.add(t);
    return res.sanitized;
  };

  let orderCounter = 0;
  let byteCursor = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const byteStart = byteCursor;
    byteCursor += Buffer.byteLength(line, "utf8") + 1;
    const trimmed = line.trim();
    if (!trimmed) continue;

    let record: ClaudeJsonlRecord;
    try {
      record = JSON.parse(trimmed) as ClaudeJsonlRecord;
    } catch {
      continue;
    }

    orderCounter += 1;

    if (record.cwd && !workspacePath) {
      workspacePath = record.cwd;
    }
    if (record.gitBranch) {
      gitBranch = record.gitBranch;
    }
    if (record.sessionId && !options?.sessionId) {
      nativeSessionId = record.sessionId;
    }

    const ts = record.timestamp ? Date.parse(record.timestamp) : 0;
    if (!Number.isNaN(ts) && ts > lastActivityAt) {
      lastActivityAt = ts;
    }

    // System compact_boundary resets active context window baseline
    if (record.type === "system" && record.subtype === "compact_boundary") {
      compactEpoch += 1;
      lastCompactOrder = orderCounter;
      continue;
    }

    const isSidechain = record.isSidechain === true;

    // Assistant turn accounting & tool_use extraction
    if (record.type === "assistant") {
      if (record.isApiErrorMessage === true) continue;
      const msg = record.message;
      if (!msg || msg.model === "<synthetic>") continue;

      if (msg.model && !isSidechain) {
        model = msg.model;
      }

      // LWW Usage Upsert
      if (msg.usage) {
        const dedupKey =
          msg.id && record.requestId
            ? `${msg.id}:${record.requestId}`
            : msg.id ?? record.uuid ?? `line:${i}`;

        const inTok = Number(msg.usage.input_tokens ?? 0);
        const cacheCreateTok = Number(msg.usage.cache_creation_input_tokens ?? 0);
        const cacheReadTok = Number(msg.usage.cache_read_input_tokens ?? 0);
        const outTok = Number(msg.usage.output_tokens ?? 0);
        const cache5m = Number(
          msg.usage.cache_creation?.ephemeral_5m_input_tokens ?? cacheCreateTok,
        );
        const cache1h = Number(
          msg.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
        );
        const stopReason = msg.stop_reason ?? null;

        const existing = dedupedTurns.get(dedupKey);
        // Last-Write-Wins: prefer later record (especially non-null stop_reason or higher output_tokens)
        const shouldReplace =
          !existing ||
          stopReason !== null ||
          existing.stopReason === null ||
          outTok >= existing.outputTokens;

        if (shouldReplace) {
          dedupedTurns.set(dedupKey, {
            dedupKey,
            orderIndex: orderCounter,
            compactEpoch,
            isSidechain,
            model: msg.model ?? model,
            stopReason,
            inputTokens: inTok,
            cacheCreateTokens: cacheCreateTok,
            cacheCreate5m: cache5m,
            cacheCreate1h: cache1h,
            cacheReadTokens: cacheReadTok,
            outputTokens: outTok,
            costUSD: typeof record.costUSD === "number" ? record.costUSD : undefined,
            timestamp: ts || Date.now(),
          });
        }

        if (!isSidechain) {
          lastMainAssistantOrder = orderCounter;
        }
      }

      // Skip sidechain content from main-chain distillation & doom-loop analysis
      if (isSidechain) continue;

      const contentBlocks: ClaudeContentBlock[] = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : [];

      const textParts: string[] = [];
      for (const block of contentBlocks) {
        if (block.type === "text" && block.text) {
          const scrubbed = scanAndRecordSecrets(block.text);
          if (scrubbed.trim()) textParts.push(scrubbed);
        } else if (block.type === "thinking" && block.thinking) {
          scanAndRecordSecrets(block.thinking);
        } else if (block.type === "tool_use") {
          const useId = block.id ?? `tu:${orderCounter}:${block.name ?? "tool"}`;
          if (seenToolUseIds.has(useId)) continue;
          seenToolUseIds.add(useId);

          const toolName = block.name ?? "unknown";
          if (block.input) {
            scanAndRecordSecrets(JSON.stringify(block.input));
          }

          const ev: ToolEvent = {
            tool: toolName,
            args: block.input,
            stepIndex: orderCounter,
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
          toolEventByUseId.set(useId, ev);
        }
      }

      const combinedText = textParts.join("\n").trim();
      if (combinedText) {
        // Avoid duplicate assistant turns from streaming chunks with identical text
        const prevTurn = verbatimTurns[verbatimTurns.length - 1];
        if (!prevTurn || prevTurn.role !== "assistant" || prevTurn.text !== combinedText) {
          verbatimTurns.push({
            role: "assistant",
            text: combinedText,
            stepIndex: orderCounter,
            timestamp: ts || undefined,
          });
        }
        for (const p of extractMentionedPaths(combinedText, workspacePath)) {
          const cleanPath = filterWorkspaceFilePath(p, workspacePath);
          if (cleanPath) filesReadSet.add(cleanPath);
        }
      }
    } else if (record.type === "user" && !isSidechain) {
      const msg = record.message;
      if (!msg) continue;

      if (typeof msg.content === "string") {
        const scrubbed = scanAndRecordSecrets(msg.content);
        const unwrapped = unwrapUserInput(scrubbed);
        if (unwrapped.trim()) {
          verbatimTurns.push({
            role: "user",
            text: unwrapped,
            stepIndex: orderCounter,
            timestamp: ts || undefined,
          });
          for (const p of extractMentionedPaths(unwrapped, workspacePath)) {
            const cleanPath = filterWorkspaceFilePath(p, workspacePath);
            if (cleanPath) filesReadSet.add(cleanPath);
          }
        }
      } else if (Array.isArray(msg.content)) {
        const userTextParts: string[] = [];
        for (const block of msg.content) {
          if (block.type === "text" && block.text) {
            const scrubbed = scanAndRecordSecrets(block.text);
            if (scrubbed.trim()) userTextParts.push(scrubbed);
          } else if (block.type === "tool_result") {
            const rawResult = extractBlockText(block.content);
            const scrubbed = scanAndRecordSecrets(rawResult);
            const pruned = pruneLogOutput(scrubbed, {
              sourceRef: `${nativeSessionId}:line:${i + 1}`,
              startByte: byteStart,
            });
            logNoiseTokens += pruned.savedTokens;
            for (const ref of pruned.rawRefs) rawRefs.push(ref);

            const isError =
              block.is_error === true ||
              /\b(?:FAIL|AssertionError|TypeError|Error:|exit code [1-9])\b/.test(
                scrubbed,
              );

            const linkedTool = block.tool_use_id
              ? toolEventByUseId.get(block.tool_use_id)
              : undefined;

            if (linkedTool) {
              linkedTool.isError = isError;
              linkedTool.exitCode = isError ? 1 : 0;
              if (isError) {
                const errFrames = extractErrorFrames(scrubbed, 8);
                linkedTool.stderr =
                  errFrames.length > 0
                    ? errFrames.join("\n")
                    : pruned.pruned.slice(0, 400);
              }
              if (linkedTool.command) {
                const errFrames = isError ? extractErrorFrames(scrubbed, 3) : [];
                commands.push({
                  command: linkedTool.command,
                  exitCode: isError ? 1 : 0,
                  errorSummary: errFrames[0],
                  rawRef:
                    pruned.rawRefs[0] ??
                    `${nativeSessionId}:line:${i + 1}:byte:${byteStart}`,
                });
                if (!isError && isVerificationCommand(linkedTool.command)) {
                  extraDoneProof.push(
                    `Command passed: \`${linkedTool.command}\` (exit 0)`,
                  );
                }
              }
            }

            if (pruned.savedTokens > 20 || isError) {
              const snippet = pruned.pruned.slice(0, 600);
              if (snippet) prunedLogs.push(snippet);
            }

            for (const p of extractMentionedPaths(scrubbed, workspacePath)) {
              const cleanPath = filterWorkspaceFilePath(p, workspacePath);
              if (cleanPath) filesReadSet.add(cleanPath);
            }
          }
        }
        const userText = unwrapUserInput(userTextParts.join("\n"));
        if (userText) {
          verbatimTurns.push({
            role: "user",
            text: userText,
            stepIndex: orderCounter,
            timestamp: ts || undefined,
          });
          for (const p of extractMentionedPaths(userText, workspacePath)) {
            const cleanPath = filterWorkspaceFilePath(p, workspacePath);
            if (cleanPath) filesReadSet.add(cleanPath);
          }
        }
      }
    }
  }

  // Compute cumulative billed tokens across ALL deduplicated turns (including sidechains)
  let cumulativeInputTokens = 0;
  let cumulativeCacheCreateTokens = 0;
  let cumulativeCacheReadTokens = 0;
  let cumulativeOutputTokens = 0;
  let estCostUsd = 0;

  let latestMainTurn: DedupedAssistantTurn | null = null;

  const allTurns = Array.from(dedupedTurns.values()).sort(
    (a, b) => a.orderIndex - b.orderIndex,
  );

  for (const turn of allTurns) {
    cumulativeInputTokens += turn.inputTokens;
    cumulativeCacheCreateTokens += turn.cacheCreateTokens;
    cumulativeCacheReadTokens += turn.cacheReadTokens;
    cumulativeOutputTokens += turn.outputTokens;

    if (turn.costUSD !== undefined) {
      estCostUsd += turn.costUSD;
    } else {
      estCostUsd += estimateTurnCostUsd({
        model: turn.model,
        inputTokens: turn.inputTokens,
        outputTokens: turn.outputTokens,
        cacheReadTokens: turn.cacheReadTokens,
        cacheCreate5mTokens: turn.cacheCreate5m,
        cacheCreate1hTokens: turn.cacheCreate1h,
      });
    }

    // Active window ONLY from main-chain turns in the latest post-compact epoch
    if (!turn.isSidechain && turn.compactEpoch === compactEpoch) {
      latestMainTurn = turn;
    }
  }

  // Anthropic additive cache math: input + cache_creation + cache_read
  const activeInputTokens = latestMainTurn
    ? latestMainTurn.inputTokens +
      latestMainTurn.cacheCreateTokens +
      latestMainTurn.cacheReadTokens
    : 0;
  const activeOutputTokens = latestMainTurn ? latestMainTurn.outputTokens : 0;
  const activeTotalTokens = activeInputTokens + activeOutputTokens;

  const justCompacted =
    lastCompactOrder >= 0 && lastCompactOrder > lastMainAssistantOrder;

  const cumulativeTotalTokens =
    cumulativeInputTokens +
    cumulativeCacheCreateTokens +
    cumulativeCacheReadTokens +
    cumulativeOutputTokens;

  const totalPromptCumulative =
    cumulativeInputTokens +
    cumulativeCacheCreateTokens +
    cumulativeCacheReadTokens;
  const cacheHitRatio =
    totalPromptCumulative > 0
      ? cumulativeCacheReadTokens / totalPromptCumulative
      : 0;

  const modelSpec = getModelSpec(model);
  const allLoopSignals = detectAllLoopSignals(toolEvents);
  const loopSignal = detectDoomLoop(toolEvents);

  const structured = extractStructuredSignalsFromTurns(verbatimTurns);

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

  const verifyCmd =
    [...commands]
      .reverse()
      .find((c) => isVerificationCommand(c.command))
      ?.command ??
    "npm test";

  const failingCmd = [...commands]
    .reverse()
    .find((c) => c.exitCode !== undefined && c.exitCode !== 0);
  const nextSteps = dedupeStrings(
    [
      ...structured.nextSteps,
      ...(failingCmd
        ? [
            `Resolve failing command \`${failingCmd.command}\`${failingCmd.errorSummary ? ` (${failingCmd.errorSummary})` : ""}`,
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
  const harness: HarnessKind = options?.harness ?? "claude_code";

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
    cumulativeCacheCreateTokens,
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
 * Discovers and parses local Claude Code sessions.
 * Gracefully returns [] if Claude Code is not installed on this machine.
 */
export function discoverClaudeCodeSessions(
  options?: ClaudeDiscoveryOptions,
): ParsedSessionTranscript[] {
  const paths = discoverClaudeCodeTranscriptPaths(options);
  const results: ParsedSessionTranscript[] = [];

  for (const filePath of paths) {
    try {
      results.push(parseClaudeCodeTranscript(filePath, { harness: "claude_code" }));
    } catch {
      // Ignore corrupted individual transcript
    }
  }

  return results;
}
