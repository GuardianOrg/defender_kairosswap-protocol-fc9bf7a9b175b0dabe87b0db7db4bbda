"use client";

import { RateCard } from "~~/components/trade/ui/RateCard";
import { useRateHistory } from "~~/hooks/trade/useRateHistory";
import type { TradeRateGroup } from "~~/hooks/trade/useTradeCatalogue";
import { useCurrentReferenceRate } from "~~/utils/swapMarkets";
import { defaultTerm } from "~~/utils/trade/rateGroups";

/** Every term of a rate settles on the same reference, so any of its markets reads "now". */
export const anyMarketIdOf = (group: TradeRateGroup | undefined) =>
  group ? (defaultTerm(group) ?? group.terms[0])?.pair.longRateMarketId : undefined;

export type RateCardSourceProps = {
  group: TradeRateGroup;
  selected: boolean;
  onSelect: () => void;
  /** The flow's chain, for the history's network (useRateHistory). */
  chainId: number;
  tabIndex: 0 | -1;
  /** The flow's focus target on a screen change (`data-step-focus`). */
  stepFocus?: boolean;
};

/**
 * One rate card and its data (§6.3): hooks cannot run in a loop, so each card reads its own group's live rate
 * (useCurrentReferenceRate) and history. The history is the default term's market at that term's tenor: rows are kept
 * per market and tenor, and every term of a rate shares the same reference, so any one market's rows trace the
 * rate.
 */
export const RateCardSource = ({ group, selected, onSelect, chainId, tabIndex, stepFocus }: RateCardSourceProps) => {
  const { referenceRateWad, isLoading } = useCurrentReferenceRate(anyMarketIdOf(group));
  const term = defaultTerm(group);
  const history = useRateHistory(chainId, term?.pair.longRateMarketId, term?.termSec);
  return (
    <RateCard
      group={group}
      selected={selected}
      onSelect={onSelect}
      history={history}
      liveWad={referenceRateWad}
      liveLoading={referenceRateWad === undefined && isLoading}
      tabIndex={tabIndex}
      stepFocus={stepFocus}
    />
  );
};
