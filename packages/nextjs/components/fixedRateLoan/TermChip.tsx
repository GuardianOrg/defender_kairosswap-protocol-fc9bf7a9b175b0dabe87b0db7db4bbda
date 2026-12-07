"use client";

import type { FixRateMarketOption } from "~~/utils/fixRate";
import { formatDate, formatPctWad } from "~~/utils/fixedRateLoan";
import { formatSwapTerm, useSwapRate } from "~~/utils/swapMarkets";

/** One fixed-rate term: its live all-in rate at this notional and the date the rate is fixed until. */
export const TermChip = ({
  option,
  notional,
  active,
  onSelect,
}: {
  option: FixRateMarketOption;
  notional: bigint | undefined;
  active: boolean;
  onSelect: () => void;
}) => {
  const { swapRate } = useSwapRate(option.marketId, notional && notional > 0n ? notional : undefined);
  const until = Math.floor(Date.now() / 1000) + option.swapTermSeconds;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      onClick={onSelect}
      className={`btn h-auto min-h-0 flex-1 flex-col items-start gap-1 py-3 px-4 normal-case tracking-normal ${
        active ? "btn-primary" : "btn-outline border-base-content/25"
      }`}
    >
      <span className="font-mono text-xs uppercase tracking-widest">{formatSwapTerm(option.swapTermSeconds)}</span>
      <span className="font-mono text-lg font-bold leading-none">
        {swapRate !== undefined ? formatPctWad(swapRate) : "…"}
      </span>
      <span className={`text-[11px] ${active ? "text-primary-content/80" : "text-base-content/60"}`}>
        until {formatDate(until)}
      </span>
    </button>
  );
};
