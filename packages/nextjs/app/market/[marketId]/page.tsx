"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import Image from "next/image";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import type { NextPage } from "next";
import { useAccount, usePublicClient } from "wagmi";
import { ChevronLeftIcon } from "@heroicons/react/24/outline";
import ClaimPaymentsWidget from "~~/components/ClaimPaymentsWidget";
import InfoTip from "~~/components/InfoTip";
import LpPositionsTable from "~~/components/LpPositionsTable";
import LpTransactionsTable from "~~/components/LpTransactionsTable";
import { LiquidityActivityTable, SwapActivityTable } from "~~/components/MarketActivityTable";
import MarketMeta from "~~/components/MarketMeta";
import { NetworkInfo } from "~~/components/NetworkInfo";
import OrderWidget from "~~/components/OrderWidget";
import PositionsTableWidget from "~~/components/PositionsTableWidget";
import RateChartWidget from "~~/components/RateChartWidget";
import SharePriceChartWidget from "~~/components/SharePriceChartWidget";
import SupplyLiquidityWidget from "~~/components/SupplyLiquidityWidget";
import UnknownMarketBanner from "~~/components/UnknownMarketBanner";
import UnknownMarketModal, { unknownMarketAckKey } from "~~/components/UnknownMarketModal";
import { MarketSwapBubbles } from "~~/components/fx/MarketSwapBubbles";
import OnboardingTour, { OnboardingGuideButton } from "~~/components/onboarding/OnboardingTour";
import { EmptyState } from "~~/components/ui/EmptyState";
import { CardListSkeleton, PanelSkeleton, TableSkeleton } from "~~/components/ui/Skeletons";
import { useOracleDescriptionsContext } from "~~/contexts/OracleDescriptionsContext";
import deployedContracts from "~~/contracts/deployedContracts";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useAnimatedNumber } from "~~/hooks/useAnimatedNumber";
import { useChainUrlSync } from "~~/hooks/useChainUrl";
import { useSwaps } from "~~/hooks/useIndexer";
import { useLpPositions } from "~~/hooks/useLpPositions";
import { usePoolUtilization } from "~~/hooks/usePoolUtilization";
import { usePositionsData } from "~~/hooks/usePositionsData";
import { useGlobalState } from "~~/services/store/store";
import { currentThemeName } from "~~/styles/theme";
import { marketLabel, setAnalyticsContext, useAnalyticsStarted, useMarketViewed } from "~~/utils/analytics";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { useMarketWhitelist } from "~~/utils/marketWhitelist";
import { MARKET_TOUR, marketFirstSwapSeries } from "~~/utils/onboarding/marketFirstSwap";
import { marketSupplyLiquiditySeries } from "~~/utils/onboarding/marketSupplyLiquidity";
import { tourAnchor } from "~~/utils/onboarding/types";
import { indexerChainName } from "~~/utils/scaffold-eth";
import {
  MarketData,
  formatTokenAmount, // useSwapTermRealizedVolatility,
  formatValue,
  processSwapMap,
  useAllMarketIds,
  useAllMarketsData,
  useAvailableLiquidity,
  useBaseSwapRate,
  useCurrentReferenceRate,
  useRawMarketData,
  useRiskPremium,
  useTokenDecimals,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

// Market Title Widget: identifies the current market (icon + oracle description).
const MarketTitleWidget: React.FC<{ oracleDescription: string }> = ({ oracleDescription }) => {
  // MARKET_IMAGES is keyed lowercase; guard the loading/placeholder strings
  // (mirrors getFirstWord in MarketsTable).
  const firstWord =
    oracleDescription && oracleDescription !== "Loading..." && oracleDescription !== "Oracle"
      ? oracleDescription.split(" ")[0]?.toLowerCase()
      : undefined;
  const imagePath = firstWord ? MARKET_IMAGES[firstWord] : null;

  return (
    <div className="flex items-center gap-3 min-w-0">
      {imagePath && (
        <Image
          src={imagePath}
          alt={firstWord || ""}
          width={32}
          height={32}
          className="rounded shrink-0"
          onError={e => {
            e.currentTarget.style.display = "none";
          }}
        />
      )}
      <h2 className="market-header-widget__title break-words lg:truncate">{oracleDescription}</h2>
    </div>
  );
};

// Market Metadata Widget Component
const MarketMetadataWidget: React.FC<{
  market: MarketData;
  marketId: string;
  correspondingMarketId?: string;
  view: "buy" | "earn";
}> = ({ market, marketId, correspondingMarketId, view }) => {
  const { targetNetwork } = useTargetNetwork();

  // Realized volatility tile is hidden until we have a DB-backed historical_swap_rates source.
  // const { volatilityFormatted, isLoading: volatilityLoading } = useSwapTermRealizedVolatility(
  //   marketId,
  //   Number(targetNetwork.id),
  //   market.swapTerm,
  // );

  // Convention-agnostic current rate: about the last minute's index growth for cumulative oracles.
  const { referenceRateWad, isLoading: referenceRateLoading } = useCurrentReferenceRate(marketId);

  // Get base swap rate (for available liquidity calculation)
  const { baseRate: baseRateRaw, isLoading: baseRateLoading } = useBaseSwapRate(correspondingMarketId);

  // Use the correct rate based on market type:
  // - rateType === 0 (fixed): use referenceRateWad
  // - rateType === 1 (variable): use baseRateRaw
  // Handle baseRate being an array (extract first element if it is)
  const baseRateValue = Array.isArray(baseRateRaw) ? baseRateRaw[0] : baseRateRaw;
  const rateForLiquidity = market.rateType === 0 ? referenceRateWad : baseRateValue;

  // Rate display: the risk premium always lands on the FIXED leg — added when the buyer pays it
  // (BUY_FIXED folds it into swapRate at open, SwapCore.buySwap), subtracted when they receive it
  // (BUY_FLOATING). The contract instead adds it to the floating leg at settlement
  // (Utils._calculatePayments), but both legs share notional and term, so
  // Fixed − (Variable + Premium) ≡ (Fixed − Premium) − Variable — same net, and it leaves the
  // variable leg as the bare underlying rate. utilFee is excluded from both (trade-size-dependent).
  const buyerPaysFixed = market.rateType === 0;
  const {
    riskPremiumWad,
    oracleInvalid: riskPremiumInvalid,
    isLoading: riskPremiumLoading,
  } = useRiskPremium(market.riskPremiumOracle, Number(targetNetwork.id));
  const fixedRateWad =
    typeof baseRateValue === "bigint" ? baseRateValue + (buyerPaysFixed ? riskPremiumWad : -riskPremiumWad) : undefined;
  const fixedRateDecimal = fixedRateWad !== undefined ? Number(fixedRateWad) / 1e18 : null;
  const variableRateWad = referenceRateWad;
  const variableRateDecimal = variableRateWad !== undefined ? Number(variableRateWad) / 1e18 : null;

  // Swap token symbol + decimals — read from the ERC20 contract.
  const { symbol: swapTokenSymbol, isLoading: swapTokenSymbolLoading } = useTokenSymbol(market.swapToken);
  const { data: swapTokenDecimalsRaw } = useTokenDecimals(market.swapToken, Number(targetNetwork.id));
  const swapTokenDecimals = Array.isArray(swapTokenDecimalsRaw)
    ? Number(swapTokenDecimalsRaw[0])
    : Number(swapTokenDecimalsRaw);

  const analyticsStarted = useAnalyticsStarted();

  // The Buy/Supply tab changes only ?view=, which the root's per-pathname Page Viewed never sees, so
  // the page keeps product_line in step itself. Declared before Market Viewed, so the context is updated
  // first.
  useEffect(() => {
    if (analyticsStarted) setAnalyticsContext({ product_line: view === "earn" ? "earn" : "markets" });
  }, [analyticsStarted, view]);

  // Market Viewed lives here because this widget already resolves the token symbol. Scoped by the
  // Buy/Supply tab, so a switch (query-only router.replace) sends it again under the other product line;
  // the Fixed/Floating side is another market.
  useMarketViewed(marketLabel(swapTokenSymbol, market.swapTerm, market.rateType), view);

  const { availableLiquidity } = useAvailableLiquidity(
    marketId,
    rateForLiquidity,
    market.swapTerm,
    market.leverageMultiplier,
  );

  const { utilization, isLoading: utilizationLoading } = usePoolUtilization(marketId);

  // Rates tween between values on market/oracle updates (state transition,
  // instant under prefers-reduced-motion). Formatted strings render as-is.
  const animatedVariableRate = useAnimatedNumber(variableRateDecimal);
  const animatedFixedRate = useAnimatedNumber(fixedRateDecimal);

  const formatRate = (rate: number | null, loading: boolean) => {
    if (loading) return "...";
    if (rate === null) return "N/A";
    return new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(rate);
  };

  // A configured premium oracle reporting isValid=false makes the premium-bearing rate unknown
  // (and buys revert E605 meanwhile), so that leg reads N/A rather than quoting a premium-free
  // rate nobody could trade at. The premium now always rides the FIXED leg, so the N/A follows it
  // there — the pay leg on BUY_FIXED, the receive leg on BUY_FLOATING.
  const fixedValue = riskPremiumInvalid ? "N/A" : formatRate(animatedFixedRate, baseRateLoading || riskPremiumLoading);
  const variableValue = formatRate(animatedVariableRate, referenceRateLoading);
  const payValue = buyerPaysFixed ? fixedValue : variableValue;
  const receiveValue = buyerPaysFixed ? variableValue : fixedValue;
  // A market with no premium oracle charges a real 0 — don't claim a premium it
  // doesn't have.
  const premiumNote = riskPremiumWad > 0n ? " plus the market's risk premium" : "";
  const netPremiumNote = riskPremiumWad > 0n ? ", net of the market's risk premium" : "";
  const payTip = " Excludes utilization fee (size-dependent).";
  const fixedTip = buyerPaysFixed
    ? `Base fixed rate${premiumNote}.${payTip}`
    : `Fixed rate the buyer receives${netPremiumNote}.${payTip}`;
  const variableTip = "This is the current floating rate.";

  return (
    <div className="market-metrics" {...tourAnchor(MARKET_TOUR.metrics)}>
      <div className="market-metric market-metric--pay">
        <div className="market-metric__value">{payValue}</div>
        <div className="market-metric__label">
          Pay {buyerPaysFixed ? "Fixed" : "Variable"} Rate
          <InfoTip width="w-64">{buyerPaysFixed ? fixedTip : variableTip}</InfoTip>
        </div>
      </div>
      <div className="market-metric">
        <div className="market-metric__value">{receiveValue}</div>
        <div className="market-metric__label">
          Receive {buyerPaysFixed ? "Variable" : "Fixed"} Rate
          <InfoTip width="w-64" align="right">
            {buyerPaysFixed ? variableTip : fixedTip}
          </InfoTip>
        </div>
      </div>
      <div className="market-metric">
        <div className="market-metric__value">{market ? formatValue("swapTerm", market.swapTerm) : "N/A"}</div>
        <div className="market-metric__label">Swap Term</div>
      </div>
      <div className="market-metric market-metric--token">
        <div className="market-metric__value flex items-center gap-2">
          <TokenBadge symbol={swapTokenSymbol} />
          {swapTokenSymbolLoading ? "..." : swapTokenSymbol || "N/A"}
        </div>
        <div className="market-metric__label">Collateral</div>
      </div>
      <div className="market-metric">
        <div className="market-metric__value">
          {availableLiquidity !== null
            ? formatTokenAmount(availableLiquidity, swapTokenDecimals, swapTokenSymbol)
            : "..."}
        </div>
        <div className="market-metric__label">Available Liquidity</div>
      </div>
      <div className="market-metric">
        {/* Same 2dp percent format as the rate tiles (the hook's utilizationFormatted is 1dp,
            kept for table consumers). */}
        <div className="market-metric__value">{utilizationLoading ? "..." : formatRate(utilization, false)}</div>
        <div className="market-metric__label">
          Utilization
          <InfoTip width="w-64" align="right">
            Percentage of the pool that is currently allocated to open swaps.
          </InfoTip>
        </div>
      </div>
    </div>
  );
};

// Token icon with monogram fallback: shows the mapped SVG when one exists in
// TOKEN_IMAGES, otherwise the symbol's first letter in a tinted circle.
const TokenBadge: React.FC<{ symbol?: string }> = ({ symbol }) => {
  const key = symbol?.toLowerCase();
  const imagePath = key ? TOKEN_IMAGES[key] : undefined;
  if (imagePath) {
    return <Image src={imagePath} alt={symbol || ""} width={22} height={22} className="rounded-full" />;
  }
  if (!symbol) return null;
  return <span className="market-metric__token-monogram">{symbol.charAt(0).toUpperCase()}</span>;
};

// Custom hook to check if user has expired unclaimed swaps (uses indexer)
const useExpiredUnclaimedSwaps = (marketId: string, marketSwapTerm?: bigint) => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [expiredUnclaimedSwapIds, setExpiredUnclaimedSwapIds] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  // Get swaps from indexer
  const { data: swapData, refetch: refetchSwaps } = useSwaps({
    chain: indexerChainName(targetNetwork),
    buyer: connectedAddress,
  });

  // Optimistically-stitched swaps from a just-mined buySwap tx. They carry a real
  // swapId (from the SwapCreated receipt log) so they can be read on-chain right
  // away, before the indexer catches up.
  const optimisticSwaps = useGlobalState(s => s.optimisticSwaps);

  // Filter swaps by marketId
  const marketSwapIds = useMemo(() => {
    if (!swapData?.items) return [];
    return swapData.items.filter(s => s.marketId === marketId).map(s => s.id);
  }, [swapData, marketId]);

  // Create swap items for PositionsTableWidget (filtered by this market). Merge in
  // optimistic swaps for this market so a fresh buy shows immediately; they drop
  // out once the indexer returns the same swapId.
  const swapItems = useMemo(() => {
    const indexerItems = (swapData?.items ?? []).filter(s => s.marketId === marketId);
    const indexedIds = new Set(indexerItems.map(s => s.swapId.toLowerCase()));
    const chain = indexerChainName(targetNetwork);
    const connectedLc = connectedAddress?.toLowerCase();
    const optimisticItems = connectedLc
      ? optimisticSwaps.filter(
          o =>
            o.chain === chain &&
            o.marketId.toLowerCase() === marketId.toLowerCase() &&
            o.buyer.toLowerCase() === connectedLc &&
            !indexedIds.has(o.swapId.toLowerCase()),
        )
      : [];
    return [
      ...indexerItems.map(s => ({ swapId: s.swapId, marketId: s.marketId })),
      ...optimisticItems.map(o => ({ swapId: o.swapId, marketId: o.marketId })),
    ];
  }, [swapData, marketId, optimisticSwaps, connectedAddress, targetNetwork]);

  // Same filtered set as `swapItems` but the full indexer entities — exposed so
  // the page can enrich on-chain-sourced positions with closure data (the
  // on-chain swap struct zeroes most fields after settlement; closure data only
  // exists in the SwapClosed event).
  const marketSwapEntities = useMemo(() => {
    if (!swapData?.items) return [];
    return swapData.items.filter(s => s.marketId === marketId);
  }, [swapData, marketId]);

  useEffect(() => {
    const checkExpiredUnclaimedSwaps = async () => {
      if (marketSwapIds.length === 0 || !publicClient || !targetNetwork?.id) {
        setExpiredUnclaimedSwapIds([]);
        return;
      }

      setIsLoading(true);
      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (deployedContracts as any)[chainId]?.SwapCore;
        if (!swapCore?.address || !swapCore?.abi) {
          setExpiredUnclaimedSwapIds([]);
          return;
        }

        // Get current block timestamp
        const block = await publicClient.getBlock();
        const currentBlockTimestamp = Number(block.timestamp);

        const expiredUnclaimed: string[] = [];

        // Read all swap positions in one Multicall3 request. Local hardhat has
        // no Multicall3 deployed, so it falls back to sequential reads.
        let rawSwaps: any[];
        if (targetNetwork.id === 31337) {
          rawSwaps = [];
          for (const swapId of marketSwapIds) {
            try {
              rawSwaps.push(
                await publicClient.readContract({
                  address: swapCore.address,
                  abi: swapCore.abi,
                  functionName: "swapPositions",
                  args: [swapId],
                }),
              );
            } catch (error) {
              console.error(`Error checking swap ${swapId}:`, error);
              rawSwaps.push(undefined);
            }
          }
        } else {
          const results = await publicClient.multicall({
            allowFailure: true,
            contracts: marketSwapIds.map(swapId => ({
              address: swapCore.address as `0x${string}`,
              abi: swapCore.abi,
              functionName: "swapPositions",
              args: [swapId as `0x${string}`],
            })),
          });
          rawSwaps = results.map(r => (r.status === "success" ? r.result : undefined));
        }

        marketSwapIds.forEach((swapId, i) => {
          const raw = rawSwaps[i];
          if (raw === undefined) return;

          const swap = processSwapMap(raw);
          if (swap) {
            swap.swapId = swapId;
            const entryTimestamp = Number(swap.entryTimestamp);
            const swapTerm = marketSwapTerm ? Number(marketSwapTerm) : 0;
            const expiryTimestamp = entryTimestamp + swapTerm;
            const isExpired = expiryTimestamp > 0 && currentBlockTimestamp > expiryTimestamp;
            if (isExpired && !swap.settled) {
              expiredUnclaimed.push(swapId);
            }
          }
        });
        setExpiredUnclaimedSwapIds(expiredUnclaimed);
      } catch (error) {
        console.error("Error checking expired unclaimed swaps:", error);
        setExpiredUnclaimedSwapIds([]);
      } finally {
        setIsLoading(false);
      }
    };

    checkExpiredUnclaimedSwaps();
  }, [marketSwapIds, publicClient, targetNetwork?.id, marketSwapTerm]);

  return {
    expiredUnclaimedSwapIds,
    hasExpiredUnclaimedSwaps: expiredUnclaimedSwapIds.length > 0,
    isLoading,
    swapItems,
    marketSwapEntities,
    refetchSwaps,
  };
};

const MarketDetail: NextPage = () => {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const theme = currentThemeName;
  const view: "buy" | "earn" = searchParams.get("view") === "earn" ? "earn" : "buy";
  const setView = (next: "buy" | "earn") => {
    const params = new URLSearchParams(searchParams.toString());
    if (next === "buy") params.delete("view");
    else params.set("view", next);
    const qs = params.toString();
    router.replace(qs ? `?${qs}` : "?", { scroll: false });
  };
  // Onboarding series for the current view (see the OnboardingTour mount at the bottom).
  const activeTourSeries = view === "earn" ? marketSupplyLiquiditySeries : marketFirstSwapSeries;
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { address: connectedAddress } = useAccount();

  // Bind ?chain= to the active network so market deep links resolve on the
  // chain they were shared from, not the deployment's default network.
  useChainUrlSync();
  const [isUnknownMarketModalOpen, setIsUnknownMarketModalOpen] = useState(false);

  const marketId = params.marketId as string;

  // Market/loading/error are derived straight from the query — no local mirror
  // state. Navigating between sibling markets (Fixed ⇄ Floating) re-keys the
  // query: a cached market renders immediately, an uncached one shows the
  // loader until data lands. A mirror-state + reset-effect pair here would race
  // on cached navigations (the reset effect fires after the sync effect in the
  // same commit and the sync deps never change again), sticking the skeleton.
  const {
    data: marketData,
    error: marketError,
    isLoading: isQueryLoading,
    isFetched,
    refetch: refetchMarket,
  } = useRawMarketData(marketId);
  // The markets() read only starts once SwapCore's deployment check resolves, so early renders see
  // an unstarted query with isLoading false. Treat "not settled yet" as loading while that check is
  // running or has found the contract — but once it settles without one (no SwapCore on this chain,
  // or the check itself failed), fall through to the error state and its Try again.
  const { data: swapCore, isLoading: isSwapCoreLoading } = useDeployedContractInfo({ contractName: "SwapCore" });
  const isLoading = isQueryLoading || (!isFetched && !marketError && (isSwapCoreLoading || !!swapCore));
  // Error-state retry. Tracked locally rather than via the query's isFetching, which also flips on
  // every block-watch refetch and would flicker the button.
  const [isRetrying, setIsRetrying] = useState(false);
  const retryMarket = () => {
    setIsRetrying(true);
    refetchMarket().finally(() => setIsRetrying(false));
  };
  const market = marketData?.exists ? marketData : null;
  const error = isLoading || market ? null : (marketError?.message ?? "Failed to load market data");

  // Use the oracle descriptions context
  const { descriptions, fetchDescription } = useOracleDescriptionsContext();
  const oracleDescription = market?.referenceRateOracle
    ? descriptions[market.referenceRateOracle]?.description || "Loading..."
    : "Loading...";

  // Whitelist gating. Off-list markets stay reachable via direct link, but
  // surface an "Unknown Market" modal (required acknowledgement once per tab
  // session) and a persistent red banner.
  const ackChainId = Number(targetNetwork.id);
  const { isWhitelisted } = useMarketWhitelist();
  const isUnknownMarket = !isWhitelisted(marketId);

  // Assigns (never only raises) the modal state from the CURRENT (chain, id) evaluation:
  // the first render runs against the store's seed network before useChainUrlSync /
  // useTargetNetwork settle on the market's chain, and a stale `true` from that pass
  // must not survive a stored ack — or a market that is allowlisted on the real chain.
  useEffect(() => {
    if (!marketId) return;
    if (!isUnknownMarket) {
      setIsUnknownMarketModalOpen(false);
      return;
    }
    try {
      const acked = sessionStorage.getItem(unknownMarketAckKey(ackChainId, marketId));
      setIsUnknownMarketModalOpen(!acked);
    } catch {
      setIsUnknownMarketModalOpen(true);
    }
  }, [isUnknownMarket, marketId, ackChainId]);

  // Fetch all market IDs and data. Intentionally NOT allowlist-filtered: this list is
  // never rendered — it only warms oracle descriptions and lets OrderWidget's
  // MarketDirectionSelector resolve the Fixed ⇄ Floating sibling (both sides of a pair
  // are allowlisted together; an off-list sibling lands behind the Unknown Market
  // modal + banner like any other direct link). The selector only pairs ids with
  // markets when the two arrays are the same length, so a dropped read disables the
  // sibling tab rather than routing to a mismatched id.
  const { data: allMarketIds } = useAllMarketIds();
  const memoizedMarketIds = useMemo(() => allMarketIds || [], [allMarketIds]);
  const { marketsData: allMarkets } = useAllMarketsData(memoizedMarketIds);

  const correspondingMarketId = market?.correspondingMarketId;

  // Fetch oracle descriptions for all active markets
  useEffect(() => {
    if (allMarkets && allMarketIds && publicClient) {
      const activeMarketsWithIds = allMarkets
        .map((market, index) => ({ market, marketId: allMarketIds[index] }))
        .filter(({ market }) => !market.terminated);

      activeMarketsWithIds.forEach(({ market: marketData }) => {
        if (marketData.referenceRateOracle) {
          fetchDescription(marketData.referenceRateOracle, publicClient);
        }
      });
    }
  }, [allMarkets, allMarketIds, publicClient, fetchDescription]);

  // Check if user has expired unclaimed swaps (only after market is loaded)
  const { hasExpiredUnclaimedSwaps, expiredUnclaimedSwapIds, swapItems, marketSwapEntities, refetchSwaps } =
    useExpiredUnclaimedSwaps(marketId, market?.swapTerm);

  // Create markets array for single market and fetch positions data
  const singleMarketArray = useMemo(() => {
    if (!market) return [];
    return [{ marketId, marketData: market }];
  }, [marketId, market]);

  const {
    positions,
    netAmounts,
    currentBlockTimestamp: positionsBlockTimestamp,
    isLoadingPositions,
    isLoadingNetAmounts,
    refetch: refetchPositions,
  } = usePositionsData(swapItems, singleMarketArray);

  // LP positions for this market only — scoping the viewLPPositions query to
  // [marketId] keeps other markets' LP rows off the earn-view table.
  const lpMarketIds = useMemo(() => [marketId], [marketId]);
  const { positions: lpPositions, isLoading: isLoadingLpPositions } = useLpPositions(connectedAddress, lpMarketIds);

  // Enrich on-chain-sourced positions with closure data from the indexer. The
  // on-chain swap struct zeroes its mutable fields (collateralBalance, etc.)
  // after `makePayment` runs, and never had the SwapClosed-emitted fields
  // (buyerCollateralReleased, floatingRate, closureType, etc.) — those live
  // only on the indexer row. Mirrors the construction in portfolio/page.tsx
  // so SwapDetailsPanel renders the same Settlement section here.
  const enrichedPositions = useMemo(() => {
    if (!marketSwapEntities.length || !positions.length) return positions;
    const byId = new Map(marketSwapEntities.map(s => [s.swapId.toLowerCase(), s]));
    return positions.map(p => {
      const entity = byId.get(p.swapId.toLowerCase());
      if (!entity || entity.status === "open") return p;
      return {
        ...p,
        swap: {
          ...p.swap,
          // Restore the entry deposit and bounty (both on-chain fields are
          // zeroed in Utils.settleSwap / liquidateSwap after release).
          collateralBalance: BigInt(entity.buyerCollateral || 0),
          liquidationBounty: BigInt(entity.liquidationBounty || 0),
          settled: true,
          isEarlyExit: entity.status === "earlyExit",
          liquidated: entity.status === "liquidated",
          // Closure fields from SwapClosed event.
          closureType: entity.closureType ?? undefined,
          buyerCollateralReleased: entity.buyerCollateralReleased ? BigInt(entity.buyerCollateralReleased) : undefined,
          lpCollateralReleased: entity.lpCollateralReleased ? BigInt(entity.lpCollateralReleased) : undefined,
          amountSettled: entity.amountSettled ? BigInt(entity.amountSettled) : undefined,
          floatingPayment: entity.floatingPayment ? BigInt(entity.floatingPayment) : undefined,
          fixedPayment: entity.fixedPayment ? BigInt(entity.fixedPayment) : undefined,
          earlyExitFee: entity.earlyExitFee ? BigInt(entity.earlyExitFee) : undefined,
          floatingRate: entity.floatingRate ? BigInt(entity.floatingRate) : undefined,
          // != null (not truthy): netSettlement can be a legitimate signed 0 (an even settlement) —
          // keep it as 0n rather than dropping it.
          netSettlement: entity.netSettlement != null ? BigInt(entity.netSettlement) : undefined,
          closedTimestamp: entity.closedTimestamp ?? undefined,
          protocolFee: BigInt(entity.protocolFee || 0),
          totalPaymentsMade: entity.totalPaymentsMade ? BigInt(entity.totalPaymentsMade) : undefined,
          netRecipient: entity.netRecipient ?? undefined,
        },
      };
    });
  }, [positions, marketSwapEntities]);

  // Refresh the positions pipeline after a mined tx. Order matters within a
  // round: refetchPositions clears usePositionsData's dedup key synchronously,
  // so the fresh swapData identity from refetchSwaps re-runs the on-chain
  // position read instead of deduping it — that read carries the flags that
  // move a just-closed swap out of "Open" and picks up a just-bought one.
  // For a fresh buy (createdSwapId set), retry with backoff until the indexer
  // returns that swap: the optimistic store entry renders the row immediately,
  // but a single refetch against a lagging indexer (or an RPC node that hasn't
  // seen the block yet) can miss the new position, and nothing else re-polls.
  const refreshPositions = useCallback(
    async (createdSwapId?: string) => {
      const retryDelaysMs = [0, 2_000, 5_000, 10_000, 20_000];
      for (const delayMs of retryDelaysMs) {
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        refetchPositions();
        const fresh = await refetchSwaps();
        if (!createdSwapId) return;
        if (fresh?.items?.some(s => s.swapId.toLowerCase() === createdSwapId.toLowerCase())) return;
      }
    },
    [refetchPositions, refetchSwaps],
  );

  // Convention-agnostic current reference rate via Views — works for both spot
  // and cumulative-index oracles. Powers the Variable Rate column in the
  // single-market positions widget below.
  const { referenceRateWad, isLoading: isLoadingReferenceRate } = useCurrentReferenceRate(marketId);
  const referenceRate = referenceRateWad ? Number(referenceRateWad) / 1e18 : null;
  const referenceRateRaw = referenceRateWad ? referenceRateWad.toString() : null;

  if (isLoading) {
    return (
      <div className="container mx-auto px-4 pt-2 pb-6">
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
          <div className="lg:col-span-3 space-y-6">
            <div className="card">
              <div className="card-body">
                <div className="skeleton h-7 w-64 mb-4" />
                <div className="flex flex-wrap gap-8">
                  {Array.from({ length: 6 }).map((_, i) => (
                    <div key={i}>
                      <div className="skeleton h-6 w-20 mb-2" />
                      <div className="skeleton h-3 w-16" />
                    </div>
                  ))}
                </div>
              </div>
            </div>
            <PanelSkeleton height="h-72" />
          </div>
          <div className="lg:col-span-1">
            <PanelSkeleton height="h-96" />
          </div>
        </div>
        <div className="mt-6">
          <TableSkeleton rows={4} cols={6} className="max-md:hidden" />
          <CardListSkeleton cards={2} className="md:hidden" />
        </div>
      </div>
    );
  }

  if (error || !market) {
    return (
      <div className="container mx-auto px-4 py-8">
        <EmptyState title="Error loading market" subtitle={error || "Market not found"}>
          {/* Primary first in the DOM (and on top on phones); row-reversed beside it from sm up. */}
          <div className="flex flex-col items-stretch gap-2 px-4 sm:flex-row-reverse sm:justify-center sm:px-0">
            <button className="btn btn-primary max-sm:h-[3.25rem]" onClick={retryMarket} disabled={isRetrying}>
              {isRetrying && <span className="loading loading-spinner loading-sm" aria-hidden="true" />}
              Try again
            </button>
            <button className="btn btn-ghost max-sm:h-11" onClick={() => router.push("/markets")}>
              Back to Markets
            </button>
          </div>
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="container mx-auto px-4 pt-2 pb-6">
      {isUnknownMarket && (
        <>
          <UnknownMarketBanner onOpenModal={() => setIsUnknownMarketModalOpen(true)} />
          <UnknownMarketModal
            isOpen={isUnknownMarketModalOpen}
            onClose={() => setIsUnknownMarketModalOpen(false)}
            chainId={ackChainId}
            marketId={marketId}
          />
        </>
      )}

      {/* Phones/tablets: an iOS navigation bar — back button on the 16px gutter (44px tall) and the
          onboarding Guide as the trailing item, so no help control floats over the sticky order bar.
          lg+ keeps the ghost button and the tour's own pill. */}
      <div className="mb-1 flex items-center justify-between lg:hidden">
        <button
          type="button"
          className="-ml-1.5 flex h-11 items-center gap-0.5 rounded-md pr-2 text-[17px] text-primary transition-opacity active:opacity-60 focus-visible:outline-2 focus-visible:outline-primary"
          onClick={() => router.push("/markets")}
        >
          <ChevronLeftIcon aria-hidden="true" className="h-6 w-6" strokeWidth={2.25} />
          Markets
        </button>
        <OnboardingGuideButton />
      </div>
      <button className="btn btn-ghost btn-sm gap-2 mb-2 max-lg:hidden" onClick={() => router.push("/markets")}>
        ← Back to Markets
      </button>

      {/* Main Grid Layout */}
      <div className="market-page grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        {/* Left Column - Market Info and Chart. Below lg it dissolves into the grid (contents) so
            the order form can sit straight under the market header on phones, reachable without
            scrolling past the chart. Tablets (md) put the order form and the chart side by side
            under a full-width header; lg+ keeps the two-column layout untouched. */}
        <div className="max-lg:contents lg:col-span-3 lg:space-y-6">
          {/* Top Row - Market Title and Metadata */}
          <div
            className={`market-header-widget market-header-widget--${theme} card max-lg:order-1 md:max-lg:col-span-2`}
            style={{ overflow: "visible" }}
            {...tourAnchor(MARKET_TOUR.header)}
          >
            <div className="card-body">
              <div className="flex flex-col gap-4">
                <MarketTitleWidget oracleDescription={oracleDescription} />
                <MarketMetadataWidget
                  market={market}
                  marketId={marketId}
                  correspondingMarketId={correspondingMarketId}
                  view={view}
                />
              </div>
            </div>
          </div>
          {/* Second Row - Rate Chart (buy) / Share Price History (earn) */}
          <div
            className="max-lg:order-4 md:max-lg:self-start"
            {...tourAnchor(view === "earn" ? MARKET_TOUR.sharePriceChart : MARKET_TOUR.rateChart)}
          >
            {view === "earn" ? (
              <SharePriceChartWidget marketId={marketId} marketDescription={oracleDescription} />
            ) : (
              <RateChartWidget marketId={marketId} marketDescription={oracleDescription} rateType={market.rateType} />
            )}
          </div>
          {hasExpiredUnclaimedSwaps && (
            <div className="max-lg:order-2 md:max-lg:col-span-2">
              <ClaimPaymentsWidget swapIds={expiredUnclaimedSwapIds} />
            </div>
          )}
        </div>

        {/* Right Column - Buy / Supply Liquidity tabs + matching widget */}
        <div className="max-lg:order-3 lg:col-span-1 space-y-3">
          <div role="tablist" className="tabs tabs-boxed w-full" {...tourAnchor(MARKET_TOUR.viewTabs)}>
            <button
              role="tab"
              className={`tab flex-1 justify-center whitespace-nowrap ${view === "buy" ? "tab-active" : ""}`}
              onClick={() => setView("buy")}
              aria-selected={view === "buy"}
            >
              Buy Swaps
            </button>
            <button
              role="tab"
              className={`tab flex-1 justify-center whitespace-nowrap ${view === "earn" ? "tab-active" : ""}`}
              onClick={() => setView("earn")}
              aria-selected={view === "earn"}
            >
              Supply Liquidity
            </button>
          </div>
          {view === "earn" ? (
            <SupplyLiquidityWidget market={market} marketId={marketId} />
          ) : (
            <OrderWidget
              market={market}
              marketId={marketId}
              markets={allMarkets}
              marketIds={allMarketIds}
              onTransactionSuccess={refreshPositions}
            />
          )}
        </div>
      </div>

      {/* Full Width Row - Swap Positions (buy) / LP Positions (earn) */}
      <div className="mt-6" {...tourAnchor(view === "earn" ? MARKET_TOUR.lpPositions : MARKET_TOUR.positions)}>
        {view === "earn" ? (
          <div className="space-y-6">
            <LpPositionsTable
              positions={lpPositions}
              isLoading={isLoadingLpPositions}
              account={connectedAddress}
              title="LP Positions"
              emptyMessage="No LP position in this market yet. Supply liquidity to get started."
            />
            <LpTransactionsTable account={connectedAddress} marketId={marketId} />
          </div>
        ) : (
          <PositionsTableWidget
            markets={singleMarketArray}
            positions={enrichedPositions}
            netAmounts={netAmounts}
            referenceRate={referenceRate}
            referenceRateRaw={referenceRateRaw}
            currentBlockTimestamp={positionsBlockTimestamp}
            isLoadingPositions={isLoadingPositions}
            isLoadingNetAmounts={isLoadingNetAmounts}
            isLoadingReferenceRate={isLoadingReferenceRate}
            onTransactionSuccess={refreshPositions}
          />
        )}
      </div>

      {/* Market-wide transaction activity — swap purchases (buy) / LP flows (earn) */}
      <div className="mt-6">
        {view === "earn" ? (
          <LiquidityActivityTable marketId={marketId} token={market.swapToken} />
        ) : (
          <SwapActivityTable marketId={marketId} token={market.swapToken} />
        )}
        {/* Live bubbles when someone else opens a swap here (drawn by the app-level FxLayer). */}
        <MarketSwapBubbles marketId={marketId} token={market.swapToken} />
      </div>

      {/* Market Meta Placeholder (to be filled next) */}
      <div className="mt-6">
        <MarketMeta market={market} marketId={marketId} />
      </div>

      <NetworkInfo className="meta-strip mt-8">
        <div>Market ID: {marketId}</div>
      </NetworkInfo>

      {/* First-visit onboarding + the sticky help pill that replaces it once closed. Each view has
          its own series (buying a swap / supplying liquidity), seen-state tracked separately, so
          the supply guide auto-opens the first time the user lands on the Supply Liquidity tab
          even after finishing the buy guide. Keyed on the series so switching views remounts the
          tour: fresh step state and a fresh first-visit check for the new series. The page is
          inert while a tour is open, so the view cannot change under a running tour. No auto-open
          on an off-list market: the Unknown Market modal owns that first impression (gating on
          isUnknownMarket rather than only the modal flag, which is assigned in an effect one tick
          later, keeps the two from ever stacking). The pill still offers the guide. */}
      <OnboardingTour
        key={activeTourSeries.id}
        series={activeTourSeries}
        autoOpen={!isUnknownMarket && !isUnknownMarketModalOpen}
      />
    </div>
  );
};

export default MarketDetail;
