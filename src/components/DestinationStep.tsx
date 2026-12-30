import { Check, Copy, Plug, Sparkles, Terminal } from "lucide-react";
import { useState } from "react";
import type {
  PluginInstallResult,
  TargetHarness,
} from "../../packages/shared/types";
import { copyTextToClipboard } from "../lib/bridge";

export interface DestinationStepProps {
  targetHarness: TargetHarness;
  savePitfallsToRules: boolean;
  reductionPct: number;
  transferring: boolean;
  pluginResult: PluginInstallResult | null;
  pluginInstalling: boolean;
  pluginError: string | null;
  onSelectTarget: (target: TargetHarness) => void;
  onToggleSaveRules: (save: boolean) => void;
  onInstallPlugin: () => void;
  onBack: () => void;
  onTransfer: () => void;
}

export function DestinationStep({
  targetHarness,
  savePitfallsToRules,
  reductionPct,
  transferring,
  pluginResult,
  pluginInstalling,
  pluginError,
  onSelectTarget,
  onToggleSaveRules,
  onInstallPlugin,
  onBack,
  onTransfer,
}: DestinationStepProps) {
  const [copiedCmd, setCopiedCmd] = useState(false);

  const rulesFile = targetHarness === "antigravity" ? "GEMINI.md" : "CLAUDE.md";

  const handleCopyClaudeCmd = async () => {
    if (!pluginResult?.claudeCodeCommand) return;
    const ok = await copyTextToClipboard(pluginResult.claudeCodeCommand);
    if (ok) {
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    }
  };

  return (
    <>
      <div className="meld-scroll flex-1 min-h-0 overflow-y-auto overflow-x-hidden border-t border-white/[0.08] pt-4 space-y-3">
        <button
          type="button"
          onClick={() => onSelectTarget("antigravity")}
          className={`w-full rounded-2xl p-4 border flex items-center justify-between gap-3 text-left cursor-pointer transition-colors ${
            targetHarness === "antigravity"
              ? "bg-white/[0.07] border-[#34D399]/70"
              : "bg-white/[0.025] border-white/[0.09] hover:bg-white/[0.05]"
          }`}
        >
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#34D399]/12 border border-[#34D399]/25 flex items-center justify-center text-[#34D399] shrink-0">
              <Sparkles className="w-4 h-4" />
            </div>
            <div className="min-w-0 space-y-0.5">
              <div className="text-[14px] font-medium text-[#F2F4F8]">
                Fresh Antigravity chat
              </div>
              <div className="text-[12px] text-[#8B93A7]">
                Package clean memory for a brand-new thread
              </div>
            </div>
          </div>
          <span
            className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
              targetHarness === "antigravity"
                ? "border-[#34D399]"
                : "border-white/25"
            }`}
          >
            {targetHarness === "antigravity" && (
              <span className="w-2 h-2 rounded-full bg-[#34D399]" />
            )}
          </span>
        </button>

        <button
          type="button"
          onClick={() => onSelectTarget("claude_code")}
          className={`w-full rounded-2xl p-4 border flex items-center justify-between gap-3 text-left cursor-pointer transition-colors ${
            targetHarness === "claude_code"
              ? "bg-white/[0.07] border-[#A78BFA]/70"
              : "bg-white/[0.025] border-white/[0.09] hover:bg-white/[0.05]"
          }`}
        >
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-[#8B5CF6]/14 border border-[#A78BFA]/25 flex items-center justify-center text-[#A78BFA] shrink-0">
              <Terminal className="w-4 h-4" />
            </div>
            <div className="min-w-0 space-y-0.5">
              <div className="text-[14px] font-medium text-[#F2F4F8]">
                Claude Code MCP
              </div>
              <div className="text-[12px] text-[#8B93A7]">
                Pull via the shared local MCP server
              </div>
            </div>
          </div>
          <span
            className={`w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0 ${
              targetHarness === "claude_code"
                ? "border-[#A78BFA]"
                : "border-white/25"
            }`}
          >
            {targetHarness === "claude_code" && (
              <span className="w-2 h-2 rounded-full bg-[#A78BFA]" />
            )}
          </span>
        </button>

        <label className="flex items-center justify-between gap-3 rounded-xl px-4 py-3 bg-white/[0.03] border border-white/[0.07] cursor-pointer text-[13px]">
          <span className="text-[#9AA2B5]">Save pitfalls to {rulesFile}</span>
          <input
            type="checkbox"
            checked={savePitfallsToRules}
            onChange={(e) => onToggleSaveRules(e.target.checked)}
            className="w-4 h-4 accent-[#34D399] cursor-pointer"
          />
        </label>

        {/* Optional 1-click MCP plugin installer */}
        <div className="rounded-xl px-4 py-3 bg-white/[0.02] border border-white/[0.06] space-y-2.5">
          <div className="flex items-center justify-between gap-3 text-[12px]">
            <div className="flex items-center gap-2 text-[#8B93A7] min-w-0">
              <Plug className="w-3.5 h-3.5 shrink-0 text-white/60" />
              <span className="truncate">
                {pluginResult?.antigravityInstalled
                  ? "Context Bridge MCP plugin installed"
                  : "Shared local MCP bridge"}
              </span>
            </div>
            <button
              type="button"
              disabled={pluginInstalling}
              onClick={onInstallPlugin}
              className="shrink-0 text-[12px] font-medium text-[#F2F4F8] hover:text-white underline underline-offset-4 cursor-pointer disabled:opacity-50"
            >
              {pluginInstalling
                ? "Installing..."
                : pluginResult?.antigravityInstalled
                  ? "Reinstall plugin"
                  : "Install MCP plugin"}
            </button>
          </div>

          {pluginError && (
            <div className="text-[12px] text-[#FCA5A5]">{pluginError}</div>
          )}

          {pluginResult &&
            targetHarness === "claude_code" &&
            !pluginResult.claudeCodeDetected && (
              <div className="flex items-center justify-between gap-2 rounded-lg bg-black/45 border border-white/10 px-3 py-2">
                <span className="mono text-[11px] text-white/75 truncate">
                  {pluginResult.claudeCodeCommand}
                </span>
                <button
                  type="button"
                  onClick={handleCopyClaudeCmd}
                  className="shrink-0 inline-flex items-center gap-1 text-[11px] text-white/80 hover:text-white cursor-pointer"
                >
                  {copiedCmd ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-[#34D399]" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy</span>
                    </>
                  )}
                </button>
              </div>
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
          disabled={transferring}
          onClick={onTransfer}
          className="px-5 py-2.5 rounded-full text-[13px] font-semibold bg-[#34D399] text-[#061A12] hover:opacity-95 transition-opacity cursor-pointer disabled:opacity-60"
        >
          {transferring
            ? "Creating handoff..."
            : `Create handoff (−${reductionPct}%)`}
        </button>
      </div>
    </>
  );
}
