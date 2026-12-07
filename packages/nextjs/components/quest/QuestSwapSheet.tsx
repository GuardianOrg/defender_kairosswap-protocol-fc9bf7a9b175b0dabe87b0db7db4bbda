"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import { QuestChainGate } from "./QuestChainGate";
import OrderWidget from "~~/components/OrderWidget";
import { TermSegmentedControl } from "~~/components/TermSegmentedControl";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type TradeRateGroup, useTradeCatalogue } from "~~/hooks/trade/useTradeCatalogue";
import { protocolFromDescription } from "~~/utils/marketProtocol";
import { PLAYBOOK_QUEST } from "~~/utils/quests/playbookQuest";
import { useOracleDescription } from "~~/utils/swapMarkets";
import { findTerm } from "~~/utils/trade/rateGroups";

/** A rate's chip: "Aave USDC", "Morpho USDC", from the oracle's own description (the protocol's source of truth). */
const RateLabel = ({ group }: { group: TradeRateGroup }) => {
  const { targetNetwork } = useTargetNetwork();
  const { description } = useOracleDescription(group.referenceRateOracle, targetNetwork.id);
  const protocol = protocolFromDescription(description as string | undefined);
  return (
    <>
      {protocol ? `${protocol.label} ` : ""}
      {group.symbol}
    </>
  );
};

/** A sheet's starting point: the rate (its catalogue key) and the side's market id, as the section's card showed. */
export interface SwapPreset {
  groupKey: string;
  marketId: string;
}

/** The swaps of one term, from the /get-started catalogue: a rate picker, then the market page's own order widget. */
const TermSwap = ({
  termDays,
  preset,
  onBought,
  busy,
  onBusyChange,
}: {
  termDays: number;
  preset?: SwapPreset;
  onBought: (swapId?: string) => void;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
}) => {
  const { status, groups, retry } = useTradeCatalogue();
  const offers = useMemo(
    () =>
      groups.flatMap(group => (findTerm(group, termDays) ? [{ group, pair: findTerm(group, termDays)!.pair }] : [])),
    [groups, termDays],
  );
  const [groupKey, setGroupKey] = useState<string | undefined>(preset?.groupKey);
  const offer = offers.find(o => o.group.key === groupKey) ?? offers[0];
  const [sideId, setSideId] = useState<string | undefined>(preset?.marketId);
  // Gone mid-trade (the chain gate took it away), the widget can't report its approval or buy settling: let the
  // sheet close rather than stay locked.
  useEffect(() => () => onBusyChange(false), [onBusyChange]);

  if (status === "loading") return <LoadingState />;
  if (status === "error")
    return (
      <EmptyState title="Couldn't load the markets" subtitle="Check your connection and try again.">
        <button type="button" className="btn btn-primary" onClick={retry}>
          Try again
        </button>
      </EmptyState>
    );
  if (!offer) return <EmptyState title={`No ${termDays}-day swaps open right now`} />;

  const { pair } = offer;
  const marketId = sideId === pair.shortRateMarketId ? pair.shortRateMarketId : pair.longRateMarketId;
  const market = marketId === pair.shortRateMarketId ? pair.shortRateMarket : pair.longRateMarket;

  return (
    <div className="flex flex-col gap-5 pt-2">
      {offers.length > 1 && (
        <TermSegmentedControl
          ariaLabel="Rate"
          options={offers.map(o => ({ value: o.group.key, label: <RateLabel group={o.group} /> }))}
          value={offer.group.key}
          onChange={key => {
            // Switching rate remounts the order widget: never while its approval or buy is in flight.
            if (busy) return;
            setGroupKey(key);
            setSideId(undefined);
          }}
        />
      )}
      {/* MarketDirectionSelector reads the URL's search params, so it needs a Suspense boundary on a static page. */}
      <Suspense fallback={<LoadingState />}>
        <OrderWidget
          key={marketId}
          market={market}
          marketId={marketId}
          markets={[pair.longRateMarket, pair.shortRateMarket]}
          marketIds={[pair.longRateMarketId, pair.shortRateMarketId]}
          // Switching side remounts the order widget too: never while its approval or buy is in flight.
          onSelectSide={id => {
            if (!busy) setSideId(id);
          }}
          onTransactionSuccess={onBought}
          onBusyChange={onBusyChange}
          variant="predict"
        />
      </Suspense>
    </div>
  );
};

/**
 * A 30, 60 or 90-day swap from the quest dashboard: the same order widget (quote, slippage, approval, buySwap) as
 * the market pages and the Predict modal, on the quest's swap chain.
 */
export const QuestSwapSheet = ({
  open,
  onClose,
  termDays,
  preset,
  onBought,
}: {
  open: boolean;
  onClose: () => void;
  termDays: number;
  /** Open on this rate and side (the section card's pick); the first rate's Up otherwise. */
  preset?: SwapPreset;
  /** Fired once the buy is mined (the new swap's id when the receipt had it). */
  onBought: (swapId?: string) => void;
}) => {
  // While an approval or buy is in flight the sheet can't be dismissed: reopening it would allow a second one.
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) setBusy(false);
  }, [open]);
  return (
    <BottomSheet
      open={open}
      onClose={() => !busy && onClose()}
      title={`${termDays}-day swap`}
      size="adaptive"
      desktopMaxWidth="lg:max-w-lg"
      dismissible={!busy}
    >
      <QuestChainGate chainId={PLAYBOOK_QUEST.chainId}>
        <TermSwap
          key={`${termDays}-${preset?.marketId ?? ""}`}
          termDays={termDays}
          preset={preset}
          onBought={onBought}
          busy={busy}
          onBusyChange={setBusy}
        />
      </QuestChainGate>
    </BottomSheet>
  );
};
