import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  ChunkId,
  DensityLevel,
  HandoffPacket,
  HandoffRequest,
  HandoffSummary,
  PluginInstallResult,
  SessionSnapshot,
} from "../../packages/shared/types";

export const DENSITY_LEVELS: ReadonlyArray<{
  id: DensityLevel;
  label: string;
  ratio: number;
  hint: string;
}> = [
  { id: "full", label: "Full", ratio: 1.0, hint: "Complete notes in plain sentences" },
  { id: "balanced", label: "Balanced", ratio: 0.62, hint: "Short bullets with file paths" },
  { id: "compact", label: "Compact", ratio: 0.36, hint: "Key symbols, paths, and constraints" },
  { id: "minimal", label: "Minimal", ratio: 0.22, hint: "Smallest lossless continuation packet" },
];

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function calcUsagePct(tokens: number, usableWindowSize: number): number {
  const usable = Math.max(1, usableWindowSize || 160_000);
  return Math.min(100, Math.round((tokens / usable) * 100));
}

export function calcReductionPct(trimmedTokens: number, originalTokens: number): number {
  if (originalTokens <= 0) return 0;
  return Math.max(0, Math.min(99, Math.round((1 - trimmedTokens / originalTokens) * 100)));
}

export function formatTokenCount(tokens: number): string {
  return new Intl.NumberFormat("en-US").format(Math.round(tokens));
}

export function formatShortTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${Math.round(tokens)}`;
}

export function estimatePacketTokens(
  session: SessionSnapshot,
  keptChunks: ChunkId[],
  density: DensityLevel,
): number {
  const tier = DENSITY_LEVELS.find((d) => d.id === density) ?? DENSITY_LEVELS[3];
  const keptSet = new Set(keptChunks);
  const total = session.chunks
    .filter((chunk) => keptSet.has(chunk.id) && !chunk.locked)
    .reduce(
      (sum, chunk) =>
        sum + (chunk.id === "logs" ? chunk.baseTokens : Math.round(chunk.baseTokens * tier.ratio)),
      0,
    );
  return Math.max(120, total);
}

const DEMO_NOW = Date.now();

export const DEMO_SESSIONS: SessionSnapshot[] = [
  {
    id: "fixture:ag-bloated",
    harness: "antigravity",
    nativeSessionId: "ag-demo-redis-72k",
    title: "Redis session store migration",
    workspacePath: "~/projects/context-bridge",
    gitBranch: "feat/redis-sessions",
    model: "gemini-2.5-pro",
    transcriptPath: "fixtures/bloated-antigravity.jsonl",
    activeInputTokens: 131_200,
    activeOutputTokens: 3_200,
    activeTotalTokens: 134_400,
    contextWindowSize: 200_000,
    usableWindowSize: 160_000,
    cumulativeInputTokens: 214_500,
    cumulativeCacheCreateTokens: 0,
    cumulativeCacheReadTokens: 168_900,
    cumulativeOutputTokens: 11_420,
    cumulativeTotalTokens: 394_820,
    cacheHitRatio: 0.78,
    estCostUsd: 0.42,
    logNoiseTokens: 120_400,
    logNoisePct: 89,
    secretsDetected: 2,
    secretTypes: ["OpenAI API key", "Google API key"],
    justCompacted: false,
    loopSignal: {
      risk: "critical",
      kind: "exact_repeat",
      reason: "vitest tests/auth.spec.ts failed 4 times with identical 401 mismatch",
      count: 4,
    },
    chunks: [
      {
        id: "goal",
        label: "Goal",
        note: "Redis session store",
        baseTokens: 1_280,
        kept: true,
        locked: false,
        items: [
          "Migrate session storage to Redis cluster without breaking /api/v2/refresh mobile cookie HMAC signatures.",
          "Finish rolling-window TTL verification and re-run auth integration suite.",
        ],
      },
      {
        id: "files",
        label: "Files",
        note: "5 verified in git",
        baseTokens: 1_620,
        kept: true,
        locked: false,
        items: [
          "src/auth/redisStore.ts",
          "src/middleware/session.ts",
          "src/routes/refresh.ts",
          "tests/auth.spec.ts",
          "GEMINI.md",
        ],
      },
      {
        id: "decisions",
        label: "Decisions",
        note: "4 locked choices",
        baseTokens: 1_340,
        kept: true,
        locked: false,
        items: [
          "Use ioredis multi() pipeline for atomic get + 7-day sliding TTL refresh.",
          "Preserve existing HMAC-SHA256 cookie header format for backwards compatibility with iOS v3.2.",
          "Keep Redis test instance isolated on port 6380 in CI and local runs.",
          "Export createTestSession helper instead of stubbing middleware internals.",
        ],
      },
      {
        id: "pitfalls",
        label: "Pitfalls",
        note: "3 dead-ends ruled out",
        baseTokens: 1_120,
        kept: true,
        locked: false,
        items: [
          "Do not mock AuthMiddleware in vitest: bypasses cookie parser and triggers false 401 AssertionError.",
          "Do not point test runner at default Redis port 6379; local dev DB keys collide.",
          "Do not replace tx.expire with SETEX before reading previous rotation nonce.",
        ],
      },
      {
        id: "secrets",
        label: "Secrets",
        note: "2 keys masked",
        baseTokens: 0,
        kept: false,
        locked: true,
        items: ["[REDACTED:OPENAI_KEY]", "[REDACTED:GOOGLE_API_KEY]"],
      },
      {
        id: "logs",
        label: "Logs",
        note: "Verbose terminal & retry output",
        baseTokens: 120_400,
        kept: false,
        locked: false,
        items: [
          "FAIL tests/auth.spec.ts — AssertionError: expected 200 got 401 (x4 retries, 1,840 stack lines)",
          "npm test stdout/stderr verbose output & ANSI progress bars",
        ],
      },
    ],
    isLive: false,
    lastActivityAt: DEMO_NOW - 12_000,
  },
  {
    id: "fixture:cc-bloated",
    harness: "claude_code",
    nativeSessionId: "cc-demo-mcp-68k",
    title: "MCP stdio server & FTS5 search",
    workspacePath: "~/projects/context-bridge",
    gitBranch: "feat/mcp-bridge",
    model: "claude-sonnet-4-5",
    transcriptPath: "fixtures/bloated-claude-code.jsonl",
    activeInputTokens: 65_120,
    activeOutputTokens: 3_800,
    activeTotalTokens: 68_920,
    contextWindowSize: 200_000,
    usableWindowSize: 160_000,
    cumulativeInputTokens: 184_200,
    cumulativeCacheCreateTokens: 32_400,
    cumulativeCacheReadTokens: 141_600,
    cumulativeOutputTokens: 14_900,
    cumulativeTotalTokens: 373_100,
    cacheHitRatio: 0.72,
    estCostUsd: 0.61,
    logNoiseTokens: 52_380,
    logNoisePct: 76,
    secretsDetected: 1,
    secretTypes: ["Anthropic API key"],
    justCompacted: false,
    loopSignal: {
      risk: "warn",
      kind: "alternating_cycle",
      reason: "Alternating edit -> test cycle repeated 3 times on store.ts",
      count: 3,
    },
    chunks: [
      {
        id: "goal",
        label: "Goal",
        note: "Lean 6-tool MCP server",
        baseTokens: 1_190,
        kept: true,
        locked: false,
        items: [
          "Ship 6-tool stdio MCP server backed by WAL SQLite + FTS5 progressive disclosure.",
          "Keep stdout strictly JSON-RPC clean and verify with spawned child-process integration test.",
        ],
      },
      {
        id: "files",
        label: "Files",
        note: "4 verified in git",
        baseTokens: 1_480,
        kept: true,
        locked: false,
        items: [
          "packages/mcp/server.ts",
          "packages/core/store.ts",
          "packages/core/secretScanner.ts",
          "tests/core.test.ts",
        ],
      },
      {
        id: "decisions",
        label: "Decisions",
        note: "3 locked choices",
        baseTokens: 1_180,
        kept: true,
        locked: false,
        items: [
          "Use node:sqlite DatabaseSync with WAL mode and 5s busy_timeout.",
          "Deduplicate Claude Code streaming entries with Last-Write-Wins on messageId:requestId.",
          "Expose progressive disclosure: meld_search -> meld_timeline -> meld_get_details.",
        ],
      },
      {
        id: "pitfalls",
        label: "Pitfalls",
        note: "2 dead-ends ruled out",
        baseTokens: 960,
        kept: true,
        locked: false,
        items: [
          "Never console.log to stdout in stdio MCP servers; breaks JSON-RPC framing.",
          "Never revive soft-deleted rows (deleted_at IS NOT NULL) during content_hash upserts.",
        ],
      },
      {
        id: "secrets",
        label: "Secrets",
        note: "1 key masked",
        baseTokens: 0,
        kept: false,
        locked: true,
        items: ["[REDACTED:ANTHROPIC_KEY]"],
      },
      {
        id: "logs",
        label: "Logs",
        note: "52.4k terminal noise",
        baseTokens: 52_380,
        kept: false,
        locked: false,
        items: [
          "Raw tsc + vitest retries and JSON-RPC trace dumps (1,410 lines)",
        ],
      },
    ],
    isLive: false,
    lastActivityAt: DEMO_NOW - 45_000,
  },
  {
    id: "fixture:ag-healthy",
    harness: "antigravity",
    nativeSessionId: "ag-demo-healthy-18k",
    title: "Overlay animation & UI polish",
    workspacePath: "~/projects/context-bridge",
    gitBranch: "main",
    model: "gemini-2.5-pro",
    transcriptPath: "fixtures/healthy-antigravity.jsonl",
    activeInputTokens: 17_120,
    activeOutputTokens: 1_280,
    activeTotalTokens: 18_400,
    contextWindowSize: 200_000,
    usableWindowSize: 160_000,
    cumulativeInputTokens: 42_100,
    cumulativeCacheCreateTokens: 0,
    cumulativeCacheReadTokens: 31_800,
    cumulativeOutputTokens: 3_420,
    cumulativeTotalTokens: 77_320,
    cacheHitRatio: 0.84,
    estCostUsd: 0.09,
    logNoiseTokens: 2_210,
    logNoisePct: 12,
    secretsDetected: 0,
    secretTypes: [],
    justCompacted: false,
    loopSignal: {
      risk: "none",
      count: 0,
    },
    chunks: [
      {
        id: "goal",
        label: "Goal",
        note: "Floating mascot overlay",
        baseTokens: 860,
        kept: true,
        locked: false,
        items: [
          "Verify smoked-glass panel layout and smooth mascot symbiote transition across moods.",
        ],
      },
      {
        id: "files",
        label: "Files",
        note: "3 verified in git",
        baseTokens: 980,
        kept: true,
        locked: false,
        items: [
          "src/App.tsx",
          "src/components/MeldMascot.tsx",
          "src/styles.css",
        ],
      },
      {
        id: "decisions",
        label: "Decisions",
        note: "2 locked choices",
        baseTokens: 740,
        kept: true,
        locked: false,
        items: [
          "Keep window root transparent in Tauri; color stays strictly on rim, antenna tip, and eyes.",
          "Anchor bottom-right across 248x148 collapsed and 432x672 expanded states.",
        ],
      },
      {
        id: "pitfalls",
        label: "Pitfalls",
        note: "1 dead-end ruled out",
        baseTokens: 540,
        kept: true,
        locked: false,
        items: [
          "Do not set inline --p style on animated mascot SVG; let .mm-angry drive the CSS transition.",
        ],
      },
      {
        id: "secrets",
        label: "Secrets",
        note: "0 keys found",
        baseTokens: 0,
        kept: false,
        locked: true,
        items: [],
      },
      {
        id: "logs",
        label: "Logs",
        note: "2.2k terminal noise",
        baseTokens: 2_210,
        kept: false,
        locked: false,
        items: ["vite build succeeded in 1.1s"],
      },
    ],
    isLive: false,
    lastActivityAt: DEMO_NOW - 120_000,
  },
];

// In-memory browser preview store
const memoryHandoffs: HandoffSummary[] = [];

function sliceByDensity<T>(items: T[], density: DensityLevel): T[] {
  if (density === "full") return items;
  if (density === "balanced") return items.slice(0, Math.max(2, Math.ceil(items.length * 0.75)));
  if (density === "compact") return items.slice(0, Math.max(1, Math.ceil(items.length * 0.5)));
  return items.slice(0, Math.max(1, Math.min(2, items.length)));
}

function buildBrowserHandoffPacket(
  request: HandoffRequest,
  sessions: SessionSnapshot[],
  persist: boolean,
): HandoffPacket {
  const session =
    sessions.find((s) => s.id === request.sessionId) ?? DEMO_SESSIONS[0];
  const kept = new Set(request.keptChunks);

  const getItems = (id: ChunkId): string[] => {
    if (!kept.has(id)) return [];
    const chunk = session.chunks.find((c) => c.id === id);
    return chunk ? sliceByDensity(chunk.items, request.density) : [];
  };

  const goalItems = getItems("goal");
  const fileItems = getItems("files");
  const decisionItems = getItems("decisions");
  const pitfallItems = getItems("pitfalls");
  const logItems = getItems("logs");

  const goal =
    goalItems[0] ?? session.title;
  const doneWithProof =
    fileItems.length > 0
      ? [`Updated ${fileItems.slice(0, 2).join(", ")} on branch ${session.gitBranch}`]
      : [`Reviewed workspace state on branch ${session.gitBranch}`];
  const nextSteps =
    goalItems.length > 1
      ? goalItems.slice(1)
      : ["Continue implementation from verified files and run verification command."];
  const openQuestions =
    request.density === "minimal"
      ? []
      : ["Confirm final regression pass once fresh thread applies remaining edits."];
  const verifyCmd =
    session.id === "fixture:ag-bloated"
      ? "npx vitest run tests/auth.spec.ts"
      : "npm run typecheck && npm test";
  const verbatimTail: Array<{ role: "user" | "assistant"; text: string }> =
    request.density === "minimal"
      ? [{ role: "user", text: goal }]
      : [
          { role: "user", text: goal },
          {
            role: "assistant",
            text:
              pitfallItems[0] ??
              "Context distilled with secrets masked; ready for clean continuation.",
          },
        ];

  const lines: string[] = [
    `# Meld Context Handoff (${request.density})`,
    `Source: ${session.harness} (${session.gitBranch}) -> Target: ${request.targetHarness}`,
    "",
    "## 1. Goal",
    goal,
    "",
    "## 2. Completed + Proof",
    ...doneWithProof.map((item) => `- ${item}`),
    "",
    "## 3. Next Steps",
    ...nextSteps.map((item) => `- ${item}`),
  ];

  if (decisionItems.length > 0) {
    lines.push("", "## 4. Decisions + Why", ...decisionItems.map((item) => `- ${item}`));
  }
  if (pitfallItems.length > 0) {
    lines.push("", "## 5. Ruled-Out / Dead Ends", ...pitfallItems.map((item) => `- ${item}`));
  }
  if (openQuestions.length > 0) {
    lines.push("", "## 6. Open Questions", ...openQuestions.map((item) => `- ${item}`));
  }
  if (fileItems.length > 0) {
    lines.push(
      "",
      "## 7. Exact Files + Verify Cmd",
      ...fileItems.map((f) => `- \`${f}\``),
      `- Verify: \`${verifyCmd}\``,
    );
  }
  if (logItems.length > 0) {
    lines.push("", "## Raw Logs (Included)", ...logItems.map((l) => `- ${l}`));
  }
  lines.push(
    "",
    "## 8. Verbatim Tail",
    ...verbatimTail.map((t) => `> **${t.role}**: ${t.text}`),
  );

  if (session.secretsDetected > 0) {
    lines.push(
      "",
      `_Hygiene: ${session.secretsDetected} detected secret(s) scrubbed before handoff._`,
    );
  }

  const renderedMd = lines.join("\n");
  const estTokens = estimatePacketTokens(session, request.keptChunks, request.density);
  const originalTokens = Math.max(session.activeTotalTokens, estTokens);
  const reductionPct = Number(
    Math.max(0, (1 - estTokens / Math.max(1, originalTokens)) * 100).toFixed(1),
  );

  const rulesFileName =
    request.targetHarness === "antigravity" ? "GEMINI.md" : "CLAUDE.md";
  const rulesSavedCount =
    request.savePitfallsToRules && pitfallItems.length > 0 ? pitfallItems.length : 0;

  const packet: HandoffPacket = {
    id: `handoff-${Date.now().toString(36)}`,
    sourceSessionId: session.id,
    sourceHarness: session.harness,
    targetHarness: request.targetHarness,
    workspacePath: session.workspacePath,
    gitBranch: session.gitBranch,
    density: request.density,
    goal,
    doneWithProof,
    nextSteps,
    decisions: decisionItems,
    ruledOut: pitfallItems,
    openQuestions,
    files: fileItems,
    verifyCmd,
    verbatimTail,
    renderedMd,
    estTokens,
    originalTokens,
    reductionPct,
    secretsMasked: session.secretsDetected,
    rulesSavedPath:
      rulesSavedCount > 0 ? `${session.workspacePath}/${rulesFileName}` : undefined,
    rulesSavedCount: rulesSavedCount > 0 ? rulesSavedCount : undefined,
    createdAt: Date.now(),
  };

  if (persist) {
    memoryHandoffs.unshift({
      id: packet.id,
      sourceHarness: packet.sourceHarness,
      workspacePath: packet.workspacePath,
      goal: packet.goal,
      estTokens: packet.estTokens,
      createdAt: packet.createdAt,
    });
  }

  return packet;
}

export async function getSessions(): Promise<SessionSnapshot[]> {
  if (isTauriRuntime()) {
    try {
      const list = await invoke<SessionSnapshot[]>("get_sessions");
      if (Array.isArray(list) && list.length > 0) {
        return list;
      }
    } catch {
      // Fall back to demo sessions if backend watcher is still warming up.
    }
  }
  return DEMO_SESSIONS;
}

export async function setPanelExpanded(expanded: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("set_panel_expanded", { expanded });
  } catch {
    // Ignore resize failure if window handle is busy.
  }
}

export async function buildHandoffPreview(
  request: HandoffRequest,
  fallbackSessions: SessionSnapshot[] = DEMO_SESSIONS,
): Promise<HandoffPacket> {
  if (isTauriRuntime()) {
    try {
      return await invoke<HandoffPacket>("build_handoff_preview", { request });
    } catch {
      // Graceful fallback if preview command rejects a synthetic session.
    }
  }
  return buildBrowserHandoffPacket(request, fallbackSessions, false);
}

export async function transferHandoff(
  request: HandoffRequest,
  fallbackSessions: SessionSnapshot[] = DEMO_SESSIONS,
): Promise<HandoffPacket> {
  if (isTauriRuntime()) {
    try {
      return await invoke<HandoffPacket>("transfer_handoff", { request });
    } catch {
      // Fall back to client-side packet if Tauri transfer failed.
    }
  }
  return buildBrowserHandoffPacket(request, fallbackSessions, true);
}

export async function listHandoffs(workspacePath?: string): Promise<HandoffSummary[]> {
  if (isTauriRuntime()) {
    try {
      return await invoke<HandoffSummary[]>("list_handoffs", {
        workspacePath: workspacePath ?? null,
      });
    } catch {
      return [];
    }
  }
  if (!workspacePath) return [...memoryHandoffs];
  return memoryHandoffs.filter((h) => h.workspacePath === workspacePath);
}

export async function installPlugin(
  installClaude = false,
): Promise<PluginInstallResult> {
  if (isTauriRuntime()) {
    return invoke<PluginInstallResult>("install_plugin", { installClaude });
  }
  return {
    antigravityPluginDir: "~/.gemini/config/plugins/meld",
    antigravityInstalled: true,
    claudeCodeDetected: false,
    claudeCodeCommand:
      "claude mcp add meld -- node --no-warnings /path/to/context-bridge/dist-mcp/mcp/server.js",
    dbPath: "~/Library/Application Support/Meld/meld.db",
  };
}

export async function subscribeSessionUpdates(
  onUpdate: (snapshot: SessionSnapshot) => void,
): Promise<() => void> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  try {
    const unlisten = await listen<SessionSnapshot>("meld://session-update", (event) => {
      if (event.payload) {
        onUpdate(event.payload);
      }
    });
    return unlisten;
  } catch {
    return () => {};
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}
