import {
  AlertTriangle,
  FileCode2,
  GitBranch,
  Lock,
  ShieldCheck,
  Target,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import type { ChunkId, MemoryChunk } from "../../packages/shared/types";
import { calcReductionPct } from "../lib/bridge";

const CHUNK_ICONS: Record<ChunkId, LucideIcon> = {
  goal: Target,
  files: FileCode2,
  decisions: GitBranch,
  pitfalls: AlertTriangle,
  secrets: ShieldCheck,
  logs: Terminal,
};

export interface ContextPickerStepProps {
  chunks: MemoryChunk[];
  keptChunks: ChunkId[];
  originalTokens: number;
  estimatedTokens: number;
  onToggleChunk: (id: ChunkId) => void;
  onBack: () => void;
  onNext: () => void;
}

export function ContextPickerStep({
  chunks,
  keptChunks,
  originalTokens,
  estimatedTokens,
  onToggleChunk,
  onBack,
  onNext,
}: ContextPickerStepProps) {
  const keptSet = new Set(keptChunks);
  const reductionPct = calcReductionPct(estimatedTokens, originalTokens);

  return (
    <>
      <div className="meld-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden border-t border-white/[0.08] pt-4 space-y-4">
        <div className="grid grid-cols-2 gap-2.5">
          {chunks.map((chunk) => {
            const isLocked = chunk.locked || chunk.id === "secrets";
            const isKept = !isLocked && keptSet.has(chunk.id);
            const sharePct =
              originalTokens > 0 && chunk.baseTokens > 0
                ? Math.min(99, Math.round((chunk.baseTokens / originalTokens) * 100))
                : 0;

            const cardClass = isLocked
              ? "bg-[#F5B74B]/[0.08] border-[#F5B74B]/30 cursor-not-allowed"
              : isKept
                ? "bg-white/[0.05] border-white/[0.16] hover:bg-white/[0.08] cursor-pointer"
                : "bg-white/[0.02] border-white/[0.07] opacity-60 hover:opacity-80 cursor-pointer";

            const statusText = isLocked
              ? "Masked"
              : isKept
                ? "Keep"
                : "Drop";

            const statusBadgeClass = isLocked
              ? "bg-[#F5B74B]/15 text-[#F5B74B]"
              : isKept
                ? "bg-[#34D399]/14 text-[#34D399]"
                : "bg-[#F04D5E]/14 text-[#FCA5A5]";

            const Icon = CHUNK_ICONS[chunk.id];
            const cleanNote =
              chunk.id === "logs"
                ? chunk.note.replace(/^\d+(?:\.\d+)?k?\s*(?:tok\s+)?/i, "")
                : chunk.note;

            return (
              <button
                key={chunk.id}
                type="button"
                disabled={isLocked}
                aria-pressed={!isLocked ? isKept : undefined}
                title={
                  isLocked
                    ? `${chunk.note} — locked masked for safety`
                    : `${chunk.label}: ${cleanNote}`
                }
                onClick={() => {
                  if (!isLocked) onToggleChunk(chunk.id);
                }}
                className={`avatar-card rounded-2xl p-3.5 text-left border flex flex-col gap-2.5 min-w-0 ${cardClass}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Icon
                      className={`w-4 h-4 shrink-0 ${
                        isLocked
                          ? "text-[#F5B74B]"
                          : isKept
                            ? "text-[#F2F4F8]"
                            : "text-[#8B93A7]"
                      }`}
                    />
                    <span className="text-[13px] font-medium text-[#F2F4F8] truncate">
                      {chunk.label}
                    </span>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-medium shrink-0 ${statusBadgeClass}`}
                  >
                    {isLocked && <Lock className="w-2.5 h-2.5" />}
                    {statusText}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-3 text-[12px]">
                  <span className="text-[#8B93A7] truncate">{cleanNote}</span>
                  {chunk.id === "logs" && sharePct > 0 && (
                    <span className="tabular-nums text-[#FCA5A5] font-medium shrink-0">
                      {sharePct}%
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        <p className="text-[12px] text-[#8B93A7] leading-relaxed">
          Tap any section to keep or drop for your new chat. Secrets always stay masked.
        </p>
      </div>

      <div className="shrink-0 border-t border-white/[0.08] pt-3.5 mt-3.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="px-3 py-2 rounded-xl text-[13px] text-[#8B93A7] hover:text-white transition-colors cursor-pointer"
        >
          Back
        </button>
        <div className="flex items-center gap-3.5">
          <span className="tabular-nums text-[13px] font-medium text-[#34D399]">
            −{reductionPct}% smaller
          </span>
          <button
            type="button"
            onClick={onNext}
            className="px-5 py-2.5 rounded-full text-[13px] font-semibold bg-[#F2F4F8] text-[#0B0D12] hover:bg-white transition-colors cursor-pointer"
          >
            Set density
          </button>
        </div>
      </div>
    </>
  );
}
