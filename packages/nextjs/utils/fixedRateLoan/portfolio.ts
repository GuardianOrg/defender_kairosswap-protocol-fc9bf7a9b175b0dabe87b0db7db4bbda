/**
 * Portfolio pairing: each Aave V3 debt the user holds in a hedgeable asset, next to the Kairos BUY_FIXED swaps
 * (open, on a market tracking that asset's Aave borrow index) that fix it. Pairing is by rate source + asset —
 * never by which contract opened the swap — so a hedge bought on /fix-rate counts the same as one opened by the
 * loan router (which is only used for a badge).
 */
import { useEffect, useMemo } from "react";
import { AaveReserveView, useAaveSnapshot } from "../aave/hooks";
import { hedgeCoverage, protectionBand } from "../aave/math";
import { LoanMarket, getFixedRateLoanRouter, useLoanMarkets } from "./markets";
import type { Address } from "viem";
import { SwapEntity, useSwaps } from "~~/hooks/useIndexer";
import { useGlobalState } from "~~/services/store/store";
import { indexerChainName } from "~~/utils/scaffold-eth";
import type { ChainWithAttributes } from "~~/utils/scaffold-eth";
import { MarketData, useAllMarketsView } from "~~/utils/swapMarkets";

export interface PairedSwap {
  swap: SwapEntity;
  market: MarketData | undefined;
  notional: bigint;
  swapRateWad: bigint;
  expiry: number;
  viaRouter: boolean;
  band: { capWad: bigint; floorWad: bigint } | undefined;
}

export interface FixedRateLoanView {
  borrowAsset: Address;
  symbol: string;
  referenceOracle: Address;
  /** The live market set for new hedges; undefined when no term is offered now (Lock rate unavailable). */
  loanMarket: LoanMarket | undefined;
  reserve: AaveReserveView | undefined;
  debt: bigint;
  variableBorrowRateRay: bigint;
  /** Open, unexpired hedges. */
  active: PairedSwap[];
  /** Past expiry but not yet settled — settle to release the collateral. */
  awaitingSettlement: PairedSwap[];
  /** Most recent hedge that ended (expired / exited / liquidated), for the "now variable" notice. */
  lastEnded: PairedSwap | undefined;
  coverage: ReturnType<typeof hedgeCoverage>;
}

const SWAP_REFRESH_MS = 30_000;

const toPaired = (swap: SwapEntity, market: MarketData | undefined, router: string | undefined): PairedSwap => {
  const notional = BigInt(swap.notionalAmount);
  const swapRateWad = BigInt(swap.swapRate);
  const expiry = swap.entryTimestamp + swap.swapTerm;
  const band = market
    ? protectionBand({
        swapRateWad,
        buyerCollateral: BigInt(swap.buyerCollateral),
        poolBacking: BigInt(swap.poolCollateralBacking),
        notional,
        termSeconds: swap.swapTerm,
        liquidationIncentiveWad: market.liquidationIncentive,
      })
    : undefined;
  return {
    swap,
    market,
    notional,
    swapRateWad,
    expiry,
    viaRouter: !!router && swap.caller?.toLowerCase() === router.toLowerCase(),
    band,
  };
};

export const useFixedRateLoans = ({
  user,
  targetNetwork,
}: {
  user: Address | undefined;
  targetNetwork: ChainWithAttributes;
}) => {
  const chainId = targetNetwork.id;
  const chain = indexerChainName(targetNetwork);
  const router = getFixedRateLoanRouter(chainId);
  const { markets, borrowIndexes, isLoading: marketsLoading } = useLoanMarkets(chainId);
  const borrowAssets = useMemo(() => borrowIndexes.map(b => b.borrowAsset), [borrowIndexes]);
  const snapshot = useAaveSnapshot({ chainId, user, assets: borrowAssets });

  // Open hedges are fetched on their own, every page: coverage (and so whether Lock rate is offered) must see every
  // open swap, not the indexer's default first page. The unfiltered first page only feeds "last ended".
  const {
    data: openSwapsData,
    isLoading: openLoading,
    refetch: refetchOpen,
  } = useSwaps({ chain, buyer: user, status: "open", allPages: true });
  const { data: swapsData, isLoading: swapsLoading, refetch: refetchAll } = useSwaps({ chain, buyer: user });

  // useSwaps only fetches on mount / filter change: poll so a hedge liquidated, exited or settled while the tab is
  // open stops counting as coverage (and leaves the settle list).
  useEffect(() => {
    if (!user) return;
    const id = setInterval(() => {
      refetchOpen();
      refetchAll();
    }, SWAP_REFRESH_MS);
    return () => clearInterval(id);
  }, [user, refetchOpen, refetchAll]);
  // Every market, terminated or delisted included: a hedge opened before a market was retired still fixes the
  // loan and still needs settling, so pairing must not inherit the discovery surface's filters.
  const { marketsData: allMarkets, marketIds: allMarketIds } = useAllMarketsView(0, 1000, false);
  const optimisticSwaps = useGlobalState(s => s.optimisticSwaps);

  const loans = useMemo<FixedRateLoanView[]>(() => {
    if (!user) return [];
    const indexed = [...(swapsData?.items ?? []), ...(openSwapsData?.items ?? [])];
    const byId = new Map<string, SwapEntity>();
    for (const s of optimisticSwaps) {
      if (s.chain === chain && s.buyer.toLowerCase() === user.toLowerCase()) byId.set(s.swapId.toLowerCase(), s);
    }
    for (const s of indexed) byId.set(s.swapId.toLowerCase(), s); // indexer wins
    const swaps = Array.from(byId.values()).filter(s => Number(s.rateType) === 0);
    const now = Math.floor(Date.now() / 1000);

    // One entry per Aave borrow index — independent of which markets are offered now — so an existing debt and its
    // hedges survive the retirement of the last market for that asset.
    return borrowIndexes
      .map(index => {
        const oracle = index.referenceOracle.toLowerCase();
        const asset = index.borrowAsset.toLowerCase();
        const loanMarket = markets.find(m => m.referenceOracle.toLowerCase() === oracle);
        // A hedge must track this index AND settle in the borrowed token: createMarket is permissionless, so a
        // market on the same oracle can settle in something else, and its notional is not this debt's.
        const marketById = new Map<string, MarketData>();
        (allMarkets ?? []).forEach((m, i) => {
          const id = allMarketIds?.[i];
          if (
            id &&
            m &&
            m.rateType === 0 &&
            m.referenceRateOracle.toLowerCase() === oracle &&
            m.swapToken.toLowerCase() === asset
          ) {
            marketById.set(id.toLowerCase(), m);
          }
        });
        loanMarket?.group.options.forEach(o => marketById.set(o.marketId.toLowerCase(), o.market));
        const mine = swaps
          .filter(s => marketById.has(s.marketId.toLowerCase()))
          .map(s => toPaired(s, marketById.get(s.marketId.toLowerCase()), router));
        const open = mine.filter(p => p.swap.status === "open");
        const active = open.filter(p => p.expiry > now);
        const awaitingSettlement = open.filter(p => p.expiry <= now);
        const ended = mine
          .filter(p => p.swap.status !== "open")
          .sort((a, b) => (b.swap.closedTimestamp ?? b.expiry) - (a.swap.closedTimestamp ?? a.expiry));
        const reserve = snapshot.reserves.get(asset);
        const debt = reserve?.user?.variableDebt ?? 0n;
        return {
          borrowAsset: index.borrowAsset,
          symbol: index.symbol ?? "",
          referenceOracle: index.referenceOracle,
          loanMarket,
          reserve,
          debt,
          variableBorrowRateRay: reserve?.variableBorrowRateRay ?? 0n,
          active,
          awaitingSettlement,
          lastEnded: ended[0],
          coverage: hedgeCoverage(
            debt,
            active.map(p => ({ notional: p.notional, swapRateWad: p.swapRateWad, expiry: p.expiry })),
          ),
        };
      })
      .filter(l => l.debt > 0n || l.active.length > 0 || l.awaitingSettlement.length > 0);
  }, [
    user,
    swapsData,
    openSwapsData,
    allMarkets,
    allMarketIds,
    optimisticSwaps,
    chain,
    borrowIndexes,
    markets,
    router,
    snapshot.reserves,
  ]);

  return {
    loans,
    account: snapshot.account,
    aave: snapshot.deployment,
    hasLoanMarkets: borrowIndexes.length > 0,
    isLoading: marketsLoading || snapshot.isLoading || swapsLoading || openLoading,
    refetch: () => {
      snapshot.refetch();
      refetchOpen();
      refetchAll();
    },
  };
};
