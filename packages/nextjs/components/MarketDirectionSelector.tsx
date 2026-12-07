import { useMemo } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ChevronRightIcon } from "@heroicons/react/24/outline";
import { MARKET_TOUR } from "~~/utils/onboarding/marketFirstSwap";
import { tourAnchor } from "~~/utils/onboarding/types";
import { MarketData } from "~~/utils/swapMarkets";

interface MarketDirectionSelectorProps {
  market: MarketData;
  marketId: string;
  markets?: MarketData[];
  marketIds?: string[];
  // When set, picking the other side hands its market id to the caller instead of navigating to
  // /market/<id> — for hosts that render the widget for a chosen side in place (the Predict modal).
  onSelectSide?: (marketId: string) => void;
  // "predict" relabels the two sides Up/Down and swaps the explainer for the Predict wording; the
  // tabs, their order and what they do are unchanged. Defaults to the market page's Fixed/Floating.
  variant?: "market" | "predict";
}

const MarketDirectionSelector: React.FC<MarketDirectionSelectorProps> = ({
  market,
  marketId,
  markets,
  marketIds,
  onSelectSide,
  variant = "market",
}) => {
  const isPredict = variant === "predict";
  const router = useRouter();
  const searchParams = useSearchParams();
  // Preserve `?view=earn` (or any other query state) when switching between the
  // two sides of a market pair — matches what the dropdown-driven market switch
  // on the detail page does, so the tab toggle doesn't silently snap a user out
  // of the Earn view they were already in.
  const pushSibling = (siblingId: string) => {
    if (onSelectSide) {
      onSelectSide(siblingId);
      return;
    }
    const qs = searchParams.toString();
    router.push(qs ? `/market/${siblingId}?${qs}` : `/market/${siblingId}`);
  };
  // Build a lightweight id -> market map when data is provided
  const idToMarket = useMemo(() => {
    if (!markets || !marketIds || markets.length !== marketIds.length) return new Map<string, MarketData>();
    const map = new Map<string, MarketData>();
    markets.forEach((m, i) => {
      map.set(marketIds[i], m);
    });
    return map;
  }, [markets, marketIds]);

  // Derive paired market ids using correspondingMarketId logic (same as PredictionCards)
  const { longId, shortId } = useMemo(() => {
    let computedLongId: string | null = null;
    let computedShortId: string | null = null;

    if (market.rateType === 0) {
      // Current is long; look up its corresponding short
      computedLongId = marketId;
      const candidate = market.correspondingMarketId;
      const zero = "0x0000000000000000000000000000000000000000000000000000000000000000";
      if (candidate && candidate !== zero) {
        const other = idToMarket.get(candidate);
        if (other && other.rateType === 1) {
          computedShortId = candidate;
        }
      }
    } else {
      // Current is short; find the long whose corresponding id equals current id.
      // Walk idToMarket rather than markets[i]/marketIds[i]: it is empty when the two
      // arrays are misaligned (useAllMarketsData drops markets whose read failed), so
      // the Fixed tab is disabled instead of pushing an unrelated market id.
      computedShortId = marketId;
      for (const [id, m] of idToMarket) {
        if (m.rateType === 0 && m.correspondingMarketId === marketId) {
          computedLongId = id;
          break;
        }
      }
    }

    return { longId: computedLongId, shortId: computedShortId };
  }, [market, marketId, idToMarket]);

  // Unpaired market: no LONG/SHORT toggle to offer, note it quietly.
  if (!longId && !shortId) {
    return <p className="text-xs text-base-content/50 mb-4">This market has no paired opposite side.</p>;
  }

  return (
    <div className="mb-4 max-lg:mb-1" {...tourAnchor(MARKET_TOUR.orderDirection)}>
      {/* Below lg the view tab above already says Buy Swaps, so the caption is dropped. */}
      <div className="text-sm font-semibold text-center mb-2 max-lg:hidden">Buy</div>
      <div role="tablist" className="tabs tabs-boxed mb-2">
        <button
          role="tab"
          className={`tab whitespace-nowrap flex-1 ${market.rateType === 0 ? "tab-active" : ""}`}
          onClick={() => {
            if (longId && longId !== marketId) {
              pushSibling(longId);
            }
          }}
          disabled={!longId}
          aria-selected={market.rateType === 0}
        >
          {isPredict ? (
            <>
              Up <span aria-hidden="true">↑</span>
            </>
          ) : (
            "Fixed"
          )}
        </button>
        <button
          role="tab"
          className={`tab whitespace-nowrap flex-1 ${market.rateType !== 0 ? "tab-active" : ""}`}
          onClick={() => {
            if (shortId && shortId !== marketId) {
              pushSibling(shortId);
            }
          }}
          disabled={!shortId}
          aria-selected={market.rateType !== 0}
        >
          {isPredict ? (
            <>
              Down <span aria-hidden="true">↓</span>
            </>
          ) : (
            "Floating"
          )}
        </button>
      </div>

      {/* How this works — collapsed by default; click the summary to expand. Below lg it is a 44px
          disclosure row with a trailing rotating chevron, matching "See advanced options". */}
      <details className="group">
        <summary className="flex items-center gap-1 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden text-sm text-base-content/70 hover:text-base-content max-lg:min-h-11 max-lg:justify-between max-lg:text-[15px]">
          <span className="underline underline-offset-2 max-lg:no-underline">How this works</span>
          <span
            aria-hidden="true"
            className="text-base-content/50 transition-transform group-open:rotate-90 max-lg:hidden"
          >
            ▸
          </span>
          <ChevronRightIcon
            aria-hidden="true"
            className="h-4 w-4 text-base-content/50 transition-transform group-open:rotate-90 lg:hidden"
            strokeWidth={2}
          />
        </summary>
        {/* Break-even is quoted against the fixed rate as DISPLAYED, which carries the pool fee on
            both sides — so "compare the variable average to the fixed rate shown" is literally
            correct in both directions. On BUY_FIXED the fee is inside the stored swapRate shown as
            Pay Fixed (Utils._calculatePayments). On BUY_FLOATING the contract leaves the buyer the
            bare baseRate and rides the fee on the floating leg, but the UI deducts it from the
            fixed leg instead (netFixedRateWad) — same net, and it keeps break-even readable
            straight off the number. Do not reword these to compare against a pre-fee fixed rate:
            that puts break-even a whole pool fee out, and the fee can exceed the entire spread.
            The Predict wording adds the Protocol Fee on top (taken at entry, never returned, and an
            annual rate on the same notional and term, so it shifts break-even by exactly itself) and
            points at the Break-even row OrderWidget shows in that variant, which is that sum. It also
            names the quote row each side's fixed rate sits on, since those rows keep the swap's
            Pay/Receive labels. */}
        {isPredict ? (
          <p className="text-xs text-base-content/60 mt-2">
            {market.rateType === 0
              ? "Up: you pay the fixed rate shown as Pay Fixed in the quote below (pool fee included) and receive the variable rate. You profit if the variable rate averages above the quote's Break-even over the term (Pay Fixed plus the Protocol Fee), and lose if it averages below."
              : "Down: you receive the fixed rate shown as Receive Fixed in the quote below (pool fee already taken out) and pay the variable rate. You profit if the variable rate averages below the quote's Break-even over the term (Receive Fixed minus the Protocol Fee), and lose if it averages above."}{" "}
            What counts is the average over the whole term, not where the rate ends.
          </p>
        ) : market.rateType === 0 ? (
          <p className="text-xs text-base-content/60 mt-2">
            You buy a fixed-rate swap on this market&apos;s underlying rate: you pay a fixed rate, which already
            includes the pool fee, and receive the variable rate over the term. You profit if the variable rate&apos;s
            average over the term is above that fixed rate, and lose if it&apos;s below.
          </p>
        ) : (
          <p className="text-xs text-base-content/60 mt-2">
            You buy a floating-rate swap on this market&apos;s underlying rate: you receive a fixed rate, shown net of
            the pool fee, and pay the variable rate over the term. You profit if the variable rate&apos;s average over
            the term stays below that fixed rate, and lose if it goes above.
          </p>
        )}
        {/* The bounty belongs in the max loss: a buyer-side liquidation pays it to the liquidator
            and returns the buyer nothing (Utils.liquidateSwap). Every other closure — normal expiry
            and early exit alike — returns it, so the clause has to say which case forfeits it or it
            contradicts the sentence before. Max profit stays the pool's full backing: that bound is
            attained at expiry, and pool-side liquidation pays the buyer strictly less (backing minus
            the liquidator's carve-out). */}
        {isPredict ? (
          <p className="text-xs text-base-content/60 mt-2">
            At expiry, the position can be settled and the payments are netted: your collateral and bounty come back
            plus any gain or minus any loss. The most you can lose is the Total Required (collateral, liquidation bounty
            and protocol fee), all of it if you&apos;re liquidated before expiry. Your gain is capped at the Max profit
            shown in the quote.
          </p>
        ) : (
          <p className="text-xs text-base-content/60 mt-2">
            At expiry, the swap can be settled and the payments are netted. You receive your collateral back plus or
            minus any gains/losses. Your max loss is your posted collateral plus the liquidation bounty, which the
            liquidator takes if you&apos;re liquidated before expiry; your max profit is the pool&apos;s posted
            collateral.
          </p>
        )}
      </details>
    </div>
  );
};

export default MarketDirectionSelector;
