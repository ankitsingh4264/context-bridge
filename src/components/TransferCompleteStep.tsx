import { Check, Copy, RotateCcw } from "lucide-react";
import { useState } from "react";
import type { HandoffPacket } from "../../packages/shared/types";
import { copyTextToClipboard } from "../lib/bridge";
import { MeldMascot } from "./MeldMascot";

export interface TransferCompleteStepProps {
  packet: HandoffPacket;
  onReset: () => void;
  onCollapse: () => void;
}

export function TransferCompleteStep({
  packet,
  onReset,
  onCollapse,
}: TransferCompleteStepProps) {
  const [copied, setCopied] = useState(false);

  const destinationLabel =
    packet.targetHarness === "antigravity"
      ? "fresh Antigravity chat"
      : "Claude Code MCP";
  const rulesFileName =
    packet.targetHarness === "antigravity" ? "GEMINI.md" : "CLAUDE.md";

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(packet.renderedMd);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <>
      <div className="meld-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden border-t border-white/[0.08] pt-4">
        <div className="rounded-2xl p-6 bg-[#34D399]/[0.07] border border-[#34D399]/25 text-center space-y-3.5">
          <div className="flex justify-center">
            <MeldMascot
              angry={false}
              size={72}
              staticMode
              ariaLabel="Calm Context Bridge mascot"
            />
          </div>
          <div className="space-y-1">
            <div className="text-[16px] font-semibold text-[#F2F4F8]">
              Ready for {destinationLabel}
            </div>
            <div className="tabular-nums text-[13px] font-medium text-[#34D399]">
              {Math.round(packet.reductionPct)}% lighter context copied to clipboard
            </div>
          </div>
          <p className="text-[13px] text-[#9AA2B5] leading-relaxed">
            {packet.secretsMasked > 0
              ? `${packet.secretsMasked} ${
                  packet.secretsMasked === 1 ? "secret" : "secrets"
                } stayed masked.`
              : "No secrets found."}{" "}
            {packet.rulesSavedCount && packet.rulesSavedCount > 0
              ? `${packet.rulesSavedCount} ${
                  packet.rulesSavedCount === 1 ? "pitfall" : "pitfalls"
                } saved to ${rulesFileName}.`
              : "Saved to shared Context Bridge MCP memory."}
          </p>

          <div className="flex items-center justify-center pt-1">
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.12] text-[13px] font-medium text-[#F2F4F8] transition-colors cursor-pointer"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#34D399]" />
                  <span>Copied packet</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy packet</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      <div className="shrink-0 border-t border-white/[0.08] pt-3.5 mt-3.5 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onReset}
          className="inline-flex items-center gap-2 px-3 py-2 rounded-xl text-[13px] text-[#8B93A7] hover:text-white transition-colors cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          <span>New trim</span>
        </button>
        <button
          type="button"
          onClick={onCollapse}
          className="px-5 py-2.5 rounded-full text-[13px] font-semibold bg-[#F2F4F8] text-[#0B0D12] hover:bg-white transition-colors cursor-pointer"
        >
          Collapse to mascot
        </button>
      </div>
    </>
  );
}
