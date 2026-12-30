import fs from "node:fs";
import path from "node:path";
import type { TargetHarness } from "../shared/types.js";
import { isTransientInfraError } from "./parsers/common.js";
import { scrubSecrets } from "./secretScanner.js";

const SECTION_START = "<!-- MELD:PITFALLS -->";
const SECTION_END = "<!-- /MELD:PITFALLS -->";

export interface RulesWriteResult {
  filePath: string;
  addedCount: number;
  totalCount: number;
}

function normalizeBulletKey(line: string): string {
  return line
    .replace(/^[-*]\s+/, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * Resolves the rules file name for the target harness (`GEMINI.md` or `CLAUDE.md`).
 */
export function resolveRulesFilePath(
  workspacePath: string,
  targetHarness: TargetHarness,
): string {
  const filename = targetHarness === "claude_code" ? "CLAUDE.md" : "GEMINI.md";
  return path.join(workspacePath, filename);
}

/**
 * Safely appends and deduplicates distilled pitfalls into GEMINI.md or CLAUDE.md
 * under a `<!-- MELD:PITFALLS -->` section using an atomic write.
 * Always scrubs secrets prior to persistence.
 */
export function writePitfallsToRules(
  workspacePath: string,
  targetHarness: TargetHarness,
  pitfalls: string[],
  options?: { overridePath?: string },
): RulesWriteResult {
  const filePath =
    options?.overridePath ?? resolveRulesFilePath(workspacePath, targetHarness);

  const cleanedIncoming = pitfalls
    .map((p) => scrubSecrets(p).sanitized.replace(/^[-*]\s+/, "").trim())
    .filter((p) => p.length > 0 && !isTransientInfraError(p));

  const existingContent = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf8")
    : "";

  const startIdx = existingContent.indexOf(SECTION_START);
  const endIdx = existingContent.indexOf(SECTION_END);

  const existingBullets: string[] = [];
  if (startIdx >= 0) {
    const bodyStart = startIdx + SECTION_START.length;
    const bodyEnd = endIdx > startIdx ? endIdx : existingContent.length;
    const block = existingContent.slice(bodyStart, bodyEnd);
    for (const rawLine of block.split("\n")) {
      const trimmed = rawLine.trim();
      if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
        existingBullets.push(trimmed.replace(/^[-*]\s+/, "").trim());
      }
    }
  }

  if (cleanedIncoming.length === 0) {
    return {
      filePath,
      addedCount: 0,
      totalCount: existingBullets.length,
    };
  }

  const seen = new Set<string>(existingBullets.map(normalizeBulletKey));
  const merged = [...existingBullets];
  let addedCount = 0;

  for (const item of cleanedIncoming) {
    const key = normalizeBulletKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
      addedCount += 1;
    }
  }

  const renderedSection = [
    SECTION_START,
    "## Distilled Pitfalls (Managed by Meld)",
    ...merged.map((line) => `- ${line}`),
    SECTION_END,
  ].join("\n");

  let nextContent: string;
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    const after = existingContent.slice(endIdx + SECTION_END.length).trimStart();
    nextContent = [before, renderedSection, after]
      .filter((part) => part.length > 0)
      .join("\n\n") + "\n";
  } else if (startIdx >= 0) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    nextContent = [before, renderedSection]
      .filter((part) => part.length > 0)
      .join("\n\n") + "\n";
  } else if (existingContent.trim().length > 0) {
    nextContent = `${existingContent.trimEnd()}\n\n${renderedSection}\n`;
  } else {
    nextContent = `${renderedSection}\n`;
  }

  // Atomic write via temp file + rename in same directory
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.meld.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, nextContent, "utf8");
  fs.renameSync(tmpPath, filePath);

  return {
    filePath,
    addedCount,
    totalCount: merged.length,
  };
}
