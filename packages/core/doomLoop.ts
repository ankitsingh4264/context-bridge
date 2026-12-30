import type { LoopSignal } from "../shared/types.js";

export interface ToolEvent {
  tool: string;
  args?: Record<string, unknown> | string;
  targetFile?: string;
  command?: string;
  isEdit?: boolean;
  isRead?: boolean;
  isError?: boolean;
  exitCode?: number;
  stderr?: string;
  stepIndex?: number;
}

const READ_TOOLS = new Set([
  "read_file",
  "view_file",
  "read",
  "cat",
  "open_file",
  "view_file_outline",
  "view_code_item",
  "grep_search",
  "glob",
  "list_dir",
  "find_by_name",
]);

const EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "edit",
  "write",
  "multiedit",
  "notebookedit",
  "patch",
]);

const COMMAND_TOOLS = new Set([
  "run_command",
  "bash",
  "exec",
  "shell",
  "terminal",
]);

function normalizeToolName(tool: string): string {
  return tool.trim().toLowerCase();
}

export function classifyToolEvent(event: ToolEvent): {
  isRead: boolean;
  isEdit: boolean;
  isCommand: boolean;
  targetFile: string;
  command: string;
} {
  const norm = normalizeToolName(event.tool);
  const argsObj =
    event.args && typeof event.args === "object" ? event.args : undefined;

  const targetFile =
    event.targetFile ??
    extractStringField(argsObj, [
      "Path",
      "path",
      "file_path",
      "filePath",
      "TargetFile",
      "AbsolutePath",
      "file",
    ]) ??
    "";

  const command =
    event.command ??
    extractStringField(argsObj, ["CommandLine", "command", "cmd"]) ??
    "";

  const isEdit = event.isEdit ?? EDIT_TOOLS.has(norm);
  const isRead = event.isRead ?? (!isEdit && READ_TOOLS.has(norm));
  const isCommand = COMMAND_TOOLS.has(norm) || Boolean(command);

  return {
    isRead,
    isEdit,
    isCommand,
    targetFile: targetFile.trim(),
    command: command.trim().replace(/\s+/g, " "),
  };
}

function unquoteToolArg(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") {
        return parsed.trim();
      }
    } catch {
      // Keep original string if not JSON-encoded
    }
  }
  return trimmed;
}

function extractStringField(
  obj: Record<string, unknown> | undefined,
  keys: string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const decoded = unquoteToolArg(val);
      if (decoded.length > 0) {
        return decoded;
      }
    }
  }
  return undefined;
}

function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim().replace(/\s+/g, " ");
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${k}:${stableStringify(v)}`).join(",")}}`;
}

function exactSignature(event: ToolEvent): string {
  const norm = normalizeToolName(event.tool);
  const info = classifyToolEvent(event);
  if (info.command) {
    return `${norm}:cmd:${info.command}`;
  }
  if (event.args !== undefined) {
    return `${norm}:${stableStringify(event.args)}`;
  }
  if (info.targetFile) {
    return `${norm}:file:${info.targetFile}`;
  }
  return norm;
}

/**
 * Coarse signature for period-2 A->B->A->B cycles:
 * Normalizes edits to the same file as `edit:<file>` so slightly different retry edits
 * paired with the same failing test command still register as an alternating cycle.
 */
function cycleSignature(event: ToolEvent): string {
  const info = classifyToolEvent(event);
  if (info.isEdit && info.targetFile) {
    return `edit:${info.targetFile}`;
  }
  if (info.isCommand && info.command) {
    return `cmd:${info.command}`;
  }
  if (info.isRead && info.targetFile) {
    return `read:${info.targetFile}`;
  }
  return exactSignature(event);
}

/**
 * Tokenizes error/stderr text into normalized lexical tokens for Jaccard similarity,
 * stripping transient numbers, timestamps, ANSI codes, and hex addresses.
 */
function tokenizeError(text: string): Set<string> {
  const cleaned = text
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, " ")
    .replace(/\b0x[0-9a-f]+\b/gi, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, " ")
    .replace(/:\d+:\d+\b/g, " ")
    .replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/g, " ")
    .toLowerCase();

  const words = cleaned.match(/[a-z_][a-z0-9_./-]{1,}/g) ?? [];
  return new Set(words);
}

/**
 * Computes Jaccard similarity (0..1) between two error/stderr messages.
 */
export function jaccardSimilarity(a: string, b: string): number {
  const setA = tokenizeError(a);
  const setB = tokenizeError(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Detects all active doom-loop signals across the trailing sliding window:
 * 1. Exact tool-call repeat >= 3
 * 2. Period-2 alternating A->B->A->B cycle >= 3 full cycles
 * 3. Read thrash >= 4 reads of the same file with 0 edits
 * 4. Stderr / tool-error Jaccard similarity > 0.8 across 3 consecutive failures
 */
export function detectAllLoopSignals(
  events: ToolEvent[],
  windowSize = 16,
): LoopSignal[] {
  if (events.length === 0) return [];
  const slice = events.slice(-windowSize);
  const signals: LoopSignal[] = [];

  // Signal 1: Exact tool repeat >= 3
  const counts = new Map<string, { count: number; label: string; hadError: boolean }>();
  for (const ev of slice) {
    const sig = exactSignature(ev);
    const info = classifyToolEvent(ev);
    const label = info.command
      ? `${ev.tool}(${info.command.slice(0, 48)})`
      : info.targetFile
        ? `${ev.tool}(${info.targetFile})`
        : ev.tool;
    const prev = counts.get(sig);
    const errored = Boolean(ev.isError || (ev.exitCode !== undefined && ev.exitCode !== 0));
    if (prev) {
      prev.count += 1;
      prev.hadError = prev.hadError || errored;
    } else {
      counts.set(sig, { count: 1, label, hadError: errored });
    }
  }
  let topRepeat: { count: number; label: string; hadError: boolean } | null = null;
  for (const item of counts.values()) {
    if (item.count >= 3 && (!topRepeat || item.count > topRepeat.count)) {
      topRepeat = item;
    }
  }
  if (topRepeat) {
    signals.push({
      risk: topRepeat.hadError || topRepeat.count >= 4 ? "critical" : "warn",
      kind: "exact_repeat",
      reason: `Repeated ${topRepeat.label} ${topRepeat.count} times without progress`,
      count: topRepeat.count,
    });
  }

  // Signal 2: Period-2 alternating A->B->A->B cycle >= 3 pairs (6 events)
  const cycleSigs = slice.map((ev) => cycleSignature(ev));
  let bestPairs = 0;
  let bestPairDesc = "";
  for (let start = 0; start <= cycleSigs.length - 6; start += 1) {
    const a = cycleSigs[start];
    const b = cycleSigs[start + 1];
    if (!a || !b || a === b) continue;
    let pairs = 1;
    let idx = start + 2;
    while (idx + 1 < cycleSigs.length && cycleSigs[idx] === a && cycleSigs[idx + 1] === b) {
      pairs += 1;
      idx += 2;
    }
    if (pairs >= 3 && pairs > bestPairs) {
      bestPairs = pairs;
      bestPairDesc = `${a} -> ${b}`;
    }
  }
  if (bestPairs >= 3) {
    signals.push({
      risk: "critical",
      kind: "alternating_cycle",
      reason: `Alternating ${bestPairDesc} retry cycle (${bestPairs}x)`,
      count: bestPairs,
    });
  }

  // Signal 3: Read thrash >= 4 reads with 0 edits
  let lastEditIdx = -1;
  for (let i = slice.length - 1; i >= 0; i -= 1) {
    if (classifyToolEvent(slice[i]).isEdit) {
      lastEditIdx = i;
      break;
    }
  }
  const postEditEvents = slice.slice(lastEditIdx + 1);
  const readCountsByFile = new Map<string, number>();
  let totalReads = 0;
  for (const ev of postEditEvents) {
    const info = classifyToolEvent(ev);
    if (info.isRead) {
      totalReads += 1;
      const key = info.targetFile || exactSignature(ev);
      readCountsByFile.set(key, (readCountsByFile.get(key) ?? 0) + 1);
    }
  }
  let topReadFile = "";
  let topReadCount = 0;
  for (const [file, c] of readCountsByFile.entries()) {
    if (c > topReadCount) {
      topReadCount = c;
      topReadFile = file;
    }
  }
  if (topReadCount >= 4) {
    signals.push({
      risk: "warn",
      kind: "read_thrash",
      reason: `Read ${topReadFile} ${topReadCount} times with 0 edits`,
      count: topReadCount,
    });
  } else if (totalReads >= 4 && readCountsByFile.size === 1) {
    signals.push({
      risk: "warn",
      kind: "read_thrash",
      reason: `${totalReads} consecutive reads on ${topReadFile || "same target"} with 0 edits`,
      count: totalReads,
    });
  }

  // Signal 4: Stderr Jaccard similarity > 0.8 across 3 consecutive failures
  const failures = slice.filter(
    (ev) =>
      (ev.isError || (ev.exitCode !== undefined && ev.exitCode !== 0)) &&
      Boolean(ev.stderr && ev.stderr.trim().length > 0),
  );
  if (failures.length >= 3) {
    let bestRun = 1;
    let currentRun = 1;
    let sampleErr = "";
    for (let i = 1; i < failures.length; i += 1) {
      const prevErr = failures[i - 1].stderr ?? "";
      const currErr = failures[i].stderr ?? "";
      const sim = jaccardSimilarity(prevErr, currErr);
      if (sim > 0.8) {
        currentRun += 1;
        if (currentRun > bestRun) {
          bestRun = currentRun;
          sampleErr = currErr.trim().split("\n")[0]?.slice(0, 90) ?? "";
        }
      } else {
        currentRun = 1;
      }
    }
    if (bestRun >= 3) {
      signals.push({
        risk: "critical",
        kind: "stderr_stagnation",
        reason: `Identical error repeated ${bestRun} times: ${sampleErr}`,
        count: bestRun,
      });
    }
  }

  return signals;
}

const KIND_PRIORITY: Record<NonNullable<LoopSignal["kind"]>, number> = {
  alternating_cycle: 4,
  stderr_stagnation: 3,
  exact_repeat: 2,
  read_thrash: 1,
};

const RISK_PRIORITY: Record<LoopSignal["risk"], number> = {
  critical: 2,
  warn: 1,
  none: 0,
};

/**
 * Returns the single highest-priority LoopSignal across all 4 detectors.
 */
export function detectDoomLoop(events: ToolEvent[], windowSize = 16): LoopSignal {
  const signals = detectAllLoopSignals(events, windowSize);
  if (signals.length === 0) {
    return { risk: "none", count: 0 };
  }
  signals.sort((a, b) => {
    const riskDiff = RISK_PRIORITY[b.risk] - RISK_PRIORITY[a.risk];
    if (riskDiff !== 0) return riskDiff;
    const kindDiff =
      (b.kind ? KIND_PRIORITY[b.kind] : 0) - (a.kind ? KIND_PRIORITY[a.kind] : 0);
    if (kindDiff !== 0) return kindDiff;
    return b.count - a.count;
  });
  return signals[0];
}
