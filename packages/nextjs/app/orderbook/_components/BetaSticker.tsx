"use client";

import { useId } from "react";

/** The seal's outline: a circle with a zig-zag edge, in the 100×100 box. */
const TEETH = 26;
const SEAL = `${Array.from({ length: TEETH * 2 }, (_, i) => {
  const r = i % 2 === 0 ? 48 : 43;
  const a = (Math.PI * i) / TEETH - Math.PI / 2;
  return `${i === 0 ? "M" : "L"}${(50 + r * Math.cos(a)).toFixed(2)} ${(50 + r * Math.sin(a)).toFixed(2)}`;
}).join(" ")}Z`;

/**
 * The order book's "NEW / beta" sticker: a round seal with a zig-zag edge in the brand gradient, tilted, with a sheen
 * sweeping across it every few seconds (still under reduced motion, styles/globals.css "BETA STICKER"). It sits on
 * the top right corner of the order book's cards, overhanging it: the host is `relative` and doesn't clip.
 */
export const BetaSticker = ({ className = "" }: { className?: string }) => {
  // Each sticker's gradients and clip need their own ids: several share a page.
  const id = useId();
  const fill = `${id}-fill`;
  const sheen = `${id}-sheen`;
  const clip = `${id}-clip`;
  return (
    <span
      role="img"
      aria-label="New, in beta"
      className={`beta-sticker pointer-events-none absolute -top-4 -right-3 z-10 block size-16 select-none ${className}`}
    >
      <svg viewBox="0 0 100 100" className="size-full drop-shadow-lg" aria-hidden="true">
        <defs>
          <linearGradient id={fill} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" style={{ stopColor: "var(--color-primary)" }} />
            <stop offset="1" style={{ stopColor: "var(--color-accent)" }} />
          </linearGradient>
          {/* A light sheen in either theme: the one colour here that isn't a theme token. */}
          <linearGradient id={sheen} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="white" stopOpacity="0" />
            <stop offset="0.5" stopColor="white" stopOpacity="0.7" />
            <stop offset="1" stopColor="white" stopOpacity="0" />
          </linearGradient>
          <clipPath id={clip}>
            <path d={SEAL} />
          </clipPath>
        </defs>
        {/* The stroke in the same gradient rounds the teeth off a touch. */}
        <path d={SEAL} fill={`url(#${fill})`} stroke={`url(#${fill})`} strokeWidth="3" strokeLinejoin="round" />
        <circle
          cx="50"
          cy="50"
          r="35"
          fill="none"
          className="text-primary-content"
          stroke="currentColor"
          strokeOpacity="0.35"
          strokeWidth="1.5"
          strokeDasharray="2.5 2.5"
        />
        <g clipPath={`url(#${clip})`}>
          <g transform="rotate(20 50 50)">
            <rect className="beta-sticker__sheen" x="-40" y="-20" width="34" height="140" fill={`url(#${sheen})`} />
          </g>
        </g>
      </svg>
      <span className="absolute inset-0 flex flex-col items-center justify-center leading-none text-primary-content">
        <span className="text-[13px] font-black tracking-[0.12em]">NEW</span>
        <span className="text-[13px] italic" style={{ fontFamily: "var(--font-instrument-serif), Georgia, serif" }}>
          beta
        </span>
      </span>
    </span>
  );
};
