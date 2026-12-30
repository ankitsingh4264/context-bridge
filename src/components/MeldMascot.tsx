import { useId } from "react";
import blazeAngryUrl from "../assets/mascots/blaze-angry.png";
import blazeHappyUrl from "../assets/mascots/blaze-happy.png";

const GREEN = "#34D399";
const RED = "#F04D5E";

export interface MeldMascotProps {
  angry: boolean;
  size?: number;
  staticMode?: boolean;
  className?: string;
  ariaLabel?: string;
}

/**
 * Type 1 Floating Stage Ring mascot featuring emerald-green happy Blaze (<80% usage)
 * and crimson Sus Clock Imposter Blaze (>=80% usage) hovering directly above a centered glowing ring.
 */
export function MeldMascot({
  angry,
  size = 100,
  staticMode = false,
  className = "",
  ariaLabel = "Context Bridge session mood",
}: MeldMascotProps) {
  const rawId = useId();
  const id = `bm_${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const accent = angry ? RED : GREEN;

  const rootClasses = [
    "mm-root",
    angry ? "mm-angry" : "",
    staticMode ? "mm-static" : "",
    "relative inline-flex items-center justify-center select-none overflow-visible",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={rootClasses}
      style={{ width: size, height: size }}
      role="img"
      aria-label={ariaLabel}
    >
      {/* Subtle radial mood aura directly behind Blaze */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-[10%] rounded-full transition-all duration-500"
        style={{
          background: angry
            ? "radial-gradient(circle, rgba(240,77,94,0.28) 0%, rgba(240,77,94,0.0) 70%)"
            : "radial-gradient(circle, rgba(52,211,153,0.24) 0%, rgba(52,211,153,0.0) 70%)",
        }}
      />

      {/* Glowing elliptical clay-stage ring centered directly beneath Blaze's feet */}
      <svg
        aria-hidden="true"
        viewBox="0 0 200 66"
        className={`pointer-events-none absolute bottom-[2px] inset-x-0 mx-auto w-[96%] h-[32%] overflow-visible ${
          angry && !staticMode ? "blaze-ring-pulse" : ""
        }`}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <radialGradient id={`${id}Floor`} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor={accent} stopOpacity={angry ? 0.36 : 0.3} />
            <stop offset="100%" stopColor={accent} stopOpacity={0} />
          </radialGradient>
          <filter id={`${id}Glow`} x="-25%" y="-40%" width="150%" height="180%">
            <feGaussianBlur stdDeviation="4" result="b" />
            <feMerge>
              <feMergeNode in="b" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        <ellipse cx="100" cy="36" rx="92" ry="23" fill={`url(#${id}Floor)`} />
        <ellipse
          cx="100"
          cy="36"
          rx="82"
          ry="18"
          stroke={accent}
          strokeWidth="3.8"
          filter={`url(#${id}Glow)`}
          style={{ transition: "stroke 0.4s ease" }}
        />
        <ellipse
          cx="100"
          cy="36"
          rx="80.5"
          ry="16.5"
          stroke="#FFFFFF"
          strokeOpacity="0.52"
          strokeWidth="1.2"
        />
      </svg>

      {/* Floating sprite layer with smooth Happy <-> Imposter Angry morph */}
      <div
        className={`pointer-events-none relative w-[88%] h-[88%] ${
          staticMode ? "blaze-static-pos" : angry ? "blaze-rumble" : "blaze-float"
        }`}
      >
        <img
          src={blazeHappyUrl}
          alt=""
          draggable={false}
          className="absolute inset-0 w-full h-full object-contain transition-all duration-300 ease-out"
          style={{
            opacity: angry ? 0 : 1,
            transform: angry ? "scale(0.86)" : "scale(1)",
            filter: "drop-shadow(0 8px 12px rgba(0, 0, 0, 0.55))",
          }}
        />
        <img
          src={blazeAngryUrl}
          alt=""
          draggable={false}
          className="absolute inset-0 w-full h-full object-contain transition-all duration-300 ease-out"
          style={{
            opacity: angry ? 1 : 0,
            transform: angry ? "scale(1.03)" : "scale(0.86)",
            filter:
              "drop-shadow(0 8px 14px rgba(0, 0, 0, 0.65)) drop-shadow(0 0 8px rgba(240, 77, 94, 0.35))",
          }}
        />
      </div>
    </div>
  );
}
