import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  MOOD_ANGRY_PCT,
  type ChunkId,
  type DensityLevel,
  type HandoffPacket,
  type HandoffRequest,
  type PluginInstallResult,
  type SessionSnapshot,
  type TargetHarness,
} from "../packages/shared/types";
import { ContextPickerStep } from "./components/ContextPickerStep";
import { DensityStep } from "./components/DensityStep";
import { DestinationStep } from "./components/DestinationStep";
import { MeldMascot } from "./components/MeldMascot";
import { SessionPulseStep } from "./components/SessionPulseStep";
import { TransferCompleteStep } from "./components/TransferCompleteStep";
import {
  DEMO_SESSIONS,
  buildHandoffPreview,
  calcReductionPct,
  calcUsagePct,
  copyTextToClipboard,
  estimatePacketTokens,
  getSessions,
  installPlugin,
  isTauriRuntime,
  setPanelExpanded,
  subscribeSessionUpdates,
  transferHandoff,
} from "./lib/bridge";

const STEP_SUBTITLES = [
  "Active session",
  "Pick what moves over",
  "Set packet density",
  "Choose destination",
  "Transfer complete",
] as const;

function defaultKeptChunks(session: SessionSnapshot): ChunkId[] {
  return session.chunks
    .filter((chunk) => chunk.kept && !chunk.locked && chunk.id !== "secrets")
    .map((chunk) => chunk.id);
}

export function App() {
  const inTauri = useMemo(() => isTauriRuntime(), []);

  // In Tauri the native floating window starts at 248x148 (collapsed).
  // In browser preview mode, open expanded over the dark IDE backdrop for inspection.
  const [expanded, setExpanded] = useState<boolean>(() => !inTauri);
  const [step, setStep] = useState<number>(0);

  const [sessions, setSessions] = useState<SessionSnapshot[]>(DEMO_SESSIONS);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(
    DEMO_SESSIONS[0].id,
  );
  const [keptChunks, setKeptChunks] = useState<ChunkId[]>(() =>
    defaultKeptChunks(DEMO_SESSIONS[0]),
  );
  const [density, setDensity] = useState<DensityLevel>("minimal");
  const [targetHarness, setTargetHarness] =
    useState<TargetHarness>("antigravity");
  const [savePitfallsToRules, setSavePitfallsToRules] = useState<boolean>(true);

  const [preview, setPreview] = useState<HandoffPacket | null>(null);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);

  const [transferring, setTransferring] = useState<boolean>(false);
  const [transferResult, setTransferResult] = useState<HandoffPacket | null>(
    null,
  );

  const [pluginResult, setPluginResult] = useState<PluginInstallResult | null>(
    null,
  );
  const [pluginInstalling, setPluginInstalling] = useState<boolean>(false);
  const [pluginError, setPluginError] = useState<string | null>(null);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) ?? sessions[0] ?? DEMO_SESSIONS[0],
    [sessions, selectedSessionId],
  );

  const refreshSessions = useCallback(async () => {
    const fetched = await getSessions();
    if (fetched.length === 0) return;
    setSessions(fetched);
    setSelectedSessionId((currentId) => {
      const stillExists = fetched.some((s) => s.id === currentId);
      if (stillExists) return currentId;
      const next = fetched[0];
      setKeptChunks(defaultKeptChunks(next));
      return next.id;
    });
  }, []);

  // Load sessions on mount & subscribe to Tauri live watcher events
  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    void (async () => {
      const fetched = await getSessions();
      if (!active || fetched.length === 0) return;
      setSessions(fetched);
      const preferred = fetched[0];
      setSelectedSessionId(preferred.id);
      setKeptChunks(defaultKeptChunks(preferred));

      unlisten = await subscribeSessionUpdates((updated) => {
        if (!active) return;
        setSessions((prev) => {
          const idx = prev.findIndex((s) => s.id === updated.id);
          if (idx === -1) {
            return [updated, ...prev];
          }
          const copy = [...prev];
          copy[idx] = updated;
          return copy;
        });
      });
    })();

    return () => {
      active = false;
      if (unlisten) unlisten();
    };
  }, []);

  const handleSetExpanded = useCallback((next: boolean) => {
    setExpanded(next);
    void setPanelExpanded(next);
  }, []);

  const handleToggleExpanded = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      void setPanelExpanded(next);
      return next;
    });
  }, []);

  // Escape collapses the floating panel back to the mascot
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && expanded) {
        handleSetExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded, handleSetExpanded]);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      const next = sessions.find((s) => s.id === sessionId);
      if (!next) return;
      setSelectedSessionId(next.id);
      setKeptChunks(defaultKeptChunks(next));
      setTransferResult(null);
      setPreview(null);
    },
    [sessions],
  );

  const handleToggleChunk = useCallback((id: ChunkId) => {
    if (id === "secrets") return;
    setKeptChunks((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  }, []);

  const currentRequest: HandoffRequest = useMemo(
    () => ({
      sessionId: selectedSession.id,
      keptChunks,
      density,
      targetHarness,
      savePitfallsToRules,
    }),
    [selectedSession.id, keptChunks, density, targetHarness, savePitfallsToRules],
  );

  // Refresh real scrubbed 8-section packet preview whenever relevant parameters change
  useEffect(() => {
    if (step < 1 || step > 3) return;
    let cancelled = false;
    setPreviewLoading(true);

    void buildHandoffPreview(currentRequest, sessions)
      .then((packet) => {
        if (!cancelled) {
          setPreview(packet);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setPreviewLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [step, currentRequest, sessions]);

  const estimatedTokens = useMemo(
    () => estimatePacketTokens(selectedSession, keptChunks, density),
    [selectedSession, keptChunks, density],
  );

  const displayPacketTokens = preview?.estTokens ?? estimatedTokens;
  const reductionPct =
    preview !== null
      ? Math.round(preview.reductionPct)
      : calcReductionPct(displayPacketTokens, selectedSession.activeTotalTokens);

  // Effective session usage drives the mascot mood (angry at >= 80%) + pill readout
  const effectiveTokens = useMemo(() => {
    if (transferResult !== null) return transferResult.estTokens;
    return selectedSession.activeTotalTokens;
  }, [transferResult, selectedSession.activeTotalTokens]);

  const usagePct = useMemo(
    () => calcUsagePct(effectiveTokens, selectedSession.usableWindowSize),
    [effectiveTokens, selectedSession.usableWindowSize],
  );

  const isAngry = usagePct >= MOOD_ANGRY_PCT;

  const handleTransfer = useCallback(async () => {
    setTransferring(true);
    try {
      const result = await transferHandoff(currentRequest, sessions);
      setTransferResult(result);
      setStep(4);
      void copyTextToClipboard(result.renderedMd);
    } finally {
      setTransferring(false);
    }
  }, [currentRequest, sessions]);

  const handleInstallPlugin = useCallback(async () => {
    setPluginInstalling(true);
    setPluginError(null);
    try {
      const res = await installPlugin(targetHarness === "claude_code");
      setPluginResult(res);
    } catch (err) {
      setPluginError(
        err instanceof Error ? err.message : "Could not install MCP plugin.",
      );
    } finally {
      setPluginInstalling(false);
    }
  }, [targetHarness]);

  const handleReset = useCallback(() => {
    setTransferResult(null);
    setStep(0);
  }, []);

  const overlayContent = (
    <div
      className={
        inTauri
          ? "fixed inset-0 bg-transparent flex flex-col items-end justify-end p-3 gap-3"
          : "absolute right-5 bottom-5 z-20 flex flex-col items-end gap-3"
      }
    >
      {/* Expanded Smoked-Glass Panel */}
      {expanded && (
        <section
          aria-label="Context Bridge overlay panel"
          className="meld-panel w-[448px] max-w-[calc(100vw-24px)] max-h-[580px] rounded-[24px] px-6 py-5 text-[#F2F4F8] flex flex-col gap-4 overflow-hidden"
        >
          {/* Header / drag handle */}
          <div
            data-tauri-drag-region={inTauri ? "" : undefined}
            className="flex items-center justify-between gap-3 cursor-grab active:cursor-grabbing shrink-0"
          >
            <div className="flex items-baseline gap-2.5 min-w-0 pointer-events-none">
              <span className="text-[15px] font-semibold tracking-[-0.015em] text-[#F2F4F8]">
                Context Bridge
              </span>
              <span className="text-[13px] text-[#8B93A7] truncate">
                {STEP_SUBTITLES[step]}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <div className="flex items-center gap-1.5 mr-1" aria-label="Steps">
                {[0, 1, 2, 3].map((idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      if (idx === 0) setTransferResult(null);
                      setStep(idx);
                    }}
                    aria-label={`Go to step ${idx + 1}`}
                    className={`h-1.5 rounded-full transition-all cursor-pointer ${
                      step === idx ? "w-5 bg-[#F2F4F8]" : "w-1.5 bg-white/18 hover:bg-white/38"
                    }`}
                  />
                ))}
              </div>
              <button
                type="button"
                onClick={() => handleSetExpanded(false)}
                aria-label="Collapse to floating mascot"
                className="w-8 h-8 rounded-full bg-white/[0.06] hover:bg-white/[0.13] flex items-center justify-center text-[#8B93A7] hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Step Content (body scrolls internally; footer stays pinned) */}
          <div className="flex-1 min-h-0 flex flex-col">
            {step === 0 && (
              <SessionPulseStep
                sessions={sessions}
                selectedSession={selectedSession}
                effectiveTokens={effectiveTokens}
                usagePct={usagePct}
                onSelectSession={handleSelectSession}
                onRefreshSessions={() => void refreshSessions()}
                onNext={() => setStep(1)}
              />
            )}

            {step === 1 && (
              <ContextPickerStep
                chunks={selectedSession.chunks}
                keptChunks={keptChunks}
                originalTokens={selectedSession.activeTotalTokens}
                estimatedTokens={displayPacketTokens}
                onToggleChunk={handleToggleChunk}
                onBack={() => setStep(0)}
                onNext={() => setStep(2)}
              />
            )}

            {step === 2 && (
              <DensityStep
                chunks={selectedSession.chunks}
                keptChunks={keptChunks}
                density={density}
                estimatedTokens={estimatedTokens}
                originalTokens={selectedSession.activeTotalTokens}
                usableWindowSize={selectedSession.usableWindowSize}
                preview={preview}
                previewLoading={previewLoading}
                onChangeDensity={setDensity}
                onBack={() => setStep(1)}
                onNext={() => setStep(3)}
              />
            )}

            {step === 3 && (
              <DestinationStep
                targetHarness={targetHarness}
                savePitfallsToRules={savePitfallsToRules}
                reductionPct={reductionPct}
                transferring={transferring}
                pluginResult={pluginResult}
                pluginInstalling={pluginInstalling}
                pluginError={pluginError}
                onSelectTarget={setTargetHarness}
                onToggleSaveRules={setSavePitfallsToRules}
                onInstallPlugin={() => void handleInstallPlugin()}
                onBack={() => setStep(2)}
                onTransfer={() => void handleTransfer()}
              />
            )}

            {step === 4 && transferResult && (
              <TransferCompleteStep
                packet={transferResult}
                onReset={handleReset}
                onCollapse={() => handleSetExpanded(false)}
              />
            )}
          </div>
        </section>
      )}

      {/* Floating Pill (drag handle) + Mascot Toggle */}
      <div className="flex items-end gap-3 shrink-0">
        <div
          data-tauri-drag-region={inTauri ? "" : undefined}
          title={inTauri ? "Drag to move Context Bridge overlay" : "Session context status"}
          className="mb-4 px-3 py-1.5 rounded-full bg-[#0B0D12]/90 backdrop-blur-xl border border-white/[0.12] text-[12px] text-[#F2F4F8]/90 flex items-center gap-2 shadow-lg whitespace-nowrap cursor-grab active:cursor-grabbing"
        >
          <span
            className="w-2 h-2 rounded-full shrink-0 transition-colors duration-500 pointer-events-none"
            style={{ backgroundColor: isAngry ? "#F04D5E" : "#34D399" }}
          />
          <span className="tabular-nums font-medium tracking-[-0.01em] pointer-events-none">
            {usagePct}% {isAngry ? "exhausted" : "used"}
          </span>
        </div>

        <button
          type="button"
          onClick={handleToggleExpanded}
          aria-expanded={expanded}
          aria-label={
            expanded
              ? "Collapse Context Bridge floating overlay"
              : "Expand Context Bridge floating overlay"
          }
          className="meld-fab w-[100px] h-[100px] rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
        >
          <MeldMascot angry={isAngry} size={100} />
        </button>
      </div>
    </div>
  );

  // Inside Tauri desktop runtime: strictly 100% transparent root with zero color bleed.
  if (inTauri) {
    return overlayContent;
  }

  // Browser preview mode: quiet dark Antigravity workspace backdrop (zero color bleed).
  return (
    <div className="w-screen h-screen overflow-auto bg-[#0A0B0E] p-4 sm:p-6 flex flex-col items-center justify-center">
      <div className="w-full max-w-5xl space-y-3">
        <div
          className="relative rounded-3xl overflow-hidden border border-white/12 shadow-2xl"
          style={{
            minHeight: "744px",
            background:
              "linear-gradient(155deg, #11131A 0%, #151924 55%, #0D0F15 100%)",
          }}
        >
          {/* Quiet Antigravity Window Chrome */}
          <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 bg-black/35 border-b border-white/[0.07] text-xs text-white/50">
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full bg-[#FF5F56]/80" />
              <span className="w-3 h-3 rounded-full bg-[#FFBD2E]/80" />
              <span className="w-3 h-3 rounded-full bg-[#27C93F]/80" />
              <span className="ml-3 font-medium text-white/75">Antigravity</span>
              <span className="text-white/30">/</span>
              <span className="text-white/55">context-bridge</span>
            </div>

            <div className="relative z-10 flex items-center gap-3 text-xs">
              <span
                className="transition-colors duration-500 tabular-nums font-medium"
                style={{ color: isAngry ? "#F04D5E" : "#34D399" }}
              >
                {usagePct}%{" "}
                {transferResult
                  ? "used in fresh session"
                  : isAngry
                    ? "exhausted"
                    : "used"}
              </span>
            </div>
          </div>

          {/* Background Mock IDE Workspace */}
          <div className="grid grid-cols-1 md:grid-cols-12 min-h-[696px] pointer-events-none select-none">
            <aside className="hidden md:block md:col-span-2 p-4 border-r border-white/[0.06] text-xs space-y-2 text-white/40">
              <div className="text-white/60 font-medium mb-3">Files</div>
              <div className="pl-1 text-white/75">src/auth/redisStore.ts</div>
              <div className="pl-1">src/middleware/session.ts</div>
              <div className="pl-1">src/routes/refresh.ts</div>
              <div className="pl-1">tests/auth.spec.ts</div>
              <div className="pl-1">GEMINI.md</div>
            </aside>

            <main className="md:col-span-6 p-5 border-r border-white/[0.06] mono text-xs leading-6 text-white/40 space-y-1">
              <div>
                <span className="text-[#8E5CFF]/70">import</span> {"{ Redis }"}{" "}
                <span className="text-[#8E5CFF]/70">from</span>{" "}
                <span className="text-[#4DD67A]/70">&apos;ioredis&apos;</span>;
              </div>
              <div>
                <span className="text-[#8E5CFF]/70">import</span>{" "}
                {"{ signCookie }"}{" "}
                <span className="text-[#8E5CFF]/70">from</span>{" "}
                <span className="text-[#4DD67A]/70">&apos;./cookies&apos;</span>;
              </div>
              <div className="pt-2">
                <span className="text-[#3E8BFF]/70">export async function</span>{" "}
                <span className="text-white/70">rotateRefreshToken</span>(sid:
                string) {"{"}
              </div>
              <div className="pl-4">const tx = redis.multi();</div>
              <div className="pl-4">tx.get(`sess:${"${sid}"}`);</div>
              <div className="pl-4">
                tx.expire(`sess:${"${sid}"}`, 60 * 60 * 24 * 7);
              </div>
              <div className="pl-4">
                <span className="text-[#8E5CFF]/70">const</span> [record] ={" "}
                <span className="text-[#8E5CFF]/70">await</span> tx.exec();
              </div>
              <div className="pl-4">
                <span className="text-[#8E5CFF]/70">return</span>{" "}
                signCookie(record);
              </div>
              <div>{"}"}</div>
              <div className="pt-5 text-white/30">
                // Terminal output (last 4 retries: 58,420 tokens)
              </div>
              <div className="text-[#F2444E]/50">
                FAIL tests/auth.spec.ts — AssertionError: expected 200 got 401
              </div>
              <div className="text-white/25">
                {"  "}at verifyHmac (src/middleware/session.ts:44:11)
              </div>
              <div className="text-white/25">
                {"  "}at processTicksAndRejections (node:internal/process/task_queues)
              </div>
            </main>

            <section className="hidden md:flex md:col-span-4 p-5 flex-col justify-between bg-white/[0.015] text-xs text-white/40">
              <div className="space-y-3">
                <div className="text-white/60 font-medium">Conversation</div>
                <div className="rounded-2xl p-3 bg-white/[0.04] text-white/50">
                  Migrate session storage to Redis without breaking mobile cookie
                  refresh.
                </div>
                <div className="rounded-2xl p-3 bg-white/[0.025] space-y-1.5">
                  <div className="text-white/55">
                    Ran vitest 4 times. Context window is now 72,410 tokens.
                  </div>
                  <div className="h-2 w-3/4 rounded bg-white/10" />
                  <div className="h-2 w-1/2 rounded bg-white/10" />
                </div>
              </div>
              <div className="rounded-2xl p-3 border border-white/10 text-white/30">
                Ask Antigravity anything...
              </div>
            </section>
          </div>

          {/* Floating Context Bridge Overlay */}
          {overlayContent}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#8C93A3] px-1">
          <span>
            Browser preview mode: switch sessions inside the overlay or click the
            mascot to expand and trim context.
          </span>
          <span className="mono">Esc collapses panel</span>
        </div>
      </div>
    </div>
  );
}
export default App;
