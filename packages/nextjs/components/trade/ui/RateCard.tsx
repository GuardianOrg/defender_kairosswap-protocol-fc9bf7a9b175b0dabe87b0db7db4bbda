"use client";

import { useId } from "react";
import { TokenMark } from "~~/components/trade/TokenMark";
import { UNKNOWN_RATE_OWNER } from "~~/components/trade/labels";
import { ChoiceMark, ChoiceRow } from "~~/components/trade/ui/ChoiceRow";
import type { TradeRateGroup } from "~~/hooks/trade/useTradeCatalogue";
import { formatRatePct } from "~~/utils/trade/payoff";
import { type RateHistory, historyRangeText, sparkline } from "~~/utils/trade/rateHistory";

/** The sparkline's drawing box (the SVG stretches it to the card's width; the stroke keeps its width). */
const SPARK_W = 300;
const SPARK_H = 40;

/** "USDC", or "Token" for a rate whose token has no symbol. */
export const rateSymbol = (group: TradeRateGroup) => group.symbol ?? "Token";

export type RateCardProps = {
  group: TradeRateGroup;
  selected: boolean;
  onSelect: () => void;
  /** The last weeks of the rate (useRateHistory). Without two readings the card draws no line. */
  history: RateHistory;
  /** The rate now, WAD (useCurrentReferenceRate). */
  liveWad?: bigint;
  /** Whether the live rate is still on its way (a skeleton) or could not be read ("Unavailable"). */
  liveLoading?: boolean;
  /** Roving tab stop (ChoiceGroup): 0 on the checked card, or on the first one when none is. */
  tabIndex: 0 | -1;
  /** The flow's focus target on a screen change (`data-step-focus`): the checked card. */
  stepFocus?: boolean;
  /** The history's length in days, for "30 DAYS" and "30-day range unavailable". */
  days?: number;
};

/** The amber line: the rate over the last weeks, drawn from the readings only, ending on a dot at the last one. */
const Sparkline = ({ history }: { history: RateHistory }) => {
  const id = useId();
  const spark = sparkline(history.points, SPARK_W, SPARK_H);
  if (!spark) return null;
  const fill = `ts-spark-fill-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <span className="ts-spark" aria-hidden="true">
      <svg className="ts-spark__svg" viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} preserveAspectRatio="none" focusable="false">
        <defs>
          <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className="ts-spark__stop" stopOpacity={0.26} />
            <stop offset="1" className="ts-spark__stop" stopOpacity={0} />
          </linearGradient>
        </defs>
        <path d={spark.area} fill={`url(#${fill})`} />
        <path d={spark.line} className="ts-spark__line" fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
      {/* The end dot is HTML, so the stretched SVG cannot squash it into an ellipse. */}
      <span
        className="ts-spark__dot"
        style={{ left: `${(spark.last.x / SPARK_W) * 100}%`, top: `${(spark.last.y / SPARK_H) * 100}%` }}
      />
    </span>
  );
};

/**
 * One rate on step 1 (§2 row 10, §4.3, §10.4): a glass card that is a radio. The token's mark, its name and who sets
 * the rate ("Morpho borrow rate": two rates can share a token), the rate now in amber with NOW under it, then a
 * 30-day amber sparkline and its range. With no history the card says the range is unavailable
 * and draws no line; it never makes one up. Presentational: RateCardSource reads the live rate and the history for it.
 */
export const RateCard = ({
  group,
  selected,
  onSelect,
  history,
  liveWad,
  liveLoading = false,
  tabIndex,
  stepFocus = false,
  days = 30,
}: RateCardProps) => {
  const symbol = rateSymbol(group);
  const title = group.rateOwner === UNKNOWN_RATE_OWNER ? "Borrow rate" : `${group.rateOwner} borrow rate`;
  const rate = liveWad !== undefined ? formatRatePct(liveWad, "floor") : null;
  const range = history.status === "loaded" ? historyRangeText(history.points) : null;
  const label = [
    `${symbol}, ${group.rateVenue ? `${group.rateVenue} borrow rate` : title}`,
    rate ? `${rate} now` : liveLoading ? "loading the rate" : "rate unavailable",
    range ? `${days}-day range ${range}` : history.status === "loading" ? null : `${days}-day range unavailable`,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <ChoiceRow
      selected={selected}
      onSelect={onSelect}
      tabIndex={tabIndex}
      className="ts-rate-card"
      aria-label={label}
      data-search={`${symbol} ${group.rateOwner} ${symbol} borrow rate`}
      data-step-focus={stepFocus || undefined}
    >
      <span className="ts-rate-card__row">
        <TokenMark symbol={group.symbol} className="ts-rate-card__coin h-8 w-8" />
        <span className="ts-rate-card__name">
          {symbol}
          <span className="ts-rate-card__sub">{title}</span>
        </span>
        <span className="ts-rate-card__val">
          {rate ? (
            <span className="ts-rate-card__rate ts-num">{rate}</span>
          ) : liveLoading ? (
            <span className="ts-rate-card__rate ts-rate-card__rate--wait skeleton" />
          ) : (
            <span className="ts-rate-card__rate ts-rate-card__rate--none ts-num">—</span>
          )}
          <span className="ts-rate-card__now">Now</span>
        </span>
        <ChoiceMark />
      </span>
      {history.status === "loaded" && range ? (
        <span className="ts-rate-card__hist">
          <Sparkline history={history} />
          <span className="ts-rate-card__range">
            {days} days
            <span className="ts-rate-card__range-v">{range}</span>
          </span>
        </span>
      ) : history.status === "loading" ? (
        // The line's room, empty: the line arrives with the readings or not at all.
        <span className="ts-rate-card__hist ts-rate-card__hist--wait" aria-hidden="true" />
      ) : (
        <span className="ts-rate-card__hist ts-rate-card__hist--none">{days}-day range unavailable</span>
      )}
    </ChoiceRow>
  );
};
