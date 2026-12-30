import { useState } from "react";
import type {
  ChunkId,
  DensityLevel,
  HandoffPacket,
  MemoryChunk,
} from "../../packages/shared/types";
import { DENSITY_LEVELS, formatShortTokens } from "../lib/bridge";

export interface DensityStepProps {
  chunks: MemoryChunk[];
  keptChunks: ChunkId[];
  density: DensityLevel;
  estimatedTokens: number;
  originalTokens: number;
  usableWindowSize: number;
  preview: HandoffPacket | null;
  previewLoading: boolean;
  onChangeDensity: (density: DensityLevel) => void;
  onBack: () => void;
  onNext: () => void;
}

export function DensityStep({
  chunks,
  keptChunks,
  density,
  estimatedTokens,
  originalTokens,
  usableWindowSize,
  preview,
  previewLoading,
  onChangeDensity,
  onBack,
  onNext,
}: DensityStepProps) {
  const [peekOpen, setPeekOpen] = useState(false);

  const densityIdx = Math.max(
    0,
    DENSITY_LEVELS.findIndex((d) => d.id === density),
  );
  const currentTier = DENSITY_LEVELS[densityIdx] ?? DENSITY_LEVELS[3];
  const displayTokens = preview?.estTokens ?? estimatedTokens;
  const pctSaved =
    preview !== null
      ? Math.round(preview.reductionPct)
      : Math.max(
          0,
          Math.round((1 - displayTokens / Math.max(1, originalTokens)) * 100),
        );

  const keptSet = new Set(keptChunks);
  const activeChunks = chunks.filter((c) => !c.locked && keptSet.has(c.id));
  const retainedPct = Math.min(
    100,
    Math.max(2, (displayTokens / Math.max(1, originalTokens)) * 100),
  );

  return (
    <>
      <div className="meld-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden border-t border-white/[0.08] pt-4 space-y-4">
        {/* Percentage-first reduction readout + compact token size */}
        <div className="space-y-3">
          <div className="flex items-baseline justify-between gap-4">
            <div className="flex items-baseline gap-2.5 min-w-0">
              <span className="display-num text-[38px] font-semibold leading-none text-[#34D399]">
                −{pctSaved}%
              </span>
              <span className="text-[13px] text-[#8B93A7]">trimmed</span>
            </div>
            <div className="text-right shrink-0">
              <span className="tabular-nums text-[14px] font-semibold text-[#F2F4F8]">
                ~{formatShortTokens(displayTokens)}
              </span>
              <span className="tabular-nums text-[12px] text-[#8B93A7]">
                {" "}
                / {formatShortTokens(Math.max(1, usableWindowSize || 160_000))}
              </span>
            </div>
          </div>

          <div className="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden">
            <div
              className="h-full rounded-full bg-[#34D399] transition-all duration-300"
              style={{ width: `${retainedPct}%` }}
            />
          </div>

          <div className="flex items-center justify-between gap-3 text-[12px] text-[#8B93A7]">
            <span>New chat footprint</span>
            <span className="tabular-nums">
              {Math.max(1, Math.round(retainedPct))}% of current size
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {activeChunks.length > 0 ? (
              activeChunks.map((chunk) => (
                <span
                  key={chunk.id}
                  className="px-2.5 py-1 rounded-lg bg-white/[0.05] border border-white/[0.08] text-[12px] text-[#E8ECF4]"
                >
                  {chunk.label}
                </span>
              ))
            ) : (
              <span className="text-[12px] text-[#8B93A7]">Goal summary only</span>
            )}
          </div>
        </div>

        {/* 4-tier density slider */}
        <div className="border-t border-white/[0.08] pt-4 space-y-3">
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[13px] font-medium text-[#F2F4F8]">
              {currentTier.label}
            </span>
            <span className="text-[12px] text-[#8B93A7] text-right">
              {currentTier.hint}
            </span>
          </div>
          <input
            type="range"
            min={0}
            max={DENSITY_LEVELS.length - 1}
            step={1}
            value={densityIdx}
            onChange={(e) => {
              const next = DENSITY_LEVELS[Number(e.target.value)];
              if (next) onChangeDensity(next.id);
            }}
            className="range-clean w-full"
            aria-label="Compression density"
          />
          <div className="flex justify-between text-[12px]">
            {DENSITY_LEVELS.map((tier, idx) => (
              <button
                key={tier.id}
                type="button"
                onClick={() => onChangeDensity(tier.id)}
                className={`py-0.5 cursor-pointer transition-colors ${
                  idx === densityIdx
                    ? "text-[#F2F4F8] font-medium"
                    : "text-[#8B93A7] hover:text-white/85"
                }`}
              >
                {tier.label}
              </button>
            ))}
          </div>
        </div>

        {/* Collapsible raw 8-section Markdown packet preview */}
        <div>
          <button
            type="button"
            onClick={() => setPeekOpen((open) => !open)}
            className="text-[12px] text-[#8B93A7] hover:text-white underline underline-offset-4 cursor-pointer transition-colors"
          >
            {peekOpen ? "Hide raw packet" : "Peek raw packet"}
          </button>

          {peekOpen && (
            <pre className="meld-scroll mt-3 p-3.5 rounded-xl bg-black/50 border border-white/[0.1] mono text-[11px] text-[#E8ECF4]/85 whitespace-pre-wrap break-words leading-relaxed max-h-[168px] overflow-y-auto overflow-x-hidden select-text">
              {previewLoading && !preview
                ? "Building scrubbed 8-section packet..."
                : preview?.renderedMd ?? "No preview available."}
            </pre>
          )}
        </div>
      </div>

      <div className="shrink-0 border-t border-white/[0.08] pt-3.5 mt-3.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="px-3 py-2 rounded-xl text-[13px] text-[#8B93A7] hover:text-white transition-colors cursor-pointer"
        >
          Back
        </button>
        <button
          type="button"
          onClick={onNext}
          className="px-5 py-2.5 rounded-full text-[13px] font-semibold bg-[#F2F4F8] text-[#0B0D12] hover:bg-white transition-colors cursor-pointer"
        >
          Choose destination
        </button>
      </div>
    </>
  );
}
