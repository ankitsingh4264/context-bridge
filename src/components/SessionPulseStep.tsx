import {
  AlertTriangle,
  Check,
  ChevronDown,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  MOOD_ANGRY_PCT,
  type ChunkId,
  type MemoryChunk,
  type SessionSnapshot,
} from "../../packages/shared/types";
import { calcUsagePct, formatShortTokens } from "../lib/bridge";

export interface SessionPulseStepProps {
  sessions: SessionSnapshot[];
  selectedSession: SessionSnapshot;
  effectiveTokens: number;
  usagePct: number;
  onSelectSession: (sessionId: string) => void;
  onRefreshSessions: () => void;
  onNext: () => void;
}

const SIGNAL_ORDER: ChunkId[] = ["goal", "files", "decisions", "pitfalls"];

function harnessShortLabel(harness: SessionSnapshot["harness"]): string {
  switch (harness) {
    case "antigravity":
      return "Antigravity";
    case "claude_code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "fixture":
      return "Demo";
  }
}

function isDemoSession(session: SessionSnapshot): boolean {
  return session.harness === "fixture" || session.id.startsWith("fixture:");
}

function sessionDisplayTitle(session: SessionSnapshot): string {
  if (isDemoSession(session)) {
    return session.title.replace(/^Demo:\s*/i, "");
  }
  return session.title;
}

function sessionDotColor(session: SessionSnapshot): string {
  if (isDemoSession(session)) return "#F5B74B";
  if (session.isLive) return "#34D399";
  return "rgba(242, 244, 248, 0.34)";
}

function signalCountLabel(chunkId: ChunkId, chunk?: MemoryChunk): string {
  const count = chunk?.items.length ?? 0;
  switch (chunkId) {
    case "goal":
      return count > 0 ? "Active" : "None";
    case "files":
      return count === 1 ? "1 file" : `${count} files`;
    case "decisions":
      return count === 1 ? "1 choice" : `${count} choices`;
    case "pitfalls":
      return count === 1 ? "1 trap" : `${count} traps`;
    default:
      return `${count}`;
  }
}

export function SessionPulseStep({
  sessions,
  selectedSession,
  effectiveTokens,
  usagePct,
  onSelectSession,
  onRefreshSessions,
  onNext,
}: SessionPulseStepProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  const isAngry = usagePct >= MOOD_ANGRY_PCT;
  const isWarm = !isAngry && usagePct >= 65;
  const remainingPct = Math.max(0, 100 - usagePct);
  const usable = Math.max(1, selectedSession.usableWindowSize || 160_000);

  const logsChunk = selectedSession.chunks.find((c) => c.id === "logs");
  const logTokens = logsChunk?.baseTokens ?? selectedSession.logNoiseTokens;
  const trimmablePct =
    effectiveTokens > 0
      ? Math.min(99, Math.round((logTokens / effectiveTokens) * 100))
      : 0;
  const heavyLogs = trimmablePct >= 50 && isAngry;

  const accentColor = isAngry ? "#F04D5E" : isWarm ? "#F5B74B" : "#34D399";

  const statusPhrase = isAngry
    ? "Time for a fresh chat"
    : isWarm
      ? "Getting full"
      : "Healthy headroom";

  const summaryCopy = (() => {
    if (selectedSession.loopSignal.risk !== "none" && selectedSession.loopSignal.reason) {
      return "Drop repeated failure logs and move verified memory into a fresh chat.";
    }
    if (isAngry) {
      return `This ${harnessShortLabel(selectedSession.harness)} chat is nearly full. Carry verified state into a fresh chat to reset context.`;
    }
    return `Your ${harnessShortLabel(selectedSession.harness)} chat still has room. You can package clean memory for a new chat anytime.`;
  })();

  const selectedLabel = isDemoSession(selectedSession)
    ? `Demo: ${sessionDisplayTitle(selectedSession)}`
    : `${harnessShortLabel(selectedSession.harness)}: ${sessionDisplayTitle(selectedSession)}`;

  return (
    <>
      <div className="meld-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col gap-3.5">
        {/* Custom obsidian session picker + refresh */}
        <div className="flex items-center gap-2.5">
          <div ref={pickerRef} className="relative flex-1 min-w-0">
            <button
              type="button"
              aria-label="Select active session"
              aria-haspopup="listbox"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
              className="w-full rounded-xl bg-white/[0.05] hover:bg-white/[0.08] border border-white/[0.1] px-3.5 py-2.5 text-[13px] text-[#F2F4F8] flex items-center justify-between gap-2.5 transition-colors cursor-pointer focus:outline-none focus:border-white/30"
            >
              <span className="flex items-center gap-2.5 min-w-0">
                <span
                  aria-hidden="true"
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: sessionDotColor(selectedSession) }}
                />
                <span className="truncate">{selectedLabel}</span>
              </span>
              <span className="flex items-center gap-2 shrink-0 text-[#8B93A7]">
                <span className="tabular-nums text-[12px]">
                  {formatShortTokens(selectedSession.activeTotalTokens)} (
                  {calcUsagePct(
                    selectedSession.activeTotalTokens,
                    selectedSession.usableWindowSize,
                  )}
                  %)
                </span>
                <ChevronDown
                  className={`w-4 h-4 transition-transform duration-200 ${
                    menuOpen ? "rotate-180 text-[#F2F4F8]" : ""
                  }`}
                />
              </span>
            </button>

            {menuOpen && (
              <div
                role="listbox"
                aria-label="Available sessions"
                className="meld-scroll absolute left-0 right-0 top-[calc(100%+6px)] z-30 max-h-[240px] overflow-y-auto rounded-xl bg-[#10131B] border border-white/[0.14] shadow-2xl p-1.5 space-y-0.5"
              >
                {sessions.map((session) => {
                  const active = session.id === selectedSession.id;
                  const demo = isDemoSession(session);
                  const sessionPct = calcUsagePct(
                    session.activeTotalTokens,
                    session.usableWindowSize,
                  );
                  return (
                    <button
                      key={session.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => {
                        onSelectSession(session.id);
                        setMenuOpen(false);
                      }}
                      className={`w-full rounded-lg px-3 py-2 text-left flex items-center justify-between gap-3 transition-colors cursor-pointer ${
                        active
                          ? "bg-white/[0.1] text-[#F2F4F8]"
                          : "text-[#D4D9E6] hover:bg-white/[0.06]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          aria-hidden="true"
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: sessionDotColor(session) }}
                        />
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-medium truncate">
                            {sessionDisplayTitle(session)}
                          </div>
                          <div className="text-[11px] text-[#8B93A7] truncate">
                            {demo
                              ? "Demo session"
                              : `${harnessShortLabel(session.harness)}${session.isLive ? " (live)" : ""}`}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className="tabular-nums text-[12px]"
                          style={{
                            color:
                              sessionPct >= MOOD_ANGRY_PCT
                                ? "#F04D5E"
                                : "#8B93A7",
                          }}
                        >
                          {formatShortTokens(session.activeTotalTokens)} ({sessionPct}%)
                        </span>
                        {active && <Check className="w-3.5 h-3.5 text-[#34D399]" />}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onRefreshSessions}
            title="Refresh sessions"
            aria-label="Refresh sessions"
            className="shrink-0 w-10 h-10 rounded-xl bg-white/[0.05] hover:bg-white/[0.11] border border-white/[0.1] flex items-center justify-center text-[#8B93A7] hover:text-white transition-colors cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>

        {/* Open percentage-first hero readout */}
        <div className="border-t border-white/[0.08] pt-3.5 space-y-3">
          <div className="space-y-2.5">
            <div className="flex items-baseline justify-between gap-4">
              <div className="flex items-baseline gap-2.5 min-w-0">
                <span className="display-num text-[42px] font-semibold leading-none text-[#F2F4F8]">
                  {usagePct}%
                </span>
                <span className="text-[14px] text-[#8B93A7] whitespace-nowrap">
                  {isAngry ? "exhausted" : "used"}
                </span>
              </div>
              <div className="text-right shrink-0">
                <span
                  className="tabular-nums text-[14px] font-semibold whitespace-nowrap"
                  style={{ color: accentColor }}
                >
                  {formatShortTokens(effectiveTokens)}
                </span>
                <span className="tabular-nums text-[12px] text-[#8B93A7] whitespace-nowrap">
                  {" "}
                  / {formatShortTokens(usable)}
                </span>
              </div>
            </div>

            <div className="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden">
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{
                  width: `${Math.max(4, usagePct)}%`,
                  backgroundColor: accentColor,
                }}
              />
            </div>

            <div className="flex items-center justify-between gap-3 text-[12px]">
              <span className="text-[#8B93A7] truncate">
                {selectedSession.gitBranch || "main"}
              </span>
              <span
                className="tabular-nums whitespace-nowrap shrink-0"
                style={{ color: isAngry ? "#F04D5E" : "#8B93A7" }}
              >
                {remainingPct}% left · {statusPhrase}
              </span>
            </div>
          </div>

          {selectedSession.justCompacted && (
            <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#34D399]/10 border border-[#34D399]/25 text-[12px] text-[#6EE7B7]">
              <span>Recently compacted, fresh active window</span>
            </div>
          )}

          {selectedSession.loopSignal.risk !== "none" && (
            <div
              className={`flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-[12px] leading-snug border ${
                selectedSession.loopSignal.risk === "critical"
                  ? "bg-[#F04D5E]/10 border-[#F04D5E]/30 text-[#FDA4AF]"
                  : "bg-[#F5B74B]/10 border-[#F5B74B]/30 text-[#FDE68A]"
              }`}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="min-w-0">
                <span className="font-semibold">
                  Loop detected ({selectedSession.loopSignal.count}x)
                </span>
                {selectedSession.loopSignal.reason ? (
                  <span className="text-white/80">
                    : {selectedSession.loopSignal.reason}
                  </span>
                ) : null}
              </div>
            </div>
          )}

          <p className="text-[13px] text-[#9AA2B5] leading-[1.5]">
            {summaryCopy}
          </p>
        </div>

        {/* Clean memory breakdown without raw token math */}
        <div className="border-t border-white/[0.08] pt-3.5 space-y-3">
          <div className="grid grid-cols-2 gap-x-8 gap-y-2">
            {SIGNAL_ORDER.map((chunkId) => {
              const chunk = selectedSession.chunks.find((c) => c.id === chunkId);
              return (
                <div
                  key={chunkId}
                  className="flex items-center justify-between gap-2 text-[13px]"
                >
                  <span className="text-[#8B93A7]">{chunk?.label ?? chunkId}</span>
                  <span className="tabular-nums font-medium text-[#F2F4F8]">
                    {signalCountLabel(chunkId, chunk)}
                  </span>
                </div>
              );
            })}
          </div>

          <div
            className={`rounded-xl px-3.5 py-2.5 border flex items-center justify-between gap-3 text-[13px] ${
              heavyLogs
                ? "bg-[#F04D5E]/[0.09] border-[#F04D5E]/30"
                : "bg-white/[0.03] border-white/[0.07]"
            }`}
          >
            <span className={heavyLogs ? "text-[#FCA5A5]" : "text-[#8B93A7]"}>
              Old history and logs
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <span
                className={`tabular-nums font-semibold ${
                  heavyLogs ? "text-[#F87171]" : "text-[#F2F4F8]"
                }`}
              >
                {trimmablePct}% trimmable
              </span>
              {trimmablePct >= 50 && (
                <span
                  className={`text-[11px] font-medium px-2 py-0.5 rounded-md ${
                    heavyLogs
                      ? "bg-[#F04D5E]/18 text-[#FCA5A5]"
                      : "bg-white/[0.07] text-[#D4D9E6]"
                  }`}
                >
                  Drop
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Pinned Footer */}
      <div className="shrink-0 border-t border-white/[0.08] pt-3.5 mt-3.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-[13px] text-[#8B93A7] min-w-0">
          <ShieldCheck className="w-4 h-4 text-[#F5B74B] shrink-0" />
          <span className="truncate">
            {selectedSession.secretsDetected > 0
              ? `${selectedSession.secretsDetected} ${
                  selectedSession.secretsDetected === 1 ? "secret" : "secrets"
                } auto-masked`
              : "0 secrets detected"}
          </span>
        </div>
        <button
          type="button"
          onClick={onNext}
          className="shrink-0 px-5 py-2.5 rounded-full text-[13px] font-semibold bg-[#F2F4F8] text-[#0B0D12] hover:bg-white transition-colors cursor-pointer"
        >
          Trim context
        </button>
      </div>
    </>
  );
}
