import { CSSProperties } from "react";

/**
 * Down's fill: its colour plus stripes. Up (success) and Down (secondary) are close hues in Aurora, so the pot bar and
 * its legend tell the sides apart by pattern as well as colour.
 */
export const DOWN_PATTERN: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(135deg, transparent 0 3px, color-mix(in oklab, var(--color-base-100) 55%, transparent) 3px 5px)",
};

export const Swatch = ({ up }: { up: boolean }) => (
  <span
    aria-hidden="true"
    className={`inline-block size-2.5 rounded-sm mr-1 align-[-1px] ${up ? "bg-success" : "bg-secondary"}`}
    style={up ? undefined : DOWN_PATTERN}
  />
);

/** One side of a stake as a tinted chip: "↑ Up · 50 USDC". */
export const SidePill = ({ up, amount }: { up: boolean; amount: string }) => (
  <span
    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold tabular-nums ${
      up ? "border-success/35 bg-success/10 text-success" : "border-secondary/35 bg-secondary/10 text-secondary"
    }`}
  >
    <Swatch up={up} />
    {up ? "Up ↑" : "Down ↓"}
    <span className="font-mono text-base-content">{amount}</span>
  </span>
);
