import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  ChunkId,
  DensityLevel,
  HandoffPacket,
  HandoffRequest,
} from "../shared/types.js";
import type { ParsedSessionTranscript } from "./parsers/common.js";
import {
  dedupeStrings,
  isIgnoredArtifactPath,
  isTransientInfraError,
  unquoteArgString,
  unwrapUserInput,
} from "./parsers/common.js";
import { writePitfallsToRules } from "./rulesWriter.js";
import { scrubSecrets, scrubStringArray } from "./secretScanner.js";
import { countTokens, truncateToTokens } from "./tokenizer.js";

export interface LlmPolishOptions {
  provider: "gemini" | "anthropic";
  apiKey: string;
  model?: string;
}

export interface DistillOptions {
  applyRulesWrite?: boolean;
  llmPolish?: LlmPolishOptions;
  verifyWorkspacePaths?: boolean;
}

interface DensityConfig {
  maxDone: number;
  maxNext: number;
  maxDecisions: number;
  maxRuledOut: number;
  maxQuestions: number;
  maxFiles: number;
  maxTailTurns: number;
  maxTailTokensPerTurn: number;
  maxBulletTokens: number;
  includeLogsWhenKept: boolean;
}

const DENSITY_CONFIGS: Record<DensityLevel, DensityConfig> = {
  full: {
    maxDone: 8,
    maxNext: 8,
    maxDecisions: 8,
    maxRuledOut: 8,
    maxQuestions: 6,
    maxFiles: 20,
    maxTailTurns: 3,
    maxTailTokensPerTurn: 180,
    maxBulletTokens: 70,
    includeLogsWhenKept: true,
  },
  balanced: {
    maxDone: 5,
    maxNext: 5,
    maxDecisions: 5,
    maxRuledOut: 5,
    maxQuestions: 3,
    maxFiles: 12,
    maxTailTurns: 2,
    maxTailTokensPerTurn: 95,
    maxBulletTokens: 42,
    includeLogsWhenKept: true,
  },
  compact: {
    maxDone: 3,
    maxNext: 3,
    maxDecisions: 3,
    maxRuledOut: 3,
    maxQuestions: 2,
    maxFiles: 8,
    maxTailTurns: 2,
    maxTailTokensPerTurn: 45,
    maxBulletTokens: 26,
    includeLogsWhenKept: false,
  },
  minimal: {
    maxDone: 2,
    maxNext: 2,
    maxDecisions: 2,
    maxRuledOut: 2,
    maxQuestions: 1,
    maxFiles: 6,
    maxTailTurns: 1,
    maxTailTokensPerTurn: 28,
    maxBulletTokens: 18,
    includeLogsWhenKept: false,
  },
};

function generateHandoffId(): string {
  const tsHex = Date.now().toString(36).toUpperCase().padStart(9, "0");
  const randHex = crypto.randomBytes(6).toString("hex").toUpperCase();
  return `HO_${tsHex}_${randHex}`;
}

/**
 * Grounds candidate relative/absolute file paths against the actual workspace on disk
 * whenever the workspace directory exists, eliminating hallucinated paths.
 */
export function groundWorkspaceFiles(
  candidates: string[],
  workspacePath: string,
  verifyOnDisk = true,
): string[] {
  const cleaned = dedupeStrings(
    candidates
      .map((c) => unquoteArgString(c))
      .filter((c) => c.length > 0 && !isIgnoredArtifactPath(c)),
  );
  if (!verifyOnDisk || !workspacePath || !fs.existsSync(workspacePath)) {
    return cleaned.filter((c) =>
      workspacePath ? !path.isAbsolute(c) && !c.startsWith("~/") : true,
    );
  }

  const resolvedWs = path.resolve(workspacePath);
  const grounded: string[] = [];

  for (const candidate of cleaned) {
    if (!candidate) continue;
    const abs = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(resolvedWs, candidate);
    // Reject files outside the active workspace (e.g. ~/.gemini/antigravity/brain/*)
    if (!abs.startsWith(`${resolvedWs}${path.sep}`)) {
      continue;
    }
    const rel = path.relative(resolvedWs, abs).split(path.sep).join("/");
    if (!rel || isIgnoredArtifactPath(rel)) {
      continue;
    }
    try {
      if (fs.statSync(abs).isFile()) {
        grounded.push(rel);
      }
    } catch {
      // Skip non-existent paths
    }
  }

  return dedupeStrings(grounded);
}

function trimBullets(items: string[], maxItems: number, maxTokens: number): string[] {
  return items
    .slice(0, maxItems)
    .map((item) => truncateToTokens(item.trim(), maxTokens))
    .filter(Boolean);
}

function renderMarkdownPacket(params: {
  sourceHarness: string;
  targetHarness: string;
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
  prunedLogs: string[];
  rawRefs: string[];
  keptChunks: Set<ChunkId>;
}): string {
  const isMinimal = params.density === "minimal";
  const lines: string[] = [];

  if (isMinimal) {
    lines.push(
      `# Meld Handoff (${params.sourceHarness} -> ${params.targetHarness} | ${params.gitBranch})`,
    );
    lines.push(`Workspace: ${params.workspacePath}`);
    lines.push(`## 1. Goal\n${params.goal}`);

    if (params.keptChunks.has("decisions") && params.doneWithProof.length > 0) {
      lines.push(
        `## 2. Done+Proof\n${params.doneWithProof.map((x) => `- ${x}`).join("\n")}`,
      );
    }
    if (params.nextSteps.length > 0) {
      lines.push(
        `## 3. Next\n${params.nextSteps.map((x) => `- ${x}`).join("\n")}`,
      );
    }
    if (params.keptChunks.has("decisions") && params.decisions.length > 0) {
      lines.push(
        `## 4. Decisions\n${params.decisions.map((x) => `- ${x}`).join("\n")}`,
      );
    }
    if (params.keptChunks.has("pitfalls") && params.ruledOut.length > 0) {
      lines.push(
        `## 5. Ruled-Out\n${params.ruledOut.map((x) => `- ${x}`).join("\n")}`,
      );
    }
    if (params.keptChunks.has("pitfalls") && params.openQuestions.length > 0) {
      lines.push(
        `## 6. Open Qs\n${params.openQuestions.map((x) => `- ${x}`).join("\n")}`,
      );
    }
    if (params.keptChunks.has("files")) {
      const filePart =
        params.files.length > 0 ? params.files.join(", ") : "(none)";
      lines.push(
        `## 7. Files & Verify\nFiles: ${filePart}\nVerify: \`${params.verifyCmd}\``,
      );
    }
    if (params.verbatimTail.length > 0) {
      lines.push(
        `## 8. Verbatim Tail\n${params.verbatimTail
          .map((t) => `[${t.role}] ${t.text}`)
          .join("\n")}`,
      );
    }
    return lines.join("\n\n");
  }

  lines.push(`# Meld Context Handoff Packet`);
  lines.push(
    `- Source: \`${params.sourceHarness}\` -> Target: \`${params.targetHarness}\` | Branch: \`${params.gitBranch}\` | Density: \`${params.density}\``,
  );
  lines.push(`- Workspace: \`${params.workspacePath}\``);

  lines.push(`## 1. Goal\n${params.goal}`);

  lines.push(
    `## 2. Completed + Verification Proof\n${
      params.keptChunks.has("decisions") && params.doneWithProof.length > 0
        ? params.doneWithProof.map((x) => `- ${x}`).join("\n")
        : "- (omitted or none recorded yet)"
    }`,
  );

  lines.push(
    `## 3. Immediate Next Steps\n${
      params.nextSteps.length > 0
        ? params.nextSteps.map((x) => `- ${x}`).join("\n")
        : "- Continue from current workspace state and run verification command."
    }`,
  );

  lines.push(
    `## 4. Architectural Decisions + Rationale\n${
      params.keptChunks.has("decisions") && params.decisions.length > 0
        ? params.decisions.map((x) => `- ${x}`).join("\n")
        : "- (none selected)"
    }`,
  );

  lines.push(
    `## 5. Ruled-Out Approaches / Dead Ends\n${
      params.keptChunks.has("pitfalls") && params.ruledOut.length > 0
        ? params.ruledOut.map((x) => `- ${x}`).join("\n")
        : "- None recorded."
    }`,
  );

  lines.push(
    `## 6. Open Questions\n${
      params.keptChunks.has("pitfalls") && params.openQuestions.length > 0
        ? params.openQuestions.map((x) => `- ${x}`).join("\n")
        : "- None."
    }`,
  );

  if (params.keptChunks.has("files")) {
    const fileLines =
      params.files.length > 0
        ? params.files.map((f) => `- \`${f}\``).join("\n")
        : "- (no modified workspace files)";
    lines.push(
      `## 7. Exact Files + Verify Command\n${fileLines}\n- Verify command: \`${params.verifyCmd}\``,
    );
  } else {
    lines.push(`## 7. Exact Files + Verify Command\n- (files chunk excluded)`);
  }

  lines.push(
    `## 8. Verbatim Tail\n${
      params.verbatimTail.length > 0
        ? params.verbatimTail
            .map((t) => `**${t.role}:** ${t.text}`)
            .join("\n\n")
        : "- (no trailing turns)"
    }`,
  );

  if (params.keptChunks.has("logs") && params.prunedLogs.length > 0) {
    lines.push(
      `### Pruned Log Anchors\n${params.prunedLogs
        .slice(0, 2)
        .map((l) => `\`\`\`text\n${l}\n\`\`\``)
        .join("\n")}${
        params.rawRefs.length > 0
          ? `\nRaw refs: ${params.rawRefs.slice(0, 4).join(", ")}`
          : ""
      }`,
    );
  }

  return lines.join("\n\n");
}

/**
 * Optional 1-shot LLM prose polish (ONLY invoked when an explicit API key is passed).
 * Keeps file paths, verify command, and verbatim tail immutable and scrubs output.
 */
async function polishMarkdownOnce(
  markdown: string,
  options: LlmPolishOptions,
): Promise<string> {
  const prompt = [
    "Tighten the prose of this Meld engineering handoff packet into crisp, high-signal technical bullet points.",
    "STRICT RULES:",
    "1. Preserve ALL 8 section headings, ALL exact file paths, ALL verify commands, and ALL Verbatim Tail lines byte-for-byte.",
    "2. Never invent file paths, commands, or facts.",
    "3. Output markdown only, under 1200 tokens.",
    "",
    markdown,
  ].join("\n");

  try {
    if (options.provider === "gemini") {
      const model = options.model ?? "gemini-2.5-flash";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(options.apiKey)}`;
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 1200, temperature: 0.1 },
        }),
      });
      if (!res.ok) return markdown;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      const text = data.candidates?.[0]?.content?.parts
        ?.map((p) => p.text ?? "")
        .join("")
        .trim();
      return text && text.length > 60 ? scrubSecrets(text).sanitized : markdown;
    }

    if (options.provider === "anthropic") {
      const model = options.model ?? "claude-3-5-haiku-latest";
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": options.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 1200,
          temperature: 0.1,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!res.ok) return markdown;
      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      const text = data.content
        ?.filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("")
        .trim();
      return text && text.length > 60 ? scrubSecrets(text).sanitized : markdown;
    }
  } catch {
    return markdown;
  }

  return markdown;
}

/**
 * Deterministic 8-section handoff packet builder with 4-tier density dial
 * (`full` | `balanced` | `compact` | `minimal`), workspace path grounding,
 * auto-seeded doom-loop dead ends, and mandatory pre-output secret scrubbing.
 */
export function buildHandoffPacket(
  parsed: ParsedSessionTranscript,
  request: HandoffRequest,
  options?: DistillOptions,
): HandoffPacket {
  const cfg = DENSITY_CONFIGS[request.density];
  const keptChunks = new Set<ChunkId>(request.keptChunks);
  // Secrets chunk is always locked on (scrubbed) and goal is always retained
  keptChunks.add("secrets");
  keptChunks.add("goal");

  const workspacePath = parsed.snapshot.workspacePath;
  let secretsMasked = parsed.snapshot.secretsDetected;

  const scrubOne = (val: string): string => {
    const res = scrubSecrets(val);
    secretsMasked += res.count;
    return res.sanitized;
  };
  const scrubMany = (vals: string[]): string[] => {
    const res = scrubStringArray(vals);
    secretsMasked += res.count;
    return res.sanitized;
  };

  const goal = truncateToTokens(
    scrubOne(unwrapUserInput(parsed.goal) || parsed.snapshot.title),
    request.density === "minimal" ? 36 : 75,
  );

  const doneWithProof = keptChunks.has("decisions")
    ? trimBullets(scrubMany(parsed.doneWithProof), cfg.maxDone, cfg.maxBulletTokens)
    : [];

  const nextSteps = trimBullets(
    scrubMany(parsed.nextSteps),
    cfg.maxNext,
    cfg.maxBulletTokens,
  );

  const decisions = keptChunks.has("decisions")
    ? trimBullets(scrubMany(parsed.decisions), cfg.maxDecisions, cfg.maxBulletTokens)
    : [];

  // Auto-seed dead ends from doom-loops + explicit ruled-out entries
  const loopEntries = parsed.allLoopSignals
    .filter((s) => s.reason)
    .map((s) => `Avoid ${s.kind} loop: ${s.reason}`);
  const mergedRuledOut = dedupeStrings(
    [...loopEntries, ...parsed.ruledOut].filter((item) => !isTransientInfraError(item)),
  );
  const ruledOut = keptChunks.has("pitfalls")
    ? trimBullets(scrubMany(mergedRuledOut), cfg.maxRuledOut, cfg.maxBulletTokens)
    : [];

  const openQuestions = keptChunks.has("pitfalls")
    ? trimBullets(
        scrubMany(parsed.openQuestions),
        cfg.maxQuestions,
        cfg.maxBulletTokens,
      )
    : [];

  // Ground workspace file paths on disk when available (0 hallucinated paths)
  const rawCandidateFiles = dedupeStrings([
    ...parsed.filesModified,
    ...parsed.filesRead,
  ]);
  const groundedFiles = groundWorkspaceFiles(
    rawCandidateFiles,
    workspacePath,
    options?.verifyWorkspacePaths !== false,
  );
  const files = keptChunks.has("files")
    ? scrubMany(groundedFiles).slice(0, cfg.maxFiles)
    : [];

  const verifyCmd = scrubOne(unquoteArgString(parsed.verifyCmd || "npm test"));

  // Verbatim tail: last N user/assistant turns unedited (capped per tier, scrubbed)
  const verbatimTail = parsed.verbatimTurns
    .slice(-cfg.maxTailTurns)
    .map((t) => ({
      role: t.role,
      text: truncateToTokens(
        scrubOne(t.role === "user" ? unwrapUserInput(t.text) : t.text),
        cfg.maxTailTokensPerTurn,
      ),
    }))
    .filter((t) => t.text.trim().length > 0);

  const prunedLogs =
    keptChunks.has("logs") && cfg.includeLogsWhenKept
      ? scrubMany(parsed.prunedLogs.slice(0, 2))
      : [];

  const renderedRaw = renderMarkdownPacket({
    sourceHarness: parsed.snapshot.harness,
    targetHarness: request.targetHarness,
    workspacePath,
    gitBranch: parsed.snapshot.gitBranch,
    density: request.density,
    goal,
    doneWithProof,
    nextSteps,
    decisions,
    ruledOut,
    openQuestions,
    files,
    verifyCmd,
    verbatimTail,
    prunedLogs,
    rawRefs: parsed.rawRefs,
    keptChunks,
  });

  // Final mandatory secret sweep on rendered markdown
  const finalScrub = scrubSecrets(renderedRaw);
  secretsMasked += finalScrub.count;
  const renderedMd = finalScrub.sanitized;

  const estTokens = countTokens(renderedMd);
  const originalTokens =
    parsed.snapshot.activeTotalTokens > 0
      ? parsed.snapshot.activeTotalTokens
      : parsed.rawTranscriptTokens;
  const reductionPct =
    originalTokens > 0
      ? Number(
          Math.max(
            0,
            ((originalTokens - estTokens) / originalTokens) * 100,
          ).toFixed(1),
        )
      : 0;

  let rulesSavedPath: string | undefined;
  let rulesSavedCount: number | undefined;

  if (
    request.savePitfallsToRules &&
    options?.applyRulesWrite !== false &&
    ruledOut.length > 0
  ) {
    const written = writePitfallsToRules(
      workspacePath,
      request.targetHarness,
      ruledOut,
    );
    rulesSavedPath = written.filePath;
    rulesSavedCount = written.addedCount;
  }

  return {
    id: generateHandoffId(),
    sourceSessionId: parsed.snapshot.id,
    sourceHarness: parsed.snapshot.harness,
    targetHarness: request.targetHarness,
    workspacePath,
    gitBranch: parsed.snapshot.gitBranch,
    density: request.density,
    goal,
    doneWithProof,
    nextSteps,
    decisions,
    ruledOut,
    openQuestions,
    files,
    verifyCmd,
    verbatimTail,
    renderedMd,
    estTokens,
    originalTokens,
    reductionPct,
    secretsMasked,
    rulesSavedPath,
    rulesSavedCount,
    createdAt: Date.now(),
  };
}

/**
 * Async wrapper that runs deterministic distillation and optionally applies
 * a single 1-shot LLM polish call ONLY when an explicit API key is provided.
 */
export async function buildHandoffPacketAsync(
  parsed: ParsedSessionTranscript,
  request: HandoffRequest,
  options?: DistillOptions,
): Promise<HandoffPacket> {
  const packet = buildHandoffPacket(parsed, request, options);
  if (!options?.llmPolish?.apiKey) {
    return packet;
  }

  const polished = await polishMarkdownOnce(
    packet.renderedMd,
    options.llmPolish,
  );
  const scrubbed = scrubSecrets(polished);
  const estTokens = countTokens(scrubbed.sanitized);
  const reductionPct =
    packet.originalTokens > 0
      ? Number(
          Math.max(
            0,
            ((packet.originalTokens - estTokens) / packet.originalTokens) * 100,
          ).toFixed(1),
        )
      : 0;

  return {
    ...packet,
    renderedMd: scrubbed.sanitized,
    estTokens,
    reductionPct,
    secretsMasked: packet.secretsMasked + scrubbed.count,
  };
}
