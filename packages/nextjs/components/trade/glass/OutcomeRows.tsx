"use client";

import { type CSSProperties, type KeyboardEvent, useId } from "react";
import type { OutcomeRow, OutcomeRowKey } from "~~/components/trade/glass/types";

export type OutcomeRowsProps = {
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
  rows: OutcomeRow[];
  /** The row that is selected: the what-if's. */
  selected: OutcomeRowKey;
  /** A row was chosen (click, ↑/↓, Home/End): its average becomes the what-if. */
  onPick: (avgWad: bigint) => void;
  /** Where the rows sit on the glass: their column's x and width, and each row's centre (glassMath.rowLayout). */
  layout: { x: number; ys: number[]; width: number };
  /** Phones: two-line rows (rate and result over caption and bar). */
  compact: boolean;
  /** The longest bar in px (half the bar column minus 4; glassMath.geometry's rowBarMax). */
  barMax?: number;
};

/** Every bar shows at least this much when there is any result, so a small one still reads as a bar. */
const MIN_BAR_PX = 6;

/**
 * The lower bulb's readable table (§3.8, G1): one row per average, each tied by a leader (drawn by the glass) to its
 * exact height on the wall. Diverging bars: teal to the right of the zero axis for a gain, neutral grey to the left
 * for a loss, never red. A `role="listbox"` beside the glass's art, labelled "If Morpho's rate averages": the what-if's
 * row ("What if") is selected, and choosing another row (or ↑/↓) moves the what-if there through the card. No
 * analytics here.
 */
export const OutcomeRows = ({
  rateOwner,
  rows,
  selected,
  onPick,
  layout,
  compact,
  barMax = compact ? 25 : 26,
}: OutcomeRowsProps) => {
  const id = useId();
  const optionId = (key: OutcomeRowKey) => `${id}-${key}`;
  const selectedIndex = rows.findIndex(r => r.key === selected);
  const current: OutcomeRow | undefined = rows[selectedIndex];

  /** The next row in `dir` whose average differs from the selected one (a row on the same rate would not move it). */
  const step = (dir: 1 | -1) => {
    for (let i = selectedIndex + dir; i >= 0 && i < rows.length; i += dir) {
      if (rows[i].avgWad !== current?.avgWad) return rows[i];
    }
    return null;
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    let next: OutcomeRow | null = null;
    if (e.key === "ArrowUp") next = step(-1);
    else if (e.key === "ArrowDown") next = step(1);
    else if (e.key === "Home") next = rows[0] ?? null;
    else if (e.key === "End") next = rows[rows.length - 1] ?? null;
    else return;
    e.preventDefault();
    if (next && next.avgWad !== current?.avgWad) onPick(next.avgWad);
  };

  const headY = (layout.ys[0] ?? 0) - (compact ? 24 : 26);
  return (
    <div
      className="tg-rows"
      data-compact={compact || undefined}
      style={{ left: layout.x, width: layout.width, "--tg-bar-col": `${2 * (barMax + 4)}px` } as CSSProperties}
    >
      <span className="tg-rows__head" aria-hidden="true" style={{ top: headY }}>
        {compact ? "If it averages…" : `If ${rateOwner}’s rate averages…`}
      </span>
      <div
        className="tg-rows__list"
        role="listbox"
        aria-label={`If ${rateOwner}'s rate averages`}
        tabIndex={0}
        aria-activedescendant={current ? optionId(current.key) : undefined}
        onKeyDown={onKeyDown}
      >
        {current && <span className="tg-rows__sel" aria-hidden="true" style={{ top: layout.ys[selectedIndex] }} />}
        {rows.map((r, i) => {
          const len = r.bar === 0 ? 0 : Math.max(MIN_BAR_PX, Math.min(1, Math.abs(r.bar)) * barMax);
          return (
            <div
              key={r.key}
              id={optionId(r.key)}
              role="option"
              aria-selected={r.key === selected}
              className="tg-row"
              data-key={r.key}
              data-tone={r.pnl > 0n ? "gain" : r.pnl < 0n ? "loss" : "even"}
              style={{ top: layout.ys[i] ?? 0 }}
              onClick={() => {
                if (r.avgWad !== current?.avgWad) onPick(r.avgWad);
              }}
            >
              <span className="tg-row__r">{r.rateText}</span>
              <span className="tg-row__c">{r.caption}</span>
              <span className="tg-row__bar" aria-hidden="true">
                {len > 0 && <i data-dir={r.bar > 0 ? "gain" : "loss"} style={{ width: len }} />}
              </span>
              <span className="tg-row__v">{r.pnlText}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
