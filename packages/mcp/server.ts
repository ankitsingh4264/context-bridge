import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  MeldStore,
  countTokens,
  discoverAntigravitySessions,
  discoverClaudeCodeSessions,
  scrubSecrets,
  truncateToTokens,
  type HarnessKind,
} from "../core/index.js";

function parseCliDbPath(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--db" && typeof argv[i + 1] === "string") {
      return argv[i + 1];
    }
    if (argv[i].startsWith("--db=")) {
      return argv[i].slice("--db=".length);
    }
  }
  return undefined;
}

function getRuntimeHarness(): HarnessKind {
  const raw = (process.env.MELD_HARNESS ?? "").trim().toLowerCase();
  if (raw === "claude_code" || raw === "codex" || raw === "antigravity") {
    return raw;
  }
  return "antigravity";
}

function stripVerbatimTailSection(md: string): string {
  const markerIdx = md.search(/\n##\s*8\.\s*Verbatim Tail\b/i);
  if (markerIdx < 0) return md;
  return md.slice(0, markerIdx).trimEnd();
}

/**
 * Creates the lean 6-tool Meld MCP server (<800 total tool schema tokens).
 */
export function createMeldMcpServer(store: MeldStore): McpServer {
  const server = new McpServer({
    name: "meld",
    version: "0.1.0",
  });

  // 1. meld_get_handoff
  server.registerTool(
    "meld_get_handoff",
    {
      description: "Load latest distilled handoff packet for a workspace.",
      inputSchema: {
        workspace: z.string().optional(),
        handoff_id: z.string().optional(),
        include_verbatim_tail: z.boolean().optional(),
        max_tokens: z.number().int().min(100).max(8000).optional(),
      },
    },
    async (args) => {
      const workspacePath = args.workspace ?? process.cwd();
      const maxTokens = args.max_tokens ?? 2500;
      const includeTail = args.include_verbatim_tail !== false;

      const packet = store.getHandoff({
        workspacePath,
        handoffId: args.handoff_id,
      });

      if (!packet) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "none",
                workspace: workspacePath,
                message: "No handoff packet found.",
              }),
            },
          ],
        };
      }

      store.markHandoffConsumed(packet.id, getRuntimeHarness());

      let md = includeTail
        ? packet.renderedMd
        : stripVerbatimTailSection(packet.renderedMd);
      md = scrubSecrets(md).sanitized;
      md = truncateToTokens(md, maxTokens);

      const payload = {
        id: packet.id,
        source_harness: packet.sourceHarness,
        source_session_id: packet.sourceSessionId,
        workspace: packet.workspacePath,
        git_branch: packet.gitBranch,
        est_tokens: countTokens(md),
        created_at: packet.createdAt,
        verify_cmd: packet.verifyCmd,
        files: packet.files,
        markdown: md,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      };
    },
  );

  // 2. meld_save_checkpoint
  server.registerTool(
    "meld_save_checkpoint",
    {
      description: "Save a scrubbed decision, dead_end, bugfix, handoff, or note.",
      inputSchema: {
        workspace: z.string(),
        kind: z.enum(["decision", "dead_end", "bugfix", "handoff", "note"]),
        title: z.string().min(1),
        body: z.string().min(1),
        files: z.array(z.string()).optional(),
        verify_cmd: z.string().optional(),
        supersedes_id: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const harness = getRuntimeHarness();
      const obsKind = args.kind === "handoff" ? "note" : args.kind;

      const obsResult = store.saveObservation({
        workspacePath: args.workspace,
        harness,
        kind: obsKind,
        title: args.title,
        narrative: args.body,
        files: args.files ?? [],
        verifyCmd: args.verify_cmd,
        supersedesId: args.supersedes_id,
      });

      let handoffId: string | undefined;
      if (args.kind === "handoff") {
        handoffId = `HO_${Date.now().toString(36).toUpperCase()}_${crypto
          .randomBytes(4)
          .toString("hex")
          .toUpperCase()}`;
        const cleanTitle = scrubSecrets(args.title).sanitized;
        const cleanBody = scrubSecrets(args.body).sanitized;
        const files = (args.files ?? []).map((f) => scrubSecrets(f).sanitized);
        const verifyCmd = args.verify_cmd
          ? scrubSecrets(args.verify_cmd).sanitized
          : "npm test";
        const md = [
          `# Meld Handoff Checkpoint`,
          `## 1. Goal\n${cleanTitle}`,
          `## 2. Notes & State\n${cleanBody}`,
          `## 7. Exact Files + Verify Command\n${files.map((f) => `- \`${f}\``).join("\n") || "- (none)"}\n- Verify: \`${verifyCmd}\``,
        ].join("\n\n");

        store.saveHandoff({
          id: handoffId,
          sourceSessionId: "",
          sourceHarness: harness,
          targetHarness: harness === "claude_code" ? "claude_code" : "antigravity",
          workspacePath: args.workspace,
          gitBranch: "main",
          density: "balanced",
          goal: cleanTitle,
          doneWithProof: [],
          nextSteps: [cleanBody],
          decisions: [],
          ruledOut: [],
          openQuestions: [],
          files,
          verifyCmd,
          verbatimTail: [],
          renderedMd: md,
          estTokens: countTokens(md),
          originalTokens: countTokens(md),
          reductionPct: 0,
          secretsMasked: obsResult.secretsMasked,
          createdAt: Date.now(),
        });
      }

      const response: Record<string, unknown> = {
        id: obsResult.id,
        content_hash: obsResult.contentHash,
        status: obsResult.status,
      };
      if (obsResult.supersededId !== undefined) {
        response.superseded_id = obsResult.supersededId;
      }
      if (handoffId !== undefined) {
        response.handoff_id = handoffId;
      }

      return {
        content: [{ type: "text", text: JSON.stringify(response) }],
      };
    },
  );

  // 3. meld_search (Layer 1 compact index)
  server.registerTool(
    "meld_search",
    {
      description: "FTS5 search returning compact memory index rows.",
      inputSchema: {
        query: z.string(),
        workspace: z.string().optional(),
        kinds: z.array(z.string()).optional(),
        file_path: z.string().optional(),
        limit: z.number().int().min(1).max(25).optional(),
      },
    },
    async (args) => {
      const hits = store.searchObservations({
        query: args.query,
        workspacePath: args.workspace,
        kinds: args.kinds,
        filePath: args.file_path,
        limit: args.limit ?? 10,
      });

      const compact = hits.map((h) => ({
        id: h.id,
        kind: h.kind,
        title: h.title,
        files_touched: h.filesTouched,
        harness: h.harness,
        created_at: h.createdAt,
        snippet_1line: h.snippet1Line,
        est_tokens: h.estTokens,
      }));

      return {
        content: [{ type: "text", text: JSON.stringify(compact) }],
      };
    },
  );

  // 4. meld_timeline (Layer 2 chronological neighbors)
  server.registerTool(
    "meld_timeline",
    {
      description: "Fetch chronological neighbors around an observation or session.",
      inputSchema: {
        anchor_id: z.number().int().positive().optional(),
        session_id: z.string().optional(),
        before: z.number().int().min(0).max(25).optional(),
        after: z.number().int().min(0).max(25).optional(),
      },
    },
    async (args) => {
      const entries = store.getTimeline({
        anchorId: args.anchor_id,
        sessionId: args.session_id,
        before: args.before ?? 5,
        after: args.after ?? 5,
      });

      const compact = entries.map((e) => ({
        id: e.id,
        seq: e.seq,
        kind: e.kind,
        title: e.title,
        created_at: e.createdAt,
      }));

      return {
        content: [{ type: "text", text: JSON.stringify(compact) }],
      };
    },
  );

  // 5. meld_get_details (Layer 3 full scrubbed bodies)
  server.registerTool(
    "meld_get_details",
    {
      description: "Batch-fetch full scrubbed memory bodies by ID.",
      inputSchema: {
        ids: z.array(z.number().int().positive()).min(1).max(10),
        max_tokens: z.number().int().min(100).max(8000).optional(),
      },
    },
    async (args) => {
      const records = store.getObservationDetails(
        args.ids,
        args.max_tokens ?? 3000,
      );

      const compact = records.map((r) => ({
        id: r.id,
        kind: r.kind,
        title: r.title,
        narrative: r.narrative,
        facts: r.facts,
        files: r.files,
        verify_cmd: r.verifyCmd,
        raw_ref: r.rawRef,
        created_at: r.createdAt,
      }));

      return {
        content: [{ type: "text", text: JSON.stringify(compact) }],
      };
    },
  );

  // 6. meld_context_status
  server.registerTool(
    "meld_context_status",
    {
      description: "Check live context fill, auto-compact headroom, and loop risk.",
      inputSchema: {
        workspace: z.string().optional(),
        session_id: z.string().optional(),
      },
    },
    async (args) => {
      const row = store.getLatestSessionRow({
        workspacePath: args.workspace,
        sessionId: args.session_id,
      });

      if (row) {
        const activeInput = Number(row.active_input_tokens ?? 0);
        const activeOutput = Number(row.active_output_tokens ?? 0);
        const activeTokens = activeInput + activeOutput;
        const windowSize = Math.max(1, Number(row.context_window_size ?? 200_000));
        const usableLimit = Math.max(1, Number(row.usable_window_size ?? 160_000));
        const cumulativeTokens =
          Number(row.cum_input_tokens ?? 0) +
          Number(row.cum_cache_create_5m ?? 0) +
          Number(row.cum_cache_create_1h ?? 0) +
          Number(row.cum_cache_read ?? 0) +
          Number(row.cum_output_tokens ?? 0);

        const payload: Record<string, unknown> = {
          session_id: String(row.id),
          harness: String(row.harness),
          model: String(row.model ?? "unknown"),
          active_tokens: activeTokens,
          window_size: windowSize,
          usable_limit: usableLimit,
          fill_pct: Number(((activeInput / windowSize) * 100).toFixed(1)),
          usable_pct: Number(((activeInput / usableLimit) * 100).toFixed(1)),
          cumulative_tokens: cumulativeTokens,
          est_cost_usd: Number(row.est_cost_usd ?? 0),
          loop_risk: String(row.loop_risk ?? "none"),
        };
        if (row.loop_reason) {
          payload.loop_signal = String(row.loop_reason);
        }

        return {
          content: [{ type: "text", text: JSON.stringify(payload) }],
        };
      }

      // Live discovery fallback when no session row exists in store yet
      if (process.env.MELD_DISABLE_LIVE_DISCOVERY !== "1") {
        const live = [
          ...discoverAntigravitySessions({ limit: 3 }),
          ...discoverClaudeCodeSessions({ limit: 3 }),
        ];
        const matched = args.workspace
          ? live.find((s) => s.snapshot.workspacePath === args.workspace) ?? live[0]
          : live[0];

        if (matched) {
          const snap = matched.snapshot;
          const payload: Record<string, unknown> = {
            session_id: snap.id,
            harness: snap.harness,
            model: snap.model,
            active_tokens: snap.activeTotalTokens,
            window_size: snap.contextWindowSize,
            usable_limit: snap.usableWindowSize,
            fill_pct: Number(
              ((snap.activeInputTokens / Math.max(1, snap.contextWindowSize)) * 100).toFixed(1),
            ),
            usable_pct: Number(
              ((snap.activeInputTokens / Math.max(1, snap.usableWindowSize)) * 100).toFixed(1),
            ),
            cumulative_tokens: snap.cumulativeTotalTokens,
            est_cost_usd: snap.estCostUsd,
            loop_risk: snap.loopSignal.risk,
          };
          if (snap.loopSignal.reason) {
            payload.loop_signal = snap.loopSignal.reason;
          }
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
          };
        }
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              harness: getRuntimeHarness(),
              model: "unknown",
              active_tokens: 0,
              window_size: 200000,
              usable_limit: 160000,
              fill_pct: 0,
              usable_pct: 0,
              cumulative_tokens: 0,
              est_cost_usd: 0,
              loop_risk: "none",
            }),
          },
        ],
      };
    },
  );

  return server;
}

async function runStdioServer(): Promise<void> {
  const cliDb = parseCliDbPath(process.argv.slice(2));
  const store = new MeldStore(cliDb);
  const server = createMeldMcpServer(store);
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      await server.close();
    } catch {
      // Ignore shutdown errors
    }
    try {
      store.close();
    } catch {
      // Ignore close errors
    }
  };

  process.on("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  await server.connect(transport);
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runStdioServer().catch((err) => {
    process.stderr.write(
      `[meld-mcp] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
