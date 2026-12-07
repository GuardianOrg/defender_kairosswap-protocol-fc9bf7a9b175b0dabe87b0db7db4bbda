"use client";

import { useEffect, useMemo, useState } from "react";
import { OpportunityCard } from "./questUi";
import type { Address } from "viem";
import type { BorrowFixedPreset } from "~~/components/fixedRateLoan/BorrowFixedFlow";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { QUOTE_STALL_MS } from "~~/hooks/useCarryOpportunities";
import { useAaveSnapshot } from "~~/utils/aave/hooks";
import { aprToTermRate, rayToApr } from "~~/utils/aave/math";
import { cleanMarket, marketLabel, track } from "~~/utils/analytics";
import { QUEST_LOAN_SURFACE } from "~~/utils/analytics/inPageSurfaces";
import {
  REFERENCE_LOAN_TOKENS,
  formatPct,
  formatPctWad,
  termDaysOf,
  useLoanMarkets,
  useTermRates,
} from "~~/utils/fixedRateLoan";

/** The loan section's "See all": Borrow Fixed's own page, every coin and term. */
export const LOAN_SEE_ALL_HREF = "/borrow";

/**
 * The best fixed-rate loan right now: the lowest indicative fixed rate over every live coin and term, priced as
 * /borrow prices its "from" rates (each term at a 10,000 loan, `useTermRates`), shown even when it's above Aave's
 * variable rate. A tie goes to the longer term, which can stay open (and earn points) for more of the quest.
 * "Borrow fixed" opens Borrow Fixed on the page on that coin and term; collateral and amount are still the borrower's
 * to choose.
 */
export const BestLoanCard = ({ onBorrow }: { onBorrow: (preset: BorrowFixedPreset) => void }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const { markets, isLoading } = useLoanMarkets(chainId);
  const assets = useMemo(() => markets.map(m => m.borrowAsset) as Address[], [markets]);
  const snapshot = useAaveSnapshot({ chainId, user: undefined, assets });
  // The same entries, in the same order and size, as /borrow's before an amount is entered: the sheet then opens on
  // the same cached rate.
  const entries = useMemo(
    () =>
      markets.flatMap(m => {
        const dec = snapshot.reserves.get(m.borrowAsset.toLowerCase())?.decimals ?? 6;
        return m.options.map(o => ({ marketId: o.marketId, notional: REFERENCE_LOAN_TOKENS * 10n ** BigInt(dec) }));
      }),
    [markets, snapshot.reserves],
  );
  const rates = useTermRates(chainId, entries);

  const best = useMemo(() => {
    let top: { market: (typeof markets)[number]; termSeconds: number; rateType: number; wad: bigint } | undefined;
    for (const market of markets) {
      if (!market.symbol) continue;
      for (const o of market.options) {
        const wad = rates.get(o.marketId.toLowerCase());
        if (wad === undefined) continue;
        if (!top || wad < top.wad || (wad === top.wad && o.swapTermSeconds > top.termSeconds))
          top = { market, termSeconds: o.swapTermSeconds, rateType: o.market.rateType, wad };
      }
    }
    return top;
  }, [markets, rates]);

  // useTermRates drops a failed read: with no rate after this long (every quote reverting, the RPC down), say so
  // rather than load forever. The same wait /carry gives its fixed-rate quote.
  const [stalled, setStalled] = useState(false);
  const waiting = markets.length > 0 && !best;
  useEffect(() => {
    setStalled(false);
    if (!waiting) return;
    const t = setTimeout(() => setStalled(true), QUOTE_STALL_MS);
    return () => clearTimeout(t);
  }, [waiting]);

  const reserve = best ? snapshot.reserves.get(best.market.borrowAsset.toLowerCase()) : undefined;
  const variable =
    best && reserve ? aprToTermRate(rayToApr(reserve.variableBorrowRateRay), best.termSeconds) : undefined;
  const days = best ? termDaysOf(best.termSeconds) : undefined;
  // No markets once loaded: none open, or the reads failed (useLoanMarkets can't tell them apart), so it claims neither.
  const empty = (!isLoading && markets.length === 0) || stalled;

  return (
    <OpportunityCard
      eyebrow="Lowest fixed rate"
      loading={!empty && !best}
      empty={
        stalled
          ? "Fixed-rate quotes unavailable right now"
          : empty
            ? "No fixed-rate loans to show right now"
            : undefined
      }
      title={best ? `Borrow ${best.market.symbol} fixed for ${days} days` : undefined}
      detail={variable !== undefined ? `Aave's variable rate today: ${formatPct(variable)}` : undefined}
      value={best ? formatPctWad(best.wad) : undefined}
      // Indicative, before the protocol fee. Priced at /borrow's reference loan, which isn't printed here (Vince,
      // 2026-11-07: "Stop making up dollar amounts"); the sheet quotes the borrower's own amount.
      valueLabel={best ? "fixed, before fee" : undefined}
      cta="Borrow fixed"
      onCta={() => {
        if (!best) return;
        // `Market Clicked`, as the other sections' buttons report it (Analytics' data-mkt), for the market it opens.
        track("Market Clicked", {
          market: cleanMarket(marketLabel(best.market.symbol, best.termSeconds, best.rateType)),
          surface: QUEST_LOAN_SURFACE,
        });
        onBorrow({ asset: best.market.symbol, termDays: days });
      }}
    />
  );
};
