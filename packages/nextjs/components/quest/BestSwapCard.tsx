"use client";

import { useEffect, useMemo } from "react";
import type { SwapPreset } from "./QuestSwapSheet";
import { TINT_TEXT } from "./questUi";
import PredictionCard from "~~/components/PredictionCard";
import PredictionCardSkeleton from "~~/components/PredictionCardSkeleton";
import { EmptyState } from "~~/components/ui/EmptyState";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useTradeCatalogue } from "~~/hooks/trade/useTradeCatalogue";
import { useBestPick } from "~~/hooks/useBestPick";
import { termParamValue } from "~~/hooks/useMarketListFilters";
import { useSideQuote } from "~~/hooks/useSideQuote";
import { QUEST_SWAP_SURFACE } from "~~/utils/analytics/inPageSurfaces";
import type { MarketPair } from "~~/utils/buildMarketPairs";
import { DAY_SECONDS, PLAYBOOK_QUEST } from "~~/utils/quests/playbookQuest";
import { CHAIN_QUERY_KEY, chainQueryValue, getTargetNetworks } from "~~/utils/scaffold-eth";
import type { MarketData } from "~~/utils/swapMarkets";
import { findTerm } from "~~/utils/trade/rateGroups";

const higher = (a: number, b: number) => a > b;

/**
 * A swap section's "See all": every market of that term on the quest's chain (/markets, filtered by its `?term=`
 * and `?chain=`), so a visitor browsing another network lands on the markets the quest counts.
 */
export const swapSeeAllHref = (termDays: number, chainId = PLAYBOOK_QUEST.chainId): string => {
  const params = new URLSearchParams({ term: termParamValue(termDays * DAY_SECONDS) });
  const network = getTargetNetworks().find(n => n.id === chainId);
  if (network) params.set(CHAIN_QUERY_KEY, chainQueryValue(network));
  return `/markets?${params}`;
};

/**
 * One side's quote, reported once it settles: its APR (the return on collateral over the term, annualised, signed),
 * or null when it can't be bought. The same `useSideQuote` call as PredictionCard's, so the card shows these figures.
 */
const SideProbe = ({
  market,
  marketId,
  chainId,
  onQuote,
}: {
  market: MarketData;
  marketId: string;
  chainId: number;
  onQuote: (marketId: string, apr: number | null) => void;
}) => {
  const q = useSideQuote(market, marketId, chainId);
  const settled = q.unavailable || q.oracleInvalid || q.aprValue !== null;
  const apr = q.unavailable || q.oracleInvalid ? null : q.aprValue;
  useEffect(() => {
    if (settled) onQuote(marketId, apr);
  }, [settled, apr, marketId, onQuote]);
  return null;
};

type Side = { groupKey: string; pair: MarketPair; market: MarketData; marketId: string; up: boolean };

/**
 * A term's best swap right now: every live rate at the term, both sides, quoted as /predict quotes them, and the side
 * with the highest APR shown as its Up/Down card (named above it), even when every side is negative for the buyer.
 * The pick is made once (`useBestPick`), so the card never swaps markets under the cursor.
 */
export const BestSwapCard = ({ termDays, onTrade }: { termDays: number; onTrade: (preset: SwapPreset) => void }) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const { status, groups, retry } = useTradeCatalogue();
  const sides = useMemo<Side[]>(
    () =>
      groups.flatMap(group => {
        const term = findTerm(group, termDays);
        if (!term) return [];
        const { pair } = term;
        return [
          { groupKey: group.key, pair, market: pair.longRateMarket, marketId: pair.longRateMarketId, up: true },
          { groupKey: group.key, pair, market: pair.shortRateMarket, marketId: pair.shortRateMarketId, up: false },
        ];
      }),
    [groups, termDays],
  );
  const ids = useMemo(() => sides.map(s => s.marketId), [sides]);
  const { chosen: chosenId, values: aprs, report } = useBestPick<number>(ids, higher);
  const chosen = sides.find(s => s.marketId === chosenId);

  if (status === "error")
    return (
      <EmptyState title="Couldn't load the markets" subtitle="Check your connection and try again.">
        <button type="button" className="btn btn-primary rounded-full!" onClick={retry}>
          Try again
        </button>
      </EmptyState>
    );
  if (status !== "loading" && sides.length === 0)
    return <EmptyState title={`No ${termDays}-day swaps open right now`} />;

  const apr = chosen ? aprs[chosen.marketId] : undefined;
  return (
    <>
      {!chosen &&
        sides.map(s => (
          <SideProbe key={s.marketId} market={s.market} marketId={s.marketId} chainId={chainId} onQuote={report} />
        ))}
      {chosen ? (
        <>
          {apr !== null && apr !== undefined && (
            <p className={`m-0 mb-2 px-1 font-mono text-[11px] uppercase tracking-widest ${TINT_TEXT}`}>
              Best APR now: {chosen.up ? "Up" : "Down"}
            </p>
          )}
          <PredictionCard
            marketPair={chosen.pair}
            position={1}
            surface={QUEST_SWAP_SURFACE}
            onButtonClick={(direction, pair) =>
              onTrade({
                groupKey: chosen.groupKey,
                marketId: direction === "up" ? pair.longRateMarketId : pair.shortRateMarketId,
              })
            }
          />
        </>
      ) : (
        <PredictionCardSkeleton />
      )}
    </>
  );
};
