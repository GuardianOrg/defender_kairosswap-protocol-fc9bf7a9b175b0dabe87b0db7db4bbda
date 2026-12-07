"use client";

import { useState } from "react";
import { endsProse, isShortTerm, termLabel, utcClock, weekdayDay } from "~~/components/trade/labels";
import { ChoiceMark, ChoiceRow } from "~~/components/trade/ui/ChoiceRow";
import { useSidePreview } from "~~/components/trade/useSidePreview";
import type { MarketData } from "~~/utils/swapMarkets";
import { type Side, formatRatePct, thresholdForDisplay } from "~~/utils/trade/payoff";

export type TermRowProps = {
  /** The chosen side's market for this term, and its id. */
  market: MarketData;
  marketId: string;
  chainId: number;
  rateFloorWad: bigint | null;
  side: Side;
  termSec: number;
  selected: boolean;
  onSelect: () => void;
  /** Whether this side's market for the term can be closed early; without it the row says "No early exit". */
  earlyExit: boolean;
  tabIndex: 0 | -1;
  /** "Now", unix seconds, read once by the table so every row's end date agrees. Defaults to this row's mount. */
  nowSec?: number;
  /** The flow's focus target on a screen change (`data-step-focus`): the checked row. */
  stepFocus?: boolean;
};

/**
 * One term in the term table (§4.5, G10): "30 days · 5.56% · Thu 12 Nov". Each row prices its own term for the
 * chosen side (useSidePreview), so 60 and 90 days show real fixed rates, rounded against the buyer (Up pays: up;
 * Down receives: down). While it prices, the cell is a skeleton; a paused side reads "Pricing paused", and one that
 * cannot be priced "Unavailable". The end date is in UTC, as the stamp's is; a term under 7 days adds its time under
 * the day ("≈14:05 UTC", A3). The "No early exit" tag sits under the length, inside its cell, so it adds no row
 * height (§9.2.4).
 */
export const TermRow = ({
  market,
  marketId,
  chainId,
  rateFloorWad,
  side,
  termSec,
  selected,
  onSelect,
  earlyExit,
  tabIndex,
  nowSec,
  stepFocus = false,
}: TermRowProps) => {
  const preview = useSidePreview(market, marketId, chainId, rateFloorWad);
  const [mountSec] = useState(() => Math.floor(Date.now() / 1000));
  const endSec = (nowSec ?? mountSec) + termSec;
  const short = isShortTerm(termSec);
  const length = termLabel(termSec);
  const fixed = preview.quote
    ? formatRatePct(thresholdForDisplay(side, preview.quote.fixedLegWad), side === 0 ? "ceil" : "floor")
    : null;
  const status = preview.oracleInvalid ? "paused" : fixed ? "priced" : preview.unavailable ? "unavailable" : "loading";
  const rateWords =
    status === "priced"
      ? `you ${side === 0 ? "pay" : "receive"} about ${fixed}`
      : status === "paused"
        ? "pricing paused"
        : status === "unavailable"
          ? "rate unavailable"
          : "pricing";
  return (
    <ChoiceRow
      selected={selected}
      onSelect={onSelect}
      tabIndex={tabIndex}
      className="ts-choice--flush ts-term-row"
      aria-label={`${length}, ${rateWords}, ends ${endsProse(endSec, termSec, { about: true })}${
        earlyExit ? "" : ", no early exit"
      }`}
      data-search={length}
      data-step-focus={stepFocus || undefined}
    >
      <span className="ts-term-row__d">
        {length}
        {!earlyExit && <span className="ts-term-row__tag">No early exit</span>}
      </span>
      <span className="ts-term-row__f ts-num">
        {status === "priced" ? (
          // A preview, priced before the amount is known: "about", as every preview figure is (§4.1, build r2).
          <>
            <span className="ts-term-row__about">≈</span>
            {fixed}
          </>
        ) : status === "paused" ? (
          <span className="ts-term-row__state">Pricing paused</span>
        ) : status === "unavailable" ? (
          <span className="ts-term-row__state">Unavailable</span>
        ) : (
          <span className="ts-num-wait skeleton" aria-hidden="true">
            0.00%
          </span>
        )}
      </span>
      <span className="ts-term-row__e ts-num">
        {weekdayDay(endSec)}
        {short && (
          <span className="ts-term-row__time">
            <span className="ts-term-row__about">≈</span>
            {utcClock(endSec, { seconds: false })}
          </span>
        )}
      </span>
      <ChoiceMark className="ts-term-row__radio" />
    </ChoiceRow>
  );
};
