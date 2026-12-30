import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import {
  MeldStore,
  buildHandoffPacket,
  containsSecret,
  countTokens,
  detectDoomLoop,
  discoverAntigravitySummaries,
  discoverClaudeCodeSessions,
  jaccardSimilarity,
  parseAntigravityTranscript,
  parseAntigravityTranscriptContent,
  parseClaudeCodeTranscript,
  parseClaudeCodeTranscriptContent,
  pruneLogOutput,
  scrubSecrets,
  truncateToTokens,
  writePitfallsToRules,
  type ToolEvent,
} from "../packages/core/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const FIXTURES_DIR = path.join(REPO_ROOT, "fixtures");
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe("Tokenizer (js-tiktoken cl100k_base)", () => {
  it("counts BPE tokens accurately and truncates within budget", () => {
    expect(countTokens("")).toBe(0);
    const sample = "Meld keeps coding agent working memory crisp and lossless across sessions.";
    const tokens = countTokens(sample);
    expect(tokens).toBeGreaterThan(8);
    expect(tokens).toBeLessThan(25);

    const truncated = truncateToTokens(sample, 6);
    expect(countTokens(truncated)).toBeLessThanOrEqual(6);
  });
});

describe("Secret & Privacy Scrubber (100% redaction)", () => {
  it("redacts every secret class and strips <private> spans completely", () => {
    const rawSecrets = [
      "sk-proj-fakeTEST99887766554433221100aabbcc",
      "sk-ant-api03-fakeTEST00112233445566778899",
      "AIzaSyFakeTEST11223344556677889900abcde",
      "ghp_FakeTestToken1234567890abcdefghij",
      "github_pat_11FAKE0000_abcdefghijklmnopqrstuvwxyz123456",
      "AKIAIOSFODNN7EXAMPLE",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      "superSecretBearerCredential9876543210",
      "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSk",
      "super-secret-db-pass-999",
      "top-secret-private-note-42",
    ];

    const payload = [
      `OPENAI_KEY=${rawSecrets[0]}`,
      `ANTHROPIC_KEY=${rawSecrets[1]}`,
      `GEMINI_KEY=${rawSecrets[2]}`,
      `GH=${rawSecrets[3]} and ${rawSecrets[4]}`,
      `AWS=${rawSecrets[5]}`,
      `JWT=${rawSecrets[6]}`,
      `Authorization: Bearer ${rawSecrets[7]}`,
      `-----BEGIN RSA PRIVATE KEY-----\n${rawSecrets[8]}\n-----END RSA PRIVATE KEY-----`,
      `DATABASE_URL=postgres://admin:${rawSecrets[9]}@db.internal:5432/app`,
      `Keep safe <private>${rawSecrets[10]}</private> outside memory.`,
    ].join("\n");

    const res = scrubSecrets(payload);
    expect(res.count).toBeGreaterThanOrEqual(11);
    expect(res.types).toEqual(
      expect.arrayContaining([
        "private_span",
        "pem_private_key",
        "anthropic_key",
        "api_key_sk",
        "google_api_key",
        "github_token",
        "aws_access_key",
        "jwt",
        "bearer_token",
        "env_secret",
      ]),
    );

    for (const secret of rawSecrets) {
      expect(res.sanitized).not.toContain(secret);
    }
    expect(res.sanitized).not.toContain("<private>");
    expect(containsSecret(res.sanitized)).toBe(false);
  });
});

describe("4-Signal Doom-Loop Detector", () => {
  it("detects Signal 1: exact tool repeat >= 3", () => {
    const events: ToolEvent[] = [
      { tool: "run_command", args: { CommandLine: "npm test" }, exitCode: 1, isError: true },
      { tool: "run_command", args: { CommandLine: "npm test" }, exitCode: 1, isError: true },
      { tool: "run_command", args: { CommandLine: "npm test" }, exitCode: 1, isError: true },
    ];
    const signal = detectDoomLoop(events);
    expect(signal.risk).toBe("critical");
    expect(signal.kind).toBe("exact_repeat");
    expect(signal.count).toBe(3);
  });

  it("detects Signal 2: alternating period-2 A->B->A->B->A->B cycle >= 3", () => {
    const events: ToolEvent[] = [
      { tool: "Edit", args: { file_path: "packages/core/store.ts", new_string: "v1" } },
      { tool: "Bash", args: { command: "npm test" }, exitCode: 1, isError: true },
      { tool: "Edit", args: { file_path: "packages/core/store.ts", new_string: "v2" } },
      { tool: "Bash", args: { command: "npm test" }, exitCode: 1, isError: true },
      { tool: "Edit", args: { file_path: "packages/core/store.ts", new_string: "v3" } },
      { tool: "Bash", args: { command: "npm test" }, exitCode: 1, isError: true },
    ];
    const signal = detectDoomLoop(events);
    expect(signal.risk).toBe("critical");
    expect(signal.kind).toBe("alternating_cycle");
    expect(signal.count).toBe(3);
  });

  it("detects Signal 3: read thrash >= 4 reads with 0 edits", () => {
    const events: ToolEvent[] = [
      { tool: "read_file", args: { Path: "packages/core/distiller.ts", StartLine: 1 } },
      { tool: "read_file", args: { Path: "packages/core/distiller.ts", StartLine: 40 } },
      { tool: "read_file", args: { Path: "packages/core/distiller.ts", StartLine: 80 } },
      { tool: "read_file", args: { Path: "packages/core/distiller.ts", StartLine: 120 } },
    ];
    const signal = detectDoomLoop(events);
    expect(signal.risk).toBe("warn");
    expect(signal.kind).toBe("read_thrash");
    expect(signal.count).toBe(4);
  });

  it("detects Signal 4: stderr Jaccard similarity > 0.8 across 3 consecutive failures", () => {
    const err1 = "AssertionError: expected 529322 to equal 72410 at parseAntigravityTranscript (antigravityParser.ts:241:18) in 14ms";
    const err2 = "AssertionError: expected 529322 to equal 72410 at parseAntigravityTranscript (antigravityParser.ts:242:18) in 19ms";
    const err3 = "AssertionError: expected 529322 to equal 72410 at parseAntigravityTranscript (antigravityParser.ts:243:18) in 22ms";
    expect(jaccardSimilarity(err1, err2)).toBeGreaterThan(0.8);

    const events: ToolEvent[] = [
      { tool: "run_command", args: { CommandLine: "npx vitest run -t a" }, exitCode: 1, isError: true, stderr: err1 },
      { tool: "run_command", args: { CommandLine: "npx vitest run -t b" }, exitCode: 1, isError: true, stderr: err2 },
      { tool: "run_command", args: { CommandLine: "npx vitest run -t c" }, exitCode: 1, isError: true, stderr: err3 },
    ];
    const signal = detectDoomLoop(events);
    expect(signal.risk).toBe("critical");
    expect(signal.kind).toBe("stderr_stagnation");
    expect(signal.count).toBe(3);
  });

  it("returns risk none for healthy read -> edit -> passing test workflow", () => {
    const events: ToolEvent[] = [
      { tool: "read_file", args: { Path: "packages/core/tokenizer.ts" } },
      { tool: "edit_file", args: { Path: "packages/core/tokenizer.ts" } },
      { tool: "run_command", args: { CommandLine: "npm test" }, exitCode: 0, isError: false },
    ];
    const signal = detectDoomLoop(events);
    expect(signal.risk).toBe("none");
    expect(signal.count).toBe(0);
  });
});

describe("Log Pruner", () => {
  it("strips ANSI codes, spinners, and passing lines while keeping error frames & raw_ref", () => {
    const esc = "\u001b";
    const rawLog = [
      `${esc}[36m⠋ Running vitest suite 30%${esc}[0m`,
      `[#####.....] 50% compiling`,
      ...Array.from(
        { length: 20 },
        (_, i) => `${esc}[32m✓${esc}[0m tests/core.test.ts > case #${i + 1} (2ms)`,
      ),
      `${esc}[31mFAIL${esc}[0m tests/core.test.ts > parser guard`,
      `${esc}[31mAssertionError: expected 529322 to equal 72410${esc}[0m`,
      `  ❯ packages/core/parsers/antigravityParser.ts:241:18`,
    ].join("\n");

    const res = pruneLogOutput(rawLog, { sourceRef: "ag-test:step:13", startByte: 1024 });
    expect(res.pruned).not.toContain("\u001b[");
    expect(res.pruned).toContain("AssertionError: expected 529322 to equal 72410");
    expect(res.pruned).toContain("packages/core/parsers/antigravityParser.ts:241:18");
    expect(res.pruned).toContain("raw_ref=ag-test:step:13:");
    expect(res.savedTokens).toBeGreaterThan(80);
    expect(res.rawRefs.length).toBeGreaterThan(0);
  });
});

describe("Antigravity Parser (CHECKPOINT guard & read-only summaries DB)", () => {
  it("parses bloated-antigravity.jsonl accurately with active vs cumulative math & loop detection", () => {
    const parsed = parseAntigravityTranscript(
      path.join(FIXTURES_DIR, "bloated-antigravity.jsonl"),
      { workspacePath: REPO_ROOT },
    );

    expect(parsed.snapshot.activeInputTokens).toBe(71530);
    expect(parsed.snapshot.activeOutputTokens).toBe(880);
    expect(parsed.snapshot.activeTotalTokens).toBe(72410);
    expect(parsed.snapshot.justCompacted).toBe(false);
    // Cumulative includes the earlier 529,322 CHECKPOINT + all PLANNER_RESPONSE turns
    expect(parsed.snapshot.cumulativeTotalTokens).toBeGreaterThan(800_000);
    expect(parsed.snapshot.secretsDetected).toBeGreaterThanOrEqual(3);
    expect(parsed.snapshot.loopSignal.risk).toBe("critical");
    expect(parsed.snapshot.logNoiseTokens).toBeGreaterThan(500);
  });

  it("NEVER reads active context from CHECKPOINT and flags justCompacted when CHECKPOINT is latest", () => {
    const content = [
      JSON.stringify({
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-30T12:00:00Z",
        content: "Refactor parser token math.",
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-30T12:01:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 4000,
        cache_read_tokens: 36000,
        output_tokens: 500,
        content: "Step 2 reply.",
      }),
      JSON.stringify({
        step_index: 3,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: "2026-12-30T12:02:00Z",
        model: "gemini-4-neon-high",
        input_tokens: 1200,
        cache_read_tokens: 529322,
        output_tokens: 2100,
        content: "Compaction summary.",
      }),
    ].join("\n");

    const parsed = parseAntigravityTranscriptContent(content, "checkpoint-tail.jsonl", {
      workspacePath: REPO_ROOT,
    });
    // Active MUST remain 40,500 from PLANNER_RESPONSE step 2 — NEVER 532,622 from CHECKPOINT!
    expect(parsed.snapshot.activeInputTokens).toBe(40000);
    expect(parsed.snapshot.activeOutputTokens).toBe(500);
    expect(parsed.snapshot.activeTotalTokens).toBe(40500);
    expect(parsed.snapshot.justCompacted).toBe(true);
    // Cumulative DOES count the CHECKPOINT summarization spend
    expect(parsed.snapshot.cumulativeTotalTokens).toBe(40500 + 1200 + 529322 + 2100);
  });

  it("queries conversation_summaries.db read-only filtering nesting_depth=0 & killed=0 with priority ordering", () => {
    const tmp = makeTempDir("meld-ag-db-");
    const dbPath = path.join(tmp, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time DATETIME,
        last_user_input_time DATETIME,
        workspace_uris TEXT,
        status TEXT,
        project_id TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle NUMERIC,
        killed NUMERIC
      );
    `);

    const ins = db.prepare(`
      INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Subagent (nesting_depth=1) — newest mtime, MUST be excluded!
    ins.run("sub-1", "Worker", 10, "2026-12-30 13:59:00+00:00", "0001-01-01 00:00:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "outside-of-project", "helper", "main-idle", 1, 1, 0);
    // Killed primary — MUST be excluded!
    ins.run("killed-1", "Killed Chat", 5, "2026-12-30 13:58:00+00:00", "2026-12-30 13:57:00+00:00", "[]", "CASCADE_RUN_STATUS_RUNNING", "outside-of-project", "", "", 0, 1, 1);
    // Idle primary (newer timestamp)
    ins.run("main-idle", "Idle Primary", 20, "2026-12-30 13:50:00+00:00", "2026-12-30 13:49:00+00:00", '["file:///Users/test/projects/context-bridge"]', "CASCADE_RUN_STATUS_IDLE", "outside-of-project", "", "", 0, 0, 0);
    // Not fully idle primary (middle priority)
    ins.run("main-busy-child", "Busy Child Primary", 25, "2026-12-30 13:40:00+00:00", "2026-12-30 13:39:00+00:00", '["file:///Users/test/projects/context-bridge"]', "CASCADE_RUN_STATUS_IDLE", "outside-of-project", "", "", 0, 1, 0);
    // Actively running primary (highest priority even if slightly older modified time)
    ins.run("main-running", "Running Primary", 30, "2026-12-30 13:30:00+00:00", "2026-12-30 13:29:00+00:00", '["file:///Users/test/projects/context-bridge"]', "CASCADE_RUN_STATUS_RUNNING", "outside-of-project", "", "", 0, 1, 0);
    db.close();

    const rows = discoverAntigravitySummaries({ antigravityDir: tmp, dbPath });
    expect(rows.map((r) => r.conversationId)).toEqual([
      "main-running",
      "main-busy-child",
      "main-idle",
    ]);
    expect(rows[0].workspacePath).toBe("/Users/test/projects/context-bridge");
  });

  it("parses healthy-antigravity.jsonl cleanly at 18.4k tokens with zero loops & zero secrets", () => {
    const parsed = parseAntigravityTranscript(
      path.join(FIXTURES_DIR, "healthy-antigravity.jsonl"),
      { workspacePath: REPO_ROOT },
    );
    expect(parsed.snapshot.activeTotalTokens).toBe(18400);
    expect(parsed.snapshot.loopSignal.risk).toBe("none");
    expect(parsed.snapshot.secretsDetected).toBe(0);
  });
});

describe("Claude Code Parser (LWW dedup, compact_boundary, additive cache, A->B cycle)", () => {
  it("parses bloated-claude-code.jsonl with LWW dedup, sidechain exclusion, compact reset, and alternating loop", () => {
    const parsed = parseClaudeCodeTranscript(
      path.join(FIXTURES_DIR, "bloated-claude-code.jsonl"),
      { workspacePath: REPO_ROOT },
    );

    // Final turn active context: input(1420) + cache_create(4500) + cache_read(62100) = 68020, output = 900 -> total 68920
    expect(parsed.snapshot.activeInputTokens).toBe(68020);
    expect(parsed.snapshot.activeOutputTokens).toBe(900);
    expect(parsed.snapshot.activeTotalTokens).toBe(68920);
    expect(parsed.snapshot.justCompacted).toBe(false);

    // Verify LWW output tokens: pre(1000) + side(600) + streamA(940, NOT 4+180+940!) + b1(220)+e2(310)+b2(240)+e3(290)+b3(260) + final(900, NOT 12+900!) = 4760
    expect(parsed.snapshot.cumulativeOutputTokens).toBe(4760);

    // Sidechain 92k & pre-compact 148k MUST NOT pollute active context; error & <synthetic> skipped!
    expect(parsed.snapshot.activeTotalTokens).toBeLessThan(70_000);

    // Alternating A->B->A->B->A->B Edit->Bash cycle detected!
    expect(parsed.snapshot.loopSignal.risk).toBe("critical");
    expect(parsed.snapshot.loopSignal.kind).toBe("alternating_cycle");
    expect(parsed.snapshot.loopSignal.count).toBeGreaterThanOrEqual(3);

    // Secrets detected & scrubbed
    expect(parsed.snapshot.secretsDetected).toBeGreaterThanOrEqual(3);
  });

  it("resets active context to 0 and flags justCompacted when compact_boundary is the latest event", () => {
    const content = [
      JSON.stringify({
        type: "assistant",
        uuid: "a1",
        requestId: "req1",
        isSidechain: false,
        message: {
          id: "msg1",
          role: "assistant",
          model: "claude-sonnet-4-6",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Pre-compact response." }],
          usage: {
            input_tokens: 5000,
            cache_creation_input_tokens: 10000,
            cache_read_input_tokens: 130000,
            output_tokens: 1000,
          },
        },
      }),
      JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        uuid: "cb1",
        isSidechain: false,
      }),
    ].join("\n");

    const parsed = parseClaudeCodeTranscriptContent(content, "cb-reset.jsonl");
    expect(parsed.snapshot.activeInputTokens).toBe(0);
    expect(parsed.snapshot.activeTotalTokens).toBe(0);
    expect(parsed.snapshot.justCompacted).toBe(true);
    expect(parsed.snapshot.cumulativeTotalTokens).toBe(146000);
  });

  it("gracefully returns [] when Claude Code directories do not exist", () => {
    const emptyHome = makeTempDir("meld-no-claude-");
    const sessions = discoverClaudeCodeSessions({
      homeDir: emptyHome,
      claudeConfigDir: "",
    });
    expect(sessions).toEqual([]);
  });
});

describe("Distiller & Rules Writer", () => {
  it("builds 8-section scrubbed handoffs across all 4 density tiers and writes deduped GEMINI.md pitfalls", () => {
    const parsed = parseAntigravityTranscript(
      path.join(FIXTURES_DIR, "bloated-antigravity.jsonl"),
      { workspacePath: REPO_ROOT },
    );

    const densities = ["full", "balanced", "compact", "minimal"] as const;
    const packets = densities.map((density) =>
      buildHandoffPacket(
        parsed,
        {
          sessionId: parsed.snapshot.id,
          keptChunks: ["goal", "files", "decisions", "pitfalls", "secrets"],
          density,
          targetHarness: "claude_code",
          savePitfallsToRules: false,
        },
        { applyRulesWrite: false, verifyWorkspacePaths: true },
      ),
    );

    // Strictly decreasing or bounded token counts from full -> minimal
    expect(packets[0].estTokens).toBeGreaterThan(packets[3].estTokens);
    expect(packets[1].estTokens).toBeGreaterThanOrEqual(packets[2].estTokens);
    expect(packets[2].estTokens).toBeGreaterThanOrEqual(packets[3].estTokens);

    for (const pkt of packets) {
      expect(containsSecret(pkt.renderedMd)).toBe(false);
      expect(pkt.renderedMd).not.toContain("sk-proj-fakeTEST");
      expect(pkt.renderedMd).not.toContain("AIzaSyFakeTEST");
      expect(pkt.renderedMd).not.toContain("staging-db-password-9942-secret");
      expect(pkt.ruledOut.length).toBeGreaterThan(0);
      expect(pkt.files.length).toBeGreaterThan(0);
      for (const file of pkt.files) {
        expect(fs.existsSync(path.resolve(REPO_ROOT, file))).toBe(true);
      }
    }

    // Rules writer append + dedup safety test
    const tmpWs = makeTempDir("meld-rules-");
    const geminiPath = path.join(tmpWs, "GEMINI.md");
    fs.writeFileSync(geminiPath, "# Project Rules\n\nKeep code clean.\n", "utf8");

    const first = writePitfallsToRules(tmpWs, "antigravity", [
      "Never read active tokens from CHECKPOINT records.",
      "Do not leak sk-proj-fakeTEST99887766554433221100aabbcc into markdown.",
    ]);
    expect(first.addedCount).toBe(2);
    expect(first.totalCount).toBe(2);

    const second = writePitfallsToRules(tmpWs, "antigravity", [
      "Never read active tokens from CHECKPOINT records.",
      "Always deduplicate Claude streaming chunks with LWW.",
    ]);
    expect(second.addedCount).toBe(1);
    expect(second.totalCount).toBe(3);

    const md = fs.readFileSync(geminiPath, "utf8");
    expect(md).toContain("# Project Rules");
    expect(md).toContain("<!-- MELD:PITFALLS -->");
    expect(md).toContain("<!-- /MELD:PITFALLS -->");
    expect(md).not.toContain("sk-proj-fakeTEST99887766554433221100aabbcc");
    expect(containsSecret(md)).toBe(false);
  });
});

describe("SQLite WAL + FTS5 Store (Tombstone-safe upserts & progressive disclosure)", () => {
  it("creates exact 5 tables, supports FTS5 search, scrubs secrets, and enforces tombstone safety", () => {
    const tmpDir = makeTempDir("meld-store-");
    const dbPath = path.join(tmpDir, "meld.db");
    const store = new MeldStore(dbPath);

    try {
      const tables = store.listTables();
      expect(tables).toEqual(
        expect.arrayContaining([
          "sessions",
          "turn_usage",
          "observations",
          "observations_fts",
          "handoffs",
        ]),
      );

      // Save observation containing a fake secret -> must scrub before write
      const obs1 = store.saveObservation({
        workspacePath: REPO_ROOT,
        harness: "antigravity",
        kind: "decision",
        title: "Use LWW deduplication for streaming turns",
        narrative:
          "Last-Write-Wins prevents output token undercounting. Never commit sk-proj-fakeTEST99887766554433221100aabbcc.",
        files: ["packages/core/parsers/claudeCodeParser.ts"],
        verifyCmd: "npm test",
      });
      expect(obs1.status).toBe("saved");
      expect(obs1.secretsMasked).toBeGreaterThanOrEqual(1);

      // Duplicate upsert -> deduped
      const dup = store.saveObservation({
        workspacePath: REPO_ROOT,
        harness: "antigravity",
        kind: "decision",
        title: "Use LWW deduplication for streaming turns",
        narrative:
          "Last-Write-Wins prevents output token undercounting. Never commit sk-proj-fakeTEST99887766554433221100aabbcc.",
      });
      expect(dup.status).toBe("deduped");
      expect(dup.id).toBe(obs1.id);

      // FTS5 search matches porter-stemmed terms
      const hits = store.searchObservations({
        query: "deduplicate streaming",
        workspacePath: REPO_ROOT,
      });
      expect(hits.length).toBe(1);
      expect(hits[0].id).toBe(obs1.id);

      // Details never leak raw secret
      const details = store.getObservationDetails([obs1.id]);
      expect(details.length).toBe(1);
      expect(details[0].narrative).not.toContain("sk-proj-fakeTEST");
      expect(containsSecret(details[0].narrative)).toBe(false);

      // Soft-delete tombstone test: re-inserting same hash MUST NOT revive unless force=true!
      expect(store.softDeleteObservation(obs1.id)).toBe(true);
      expect(
        store.searchObservations({ query: "streaming", workspacePath: REPO_ROOT }),
      ).toHaveLength(0);

      const revivedAttempt = store.saveObservation({
        workspacePath: REPO_ROOT,
        harness: "antigravity",
        kind: "decision",
        title: "Use LWW deduplication for streaming turns",
        narrative:
          "Last-Write-Wins prevents output token undercounting. Never commit sk-proj-fakeTEST99887766554433221100aabbcc.",
      });
      expect(revivedAttempt.status).toBe("tombstoned");
      expect(store.getObservationDetails([obs1.id])).toHaveLength(0);

      // Explicitly force=true restores it
      const forced = store.saveObservation(
        {
          workspacePath: REPO_ROOT,
          harness: "antigravity",
          kind: "decision",
          title: "Use LWW deduplication for streaming turns",
          narrative:
            "Last-Write-Wins prevents output token undercounting. Never commit sk-proj-fakeTEST99887766554433221100aabbcc.",
        },
        { force: true },
      );
      expect(forced.status).toBe("saved");
      expect(store.getObservationDetails([obs1.id])).toHaveLength(1);
    } finally {
      store.close();
    }
  });
});

describe("Plugin Installer", () => {
  it("writes compliant Antigravity plugin bundle and atomically merges Claude config", async () => {
    const tmp = makeTempDir("meld-plugin-");
    const targetDir = path.join(tmp, "plugins", "meld");
    const claudeCfg = path.join(tmp, ".claude.json");
    fs.writeFileSync(
      claudeCfg,
      JSON.stringify({ theme: "dark", mcpServers: { existingTool: { command: "echo" } } }),
      "utf8",
    );

    const { installMeldPlugin } = await import("../plugin/install-plugin.mjs");
    const result = installMeldPlugin({
      targetDir,
      installClaude: true,
      claudeConfigPath: claudeCfg,
      jsonOutput: false,
    });

    expect(result.antigravityInstalled).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "plugin.json"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "mcp_config.json"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "rules", "meld.md"))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, "assets", "logo.svg"))).toBe(true);

    const mcpCfg = JSON.parse(
      fs.readFileSync(path.join(targetDir, "mcp_config.json"), "utf8"),
    );
    expect(mcpCfg.mcpServers.meld.command).toBe("node");
    expect(mcpCfg.mcpServers.meld.args).toContain("--no-warnings");
    expect(mcpCfg.mcpServers.meld.args[1]).toContain("dist-mcp/mcp/server.js");
    expect(mcpCfg.mcpServers.meld.tools.meld_get_handoff.eager).toBe(true);
    expect(mcpCfg.mcpServers.meld.tools.meld_save_checkpoint.eager).toBe(true);

    const mergedClaude = JSON.parse(fs.readFileSync(claudeCfg, "utf8"));
    expect(mergedClaude.theme).toBe("dark");
    expect(mergedClaude.mcpServers.existingTool.command).toBe("echo");
    expect(mergedClaude.mcpServers.meld.type).toBe("stdio");
  });
});

describe("Spawned Stdio JSON-RPC MCP Server (packages/mcp/server.ts)", () => {
  class JsonRpcStdioClient {
    private buffer = "";
    private pending = new Map<
      number,
      { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
    >();
    private nextId = 1;
    readonly nonJsonLines: string[] = [];

    constructor(private readonly child: ChildProcessWithoutNullStreams) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        this.buffer += chunk;
        let idx = this.buffer.indexOf("\n");
        while (idx >= 0) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (line.length > 0) {
            try {
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (typeof msg.id === "number") {
                const waiter = this.pending.get(msg.id);
                if (waiter) {
                  this.pending.delete(msg.id);
                  waiter.resolve(msg);
                }
              }
            } catch {
              this.nonJsonLines.push(line);
            }
          }
          idx = this.buffer.indexOf("\n");
        }
      });
    }

    request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
      const id = this.nextId++;
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`JSON-RPC timeout waiting for ${method}`));
        }, 8000);
        this.pending.set(id, {
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        this.child.stdin.write(`${payload}\n`);
      });
    }

    notify(method: string, params?: Record<string, unknown>): void {
      const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
      this.child.stdin.write(`${payload}\n`);
    }
  }

  it("exposes exact 6 lean tools (<800 schema tokens) and executes all 6 over real stdio JSON-RPC", async () => {
    const tmpDir = makeTempDir("meld-mcp-stdio-");
    const dbPath = path.join(tmpDir, "meld-mcp.db");

    // Pre-seed a session snapshot so meld_context_status returns rich live telemetry
    const seedStore = new MeldStore(dbPath);
    const parsed = parseAntigravityTranscript(
      path.join(FIXTURES_DIR, "bloated-antigravity.jsonl"),
      { workspacePath: REPO_ROOT },
    );
    seedStore.upsertSession(parsed.snapshot);
    seedStore.close();

    const child = spawn(
      process.execPath,
      ["--no-warnings", "--import", "tsx", path.join(REPO_ROOT, "packages", "mcp", "server.ts")],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          MELD_DB_PATH: dbPath,
          MELD_HARNESS: "claude_code",
          MELD_DISABLE_LIVE_DISCOVERY: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const client = new JsonRpcStdioClient(child);

    try {
      // 1. Initialize handshake
      const initRes = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "meld-vitest-client", version: "1.0.0" },
      });
      expect(initRes.error).toBeUndefined();
      client.notify("notifications/initialized");

      // 2. tools/list -> exact 6 tools under 800 BPE schema tokens
      const listRes = await client.request("tools/list", {});
      const tools = ((listRes.result as { tools?: Array<{ name: string }> })?.tools ?? []);
      const toolNames = tools.map((t) => t.name);
      expect(toolNames).toEqual([
        "meld_get_handoff",
        "meld_save_checkpoint",
        "meld_search",
        "meld_timeline",
        "meld_get_details",
        "meld_context_status",
      ]);

      const schemaTokens = countTokens(JSON.stringify(tools));
      expect(schemaTokens).toBeLessThan(800);

      // Helper to call tool and parse JSON text response
      const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await client.request("tools/call", { name, arguments: args });
        expect(res.error).toBeUndefined();
        const content = (res.result as { content?: Array<{ text: string }> })?.content ?? [];
        expect(content.length).toBeGreaterThan(0);
        return JSON.parse(content[0].text) as Record<string, unknown>;
      };

      // 3. meld_save_checkpoint (decision with secret, dead_end, and handoff)
      const cp1 = await callTool("meld_save_checkpoint", {
        workspace: REPO_ROOT,
        kind: "decision",
        title: "Keep MCP toolset lean",
        body: "Cap MCP tools at 6 (<800 schema tokens). Mask sk-proj-fakeTEST99887766554433221100aabbcc.",
        files: ["packages/mcp/server.ts"],
        verify_cmd: "npm test",
      });
      expect(cp1.status).toBe("saved");
      expect(typeof cp1.id).toBe("number");

      const cp2 = await callTool("meld_save_checkpoint", {
        workspace: REPO_ROOT,
        kind: "dead_end",
        title: "Avoid CHECKPOINT active token reads",
        body: "Reading active context from CHECKPOINT inflates window fill to 529k.",
        files: ["packages/core/parsers/antigravityParser.ts"],
      });
      expect(cp2.status).toBe("saved");

      const cp3 = await callTool("meld_save_checkpoint", {
        workspace: REPO_ROOT,
        kind: "handoff",
        title: "Cross-harness handoff ready for Antigravity",
        body: "All 6 MCP tools verified; finish UI wiring next.",
        files: ["packages/mcp/server.ts", "packages/core/store.ts"],
        verify_cmd: "npm test",
      });
      expect(cp3.status).toBe("saved");
      expect(typeof cp3.handoff_id).toBe("string");

      // 4. meld_search (Layer 1 compact index)
      const searchHits = (await callTool("meld_search", {
        query: "lean MCP",
        workspace: REPO_ROOT,
      })) as unknown as Array<Record<string, unknown>>;
      expect(searchHits.length).toBeGreaterThanOrEqual(1);
      expect(searchHits[0].id).toBe(cp1.id);

      // 5. meld_timeline (Layer 2 chronological neighbors)
      const timeline = (await callTool("meld_timeline", {
        anchor_id: cp2.id,
        before: 2,
        after: 2,
      })) as unknown as Array<Record<string, unknown>>;
      expect(timeline.length).toBe(3);
      expect(timeline.map((t) => t.id)).toEqual([cp1.id, cp2.id, cp3.id]);

      // 6. meld_get_details (Layer 3 batch full scrubbed bodies)
      const details = (await callTool("meld_get_details", {
        ids: [cp1.id, cp2.id],
      })) as unknown as Array<Record<string, unknown>>;
      expect(details.length).toBe(2);
      expect(String(details[0].narrative)).not.toContain("sk-proj-fakeTEST");
      expect(containsSecret(String(details[0].narrative))).toBe(false);

      // 7. meld_get_handoff
      const handoff = await callTool("meld_get_handoff", {
        workspace: REPO_ROOT,
      });
      expect(handoff.id).toBe(cp3.handoff_id);
      expect(String(handoff.markdown)).toContain("Cross-harness handoff ready");

      // 8. meld_context_status
      const ctxStatus = await callTool("meld_context_status", {
        workspace: REPO_ROOT,
      });
      expect(ctxStatus.harness).toBe("antigravity");
      expect(ctxStatus.active_tokens).toBe(72410);
      expect(ctxStatus.loop_risk).toBe("critical");

      // Zero non-JSON stdout leakage!
      expect(client.nonJsonLines).toEqual([]);
    } finally {
      child.kill("SIGTERM");
    }
  });
});

describe("Real Antigravity Envelope Hygiene (5 live-handoff regression fixes)", () => {
  it("unwraps USER_REQUEST, unquotes tool args, filters artifacts/infra errors, and selects clean verify cmd", () => {
    const content = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-30T14:00:00Z",
        content:
          "<USER_REQUEST>\nFix Antigravity parser extraction bugs\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-30T19:53:03+05:30.\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-30T14:00:05Z",
        model: "gemini-4-neon-xhigh",
        input_tokens: 14000,
        cache_read_tokens: 48000,
        output_tokens: 500,
        content:
          "Inspecting files.\nDecision: Decode double-JSON-quoted tool args before normalizing paths.\nRuled-out: Recording API connection timeouts in GEMINI.md.",
        tool_calls: [
          {
            name: "read_file",
            args: {
              Path: JSON.stringify(
                "/Users/test/.gemini/antigravity/brain/8aee/.system_generated/logs/transcript.jsonl",
              ),
            },
          },
          {
            name: "read_file",
            args: {
              Path: JSON.stringify(
                "/Users/test/.gemini/antigravity/brain/2966/browser_sandbox/screenshots/step_30.png",
              ),
            },
          },
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify(path.join(REPO_ROOT, "packages/core/distiller.ts")),
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify(
                'export PATH="$HOME/.cargo/bin:$PATH" && npm run typecheck && npm test',
              ),
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify(
                'export PATH="$HOME/.cargo/bin:$PATH" && npm run tauri:dev',
              ),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-30T14:00:06Z",
        content: "Created At: 2026-12-30T19:30:06+05:30\nCompleted At: 2026-12-30T19:30:06+05:30\nShowing lines 1-5 of 5",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-30T14:00:06Z",
        content: "Created At: 2026-12-30T19:30:06+05:30\nShowing binary image",
      }),
      JSON.stringify({
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-30T14:00:07Z",
        content: "Created At: 2026-12-30T19:30:07+05:30\nMade 1 replacement",
      }),
      JSON.stringify({
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: "2026-12-30T14:00:10Z",
        content:
          "Created At: 2026-12-30T19:30:10+05:30\nCompleted At: 2026-12-30T19:30:11+05:30\nCommand exited with code 0.\n\nCommand output:\nAll tests passed",
      }),
      JSON.stringify({
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        exit_code: 0,
        created_at: "2026-12-30T14:00:12Z",
        content:
          "Created At: 2026-12-30T19:30:12+05:30\nCommand exited with code 0.\n\nCommand output:\nVITE ready",
      }),
      JSON.stringify({
        step_index: 7,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "ERROR",
        created_at: "2026-12-30T14:00:15Z",
        error:
          'API error (attempt 2): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": read: operation timed out',
      }),
    ].join("\n");

    const parsed = parseAntigravityTranscriptContent(content, "live-envelope.jsonl", {
      workspacePath: REPO_ROOT,
    });
    const packet = buildHandoffPacket(
      parsed,
      {
        sessionId: parsed.snapshot.id,
        keptChunks: ["goal", "files", "decisions", "pitfalls", "secrets"],
        density: "full",
        targetHarness: "antigravity",
        savePitfallsToRules: false,
      },
      { applyRulesWrite: false, verifyWorkspacePaths: true },
    );

    // 1. Goal & verbatim tail cleanly unwrapped
    expect(packet.goal).toBe("Fix Antigravity parser extraction bugs");
    expect(packet.renderedMd).not.toContain("<USER_REQUEST>");
    expect(packet.renderedMd).not.toContain("<ADDITIONAL_METADATA>");

    // 2. Done proof contains clean verification command, never Created At timestamps
    expect(packet.doneWithProof.every((d) => !d.includes("Created At:"))).toBe(true);
    expect(packet.doneWithProof.some((d) => d.includes("npm run typecheck && npm test"))).toBe(
      true,
    );

    // 3. No transient API timeout in pitfalls or GEMINI.md rules writer
    expect(packet.renderedMd).not.toContain("operation timed out");
    expect(packet.ruledOut).toContain("Recording API connection timeouts in GEMINI.md.");
    const tmpWs = makeTempDir("meld-infra-filter-");
    const rulesRes = writePitfallsToRules(tmpWs, "antigravity", [
      "Failed: API error (attempt 1): read: connection reset by peer",
      'Failed: calling "tools/call": rejected by transport: Post "https://mcp.canva.com/mcp": the MCP server has no sign-in on the server',
      "Keep active context math strictly on PLANNER_RESPONSE.",
    ]);
    expect(rulesRes.addedCount).toBe(1);
    const rulesMd = fs.readFileSync(rulesRes.filePath, "utf8");
    expect(rulesMd).not.toContain("connection reset");
    expect(rulesMd).not.toContain("mcp.canva.com");
    expect(rulesMd).toContain("Keep active context math strictly on PLANNER_RESPONSE.");

    // 4. Only real workspace files, unquoted, edited first, no .system_generated / browser_sandbox
    expect(packet.files).toEqual(["packages/core/distiller.ts", "GEMINI.md"]);
    expect(
      packet.files.every(
        (f) =>
          !f.includes('"') &&
          !f.includes(".system_generated") &&
          !f.includes("browser_sandbox"),
      ),
    ).toBe(true);

    // 5. Verify command unquoted and ignores tauri:dev
    expect(packet.verifyCmd).toBe(
      'export PATH="$HOME/.cargo/bin:$PATH" && npm run typecheck && npm test',
    );
    expect(packet.verifyCmd.startsWith('"')).toBe(false);
    expect(packet.verifyCmd).not.toContain("tauri:dev");
  });
});
