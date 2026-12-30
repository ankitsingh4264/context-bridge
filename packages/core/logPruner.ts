import { countTokens } from "./tokenizer.js";

export interface PrunedLogResult {
  pruned: string;
  originalTokens: number;
  prunedTokens: number;
  savedTokens: number;
  prunedLineCount: number;
  rawRefs: string[];
}

// CSI & OSC ANSI escape code patterns
const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

// Progress spinners / percentage bars / download tickers
const SPINNER_LINE_PATTERN =
  /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒|/\\-]\s+(?:Loading|Running|Building|Compiling|Installing|Resolving|Fetching|Downloading|Bundling|Waiting|Checking).*|\[[=#>\-.\s]{5,}\]\s*\d{1,3}%.*|(?:Downloading|Fetching|Resolving|Installing|Compiling)\s+.*\b\d{1,3}%\b.*)$/i;

// Repetitive passing test lines across vitest, jest, pytest, cargo test, go test
const PASSING_TEST_PATTERN =
  /^\s*(?:[✓✔√]\s+.+|PASS\s+\S+.*|ok\s+\d+\s+.*|---\s+PASS:\s+.*|test\s+\S+\s+\.\.\.\s+ok\s*$|PASSED\s+\S+.*|\.\s*PASSED\b.*)$/;

// High-signal error/failure frames that MUST ALWAYS be retained verbatim
const ERROR_FRAME_PATTERN =
  /(?:\bFAIL\b|\bFAILED\b|\bERROR\b|Error:|AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Exception|Traceback|Expected:|Received:|Assertion failed|panicked at|exit code\s+[1-9]|ERR_|[×✗✘]\s+|\bat\s+\S+\s*\(.*:\d+:\d+\)|\b❯\s+\S+:\d+:\d+|\bSummary:|Test Files\s+\d+\s+failed)/i;

/**
 * Strips ANSI escape sequences and resolves carriage-return overwrites.
 */
export function stripAnsi(text: string): string {
  if (!text) return "";
  const noAnsi = text.replace(ANSI_PATTERN, "");
  // Keep only the final segment after \r on single lines (terminal spinner overwrite behavior)
  return noAnsi
    .split("\n")
    .map((line) => {
      const crIdx = line.lastIndexOf("\r");
      return crIdx >= 0 ? line.slice(crIdx + 1) : line;
    })
    .join("\n");
}

/**
 * Prunes noisy terminal/test logs (ANSI codes, progress spinners, repetitive passing lines)
 * while preserving error frames verbatim and attaching byte/line raw_ref pointers.
 */
export function pruneLogOutput(
  rawText: string,
  options?: {
    sourceRef?: string;
    startByte?: number;
    maxRetainedLines?: number;
  },
): PrunedLogResult {
  if (!rawText) {
    return {
      pruned: "",
      originalTokens: 0,
      prunedTokens: 0,
      savedTokens: 0,
      prunedLineCount: 0,
      rawRefs: [],
    };
  }

  const originalTokens = countTokens(rawText);
  const sourceRef = options?.sourceRef ?? "log";
  const baseByte = options?.startByte ?? 0;
  const maxRetainedLines = options?.maxRetainedLines ?? 120;

  const cleaned = stripAnsi(rawText);
  const rawLines = cleaned.split("\n");

  const outputLines: string[] = [];
  const rawRefs: string[] = [];
  let prunedLineCount = 0;

  // Track byte offsets per line for accurate raw_ref pointers
  let byteCursor = baseByte;
  const lineByteStarts: number[] = [];
  const lineByteEnds: number[] = [];
  for (const line of rawLines) {
    lineByteStarts.push(byteCursor);
    byteCursor += Buffer.byteLength(line, "utf8") + 1;
    lineByteEnds.push(byteCursor);
  }

  let runStartIdx = -1;
  let runReason: "passing" | "spinner" | null = null;

  const flushPrunedRun = (endIdxExclusive: number) => {
    if (runStartIdx < 0 || !runReason) return;
    const count = endIdxExclusive - runStartIdx;
    const startLine = runStartIdx + 1;
    const endLine = endIdxExclusive;
    const startByte = lineByteStarts[runStartIdx] ?? baseByte;
    const endByte = lineByteEnds[endIdxExclusive - 1] ?? startByte;
    const ref = `${sourceRef}:lines:${startLine}-${endLine}:byte:${startByte}-${endByte}`;

    if (runReason === "passing" && count >= 2) {
      prunedLineCount += count;
      rawRefs.push(ref);
      outputLines.push(`[... ${count} passing test lines pruned | raw_ref=${ref}]`);
    } else if (runReason === "spinner" && count >= 1) {
      prunedLineCount += count;
      rawRefs.push(ref);
      if (count >= 2) {
        outputLines.push(`[... ${count} progress lines pruned | raw_ref=${ref}]`);
      }
    } else {
      // Keep single passing line verbatim if not repetitive
      for (let j = runStartIdx; j < endIdxExclusive; j += 1) {
        outputLines.push(rawLines[j]);
      }
    }

    runStartIdx = -1;
    runReason = null;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const trimmed = line.trim();

    if (ERROR_FRAME_PATTERN.test(line)) {
      flushPrunedRun(i);
      outputLines.push(line);
      continue;
    }

    if (trimmed.length > 0 && SPINNER_LINE_PATTERN.test(line)) {
      if (runReason !== "spinner") {
        flushPrunedRun(i);
        runStartIdx = i;
        runReason = "spinner";
      }
      continue;
    }

    if (trimmed.length > 0 && PASSING_TEST_PATTERN.test(line)) {
      if (runReason !== "passing") {
        flushPrunedRun(i);
        runStartIdx = i;
        runReason = "passing";
      }
      continue;
    }

    flushPrunedRun(i);
    outputLines.push(line);
  }
  flushPrunedRun(rawLines.length);

  // Deduplicate excessive blank lines
  const compacted: string[] = [];
  let consecutiveBlanks = 0;
  for (const line of outputLines) {
    if (line.trim() === "") {
      consecutiveBlanks += 1;
      if (consecutiveBlanks <= 1) compacted.push("");
    } else {
      consecutiveBlanks = 0;
      compacted.push(line);
    }
  }

  // Cap total retained lines while keeping head + all error lines + tail
  let finalLines = compacted;
  if (compacted.length > maxRetainedLines) {
    const errorIndices = new Set<number>();
    compacted.forEach((line, idx) => {
      if (ERROR_FRAME_PATTERN.test(line)) {
        for (let k = Math.max(0, idx - 1); k <= Math.min(compacted.length - 1, idx + 3); k += 1) {
          errorIndices.add(k);
        }
      }
    });
    const keepHead = Math.floor(maxRetainedLines * 0.25);
    const keepTail = Math.floor(maxRetainedLines * 0.35);
    const kept: string[] = [];
    let skipped = 0;
    for (let i = 0; i < compacted.length; i += 1) {
      if (
        i < keepHead ||
        i >= compacted.length - keepTail ||
        errorIndices.has(i)
      ) {
        if (skipped > 0) {
          const ref = `${sourceRef}:byte:${baseByte}-${byteCursor}`;
          if (!rawRefs.includes(ref)) rawRefs.push(ref);
          kept.push(`[... ${skipped} middle log lines omitted | raw_ref=${ref}]`);
          prunedLineCount += skipped;
          skipped = 0;
        }
        kept.push(compacted[i]);
      } else {
        skipped += 1;
      }
    }
    if (skipped > 0) {
      const ref = `${sourceRef}:byte:${baseByte}-${byteCursor}`;
      if (!rawRefs.includes(ref)) rawRefs.push(ref);
      kept.push(`[... ${skipped} middle log lines omitted | raw_ref=${ref}]`);
      prunedLineCount += skipped;
    }
    finalLines = kept;
  }

  const pruned = finalLines.join("\n").trim();
  const prunedTokens = countTokens(pruned);
  return {
    pruned,
    originalTokens,
    prunedTokens,
    savedTokens: Math.max(0, originalTokens - prunedTokens),
    prunedLineCount,
    rawRefs,
  };
}

/**
 * Extracts high-signal error frames from raw log text.
 */
export function extractErrorFrames(rawText: string, maxLines = 12): string[] {
  if (!rawText) return [];
  const cleaned = stripAnsi(rawText);
  const lines = cleaned.split("\n");
  const frames: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (ERROR_FRAME_PATTERN.test(line)) {
      frames.push(line);
      if (frames.length >= maxLines) break;
    }
  }
  return frames;
}
