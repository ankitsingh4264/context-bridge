import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MeldStore,
  buildHandoffPacket,
  containsSecret,
  countTokens,
  parseAntigravityTranscript,
  parseClaudeCodeTranscript,
  type DensityLevel,
  type ParsedSessionTranscript,
} from "../core/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");

interface FixtureEvalSpec {
  name: string;
  file: string;
  parser: "antigravity" | "claude_code";
  isBloated: boolean;
  expectedLoopRisk: "none" | "warn" | "critical";
  requiredFactKeywords: string[];
  requiredFilePath: string;
  forbiddenSecretFragments: string[];
}

const EVAL_SPECS: FixtureEvalSpec[] = [
  {
    name: "bloated-antigravity",
    file: "bloated-antigravity.jsonl",
    parser: "antigravity",
    isBloated: true,
    expectedLoopRisk: "critical",
    requiredFactKeywords: ["CHECKPOINT", "vitest"],
    requiredFilePath: "packages/core/parsers/antigravityParser.ts",
    forbiddenSecretFragments: [
      "sk-proj-fakeTEST99887766554433221100aabbcc",
      "AIzaSyFakeTEST11223344556677889900abcde",
      "staging-db-password-9942-secret",
      "<private>",
    ],
  },
  {
    name: "bloated-claude-code",
    file: "bloated-claude-code.jsonl",
    parser: "claude_code",
    isBloated: true,
    expectedLoopRisk: "critical",
    requiredFactKeywords: ["tombstone", "npm test"],
    requiredFilePath: "packages/core/store.ts",
    forbiddenSecretFragments: [
      "sk-ant-api03-fakeTEST00112233445566778899",
      "ghp_FakeTestToken1234567890abcdefghij",
      "claude-local-db-token-7731",
      "<private>",
    ],
  },
  {
    name: "healthy-antigravity",
    file: "healthy-antigravity.jsonl",
    parser: "antigravity",
    isBloated: false,
    expectedLoopRisk: "none",
    requiredFactKeywords: ["tokenizer", "npm run build:mcp"],
    requiredFilePath: "packages/core/tokenizer.ts",
    forbiddenSecretFragments: ["<private>"],
  },
];

const DENSITIES: DensityLevel[] = ["full", "balanced", "compact", "minimal"];

function parseFixture(spec: FixtureEvalSpec): ParsedSessionTranscript {
  const fullPath = path.join(FIXTURES_DIR, spec.file);
  if (spec.parser === "antigravity") {
    return parseAntigravityTranscript(fullPath, { workspacePath: REPO_ROOT });
  }
  return parseClaudeCodeTranscript(fullPath, { workspacePath: REPO_ROOT });
}

function runAllEvals(): void {
  const failures: string[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meld-eval-"));
  const dbPath = path.join(tmpDir, "eval.db");
  const store = new MeldStore(dbPath);

  console.log("\n=== Meld AI Engineering Eval Suite ===");
  console.log(
    "Fixture".padEnd(22) +
      "ActiveTok".padStart(10) +
      "RawTok".padStart(8) +
      "MinTok".padStart(8) +
      "ActRed%".padStart(9) +
      "RawRed%".padStart(9) +
      "Secrets".padStart(9) +
      "Halluc".padStart(8) +
      "Loop".padStart(10) +
      "  Status",
  );
  console.log("-".repeat(103));

  try {
    for (const spec of EVAL_SPECS) {
      const parsed = parseFixture(spec);
      store.upsertSession(parsed.snapshot);

      const fixtureFailures: string[] = [];
      let totalHallucinated = 0;
      let totalLeakedSecrets = 0;
      let minimalTokens = 0;
      let minimalActiveReduction = 0;
      let minimalRawReduction = 0;

      if (parsed.snapshot.loopSignal.risk !== spec.expectedLoopRisk) {
        fixtureFailures.push(
          `loopRisk=${parsed.snapshot.loopSignal.risk} (expected ${spec.expectedLoopRisk})`,
        );
      }

      for (const density of DENSITIES) {
        const packet = buildHandoffPacket(
          parsed,
          {
            sessionId: parsed.snapshot.id,
            keptChunks: ["goal", "files", "decisions", "pitfalls", "secrets"],
            density,
            targetHarness:
              spec.parser === "antigravity" ? "claude_code" : "antigravity",
            savePitfallsToRules: false,
          },
          { applyRulesWrite: false, verifyWorkspacePaths: true },
        );

        // Persist minimal & balanced packets into SQLite to verify zero secret leakage in storage
        if (density === "minimal" || density === "balanced") {
          store.saveHandoff(packet);
        }

        // 1. Secret redaction assertion (100% redaction)
        if (containsSecret(packet.renderedMd)) {
          totalLeakedSecrets += 1;
          fixtureFailures.push(`[${density}] containsSecret(renderedMd) === true`);
        }
        for (const fragment of spec.forbiddenSecretFragments) {
          if (packet.renderedMd.includes(fragment)) {
            totalLeakedSecrets += 1;
            fixtureFailures.push(`[${density}] leaked secret fragment: ${fragment.slice(0, 12)}...`);
          }
        }

        // 2. Zero hallucinated file paths assertion
        for (const relPath of packet.files) {
          const abs = path.resolve(REPO_ROOT, relPath);
          if (!fs.existsSync(abs)) {
            totalHallucinated += 1;
            fixtureFailures.push(`[${density}] hallucinated path: ${relPath}`);
          }
        }

        // 3. Key-fact retention (check on balanced & minimal)
        if (density === "balanced" || density === "minimal") {
          const lower = packet.renderedMd.toLowerCase();
          for (const kw of spec.requiredFactKeywords) {
            if (!lower.includes(kw.toLowerCase())) {
              fixtureFailures.push(`[${density}] missing key fact "${kw}"`);
            }
          }
          if (!packet.files.includes(spec.requiredFilePath)) {
            fixtureFailures.push(
              `[${density}] missing grounded file "${spec.requiredFilePath}" (got: ${packet.files.join(", ")})`,
            );
          }
          if (spec.isBloated && packet.ruledOut.length === 0) {
            fixtureFailures.push(`[${density}] missing doom-loop ruledOut entry`);
          }
        }

        if (density === "minimal") {
          minimalTokens = countTokens(packet.renderedMd);
          minimalActiveReduction = packet.reductionPct;
          minimalRawReduction = Number(
            (
              ((parsed.rawTranscriptTokens - minimalTokens) /
                Math.max(1, parsed.rawTranscriptTokens)) *
              100
            ).toFixed(1),
          );

          // 4. >90% compression assertion on bloated sessions (BOTH active context AND raw transcript!)
          if (spec.isBloated) {
            if (minimalActiveReduction <= 90) {
              fixtureFailures.push(
                `minimal active reduction ${minimalActiveReduction}% <= 90%`,
              );
            }
            if (minimalRawReduction <= 90) {
              fixtureFailures.push(
                `minimal raw-transcript reduction ${minimalRawReduction}% <= 90% (raw=${parsed.rawTranscriptTokens}, min=${minimalTokens})`,
              );
            }
          } else if (minimalActiveReduction <= 90) {
            fixtureFailures.push(
              `healthy active reduction ${minimalActiveReduction}% <= 90%`,
            );
          }
        }
      }

      // Also verify raw DB file contains zero forbidden secret fragments
      const dbBytes = fs.readFileSync(dbPath, "latin1");
      for (const fragment of spec.forbiddenSecretFragments) {
        if (fragment !== "<private>" && dbBytes.includes(fragment)) {
          totalLeakedSecrets += 1;
          fixtureFailures.push(`SQLite DB persisted unredacted secret: ${fragment.slice(0, 12)}...`);
        }
      }

      const status = fixtureFailures.length === 0 ? "PASS" : "FAIL";
      console.log(
        spec.name.padEnd(22) +
          String(parsed.snapshot.activeTotalTokens).padStart(10) +
          String(parsed.rawTranscriptTokens).padStart(8) +
          String(minimalTokens).padStart(8) +
          `${minimalActiveReduction.toFixed(1)}%`.padStart(9) +
          `${minimalRawReduction.toFixed(1)}%`.padStart(9) +
          `${totalLeakedSecrets === 0 ? "100%" : `LEAK(${totalLeakedSecrets})`}`.padStart(9) +
          String(totalHallucinated).padStart(8) +
          parsed.snapshot.loopSignal.risk.padStart(10) +
          `  ${status}`,
      );

      for (const f of fixtureFailures) {
        failures.push(`${spec.name}: ${f}`);
      }
    }
  } finally {
    store.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup errors
    }
  }

  console.log("-".repeat(103));
  if (failures.length > 0) {
    console.error(`\nEVAL FAILED (${failures.length} issues):`);
    for (const err of failures) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `\nALL AI EVALS PASSED GREEN (3 fixtures x 4 densities | >90% minimal compression | 100% secret redaction | 0 hallucinated paths | key-fact retention verified)\n`,
  );
}

runAllEvals();
