"use client";

import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import type { NextPage } from "next";
import { useAccount } from "wagmi";
import { usePublicClient } from "wagmi";
import { InformationCircleIcon, WalletIcon } from "@heroicons/react/24/outline";
import { ConnectGate } from "~~/components/ConnectGate";
import { KlaimModal } from "~~/components/KlaimModal";
import LpExposureWidget from "~~/components/LpExposureWidget";
import LpPortfolioChartWidget from "~~/components/LpPortfolioChartWidget";
import LpTransactionsTable from "~~/components/LpTransactionsTable";
import Modal from "~~/components/Modal";
import PositionsTableWidget from "~~/components/PositionsTableWidget";
import { QuestPrizeBanner, QuestPrizeModal } from "~~/components/QuestPrizeModal";
import ReferralWidget from "~~/components/ReferralWidget";
import { ReturnOnCapitalCell } from "~~/components/ReturnOnCapitalCell";
import SupplyLiquidityWidget from "~~/components/SupplyLiquidityWidget";
import { BETS_TAB_ENABLED, BetsTab } from "~~/components/portfolio/BetsTab";
import { ClaimFundsCard } from "~~/components/portfolio/ClaimFundsCard";
import { FixedRateLoansTab } from "~~/components/portfolio/FixedRateLoansTab";
import { KrystalShowcase } from "~~/components/portfolio/KrystalShowcase";
import { MetricsCard, formatUsdAggregate } from "~~/components/portfolio/MetricsCard";
import { OrderBookTrades } from "~~/components/portfolio/OrderBookTrades";
import { EmptyState } from "~~/components/ui/EmptyState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { CardListSkeleton, PanelSkeleton, StatGridSkeleton, TableSkeleton } from "~~/components/ui/Skeletons";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldReadContract, useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketHref } from "~~/hooks/useChainUrl";
import {
  type LpCapitalFlow,
  useLpCapitalFlows,
  useSwaps,
  useTokenPricesUsd,
  useWrappedSwaps,
} from "~~/hooks/useIndexer";
// import ClaimPaymentsWidget from "~~/components/ClaimPaymentsWidget";
import { useKlaimPrompt } from "~~/hooks/useKlaimPrompt";
import { useKrystalsData } from "~~/hooks/useKrystalsData";
import { useLpPositions } from "~~/hooks/useLpPositions";
import { useOpenBetCount } from "~~/hooks/useOpenBetCount";
import { useQuestPrizePrompt } from "~~/hooks/useQuestPrizes";
import { useGlobalState } from "~~/services/store/store";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { swapEntityToPosition } from "~~/utils/swapEntity";
import {
  MarketData,
  formatSwapTerm,
  formatTokenAmount,
  processMarketData,
  useTokenDecimals,
  useTokenSymbol,
  useUserTotalCollateral,
} from "~~/utils/swapMarkets";

const USDC_BASE = process.env.NEXT_PUBLIC_USDC_BASE_ADDRESS;
const KRYSTALS_DOCS_URL = "https://docs.kairosswap.com/kairos-quests/time-krystals";
const holdersFormat = new Intl.NumberFormat("en-US");
/** Whole Krystals, so the live estimate visibly ticks. */
const krystalsAccruingFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

type PortfolioTab = "trade" | "predict" | "lp" | "loans" | "bets";

/** Below lg, the segmented control's columns and width for its number of segments. */
const SEGMENT_GRID: Record<number, string> = {
  2: "grid-cols-2 sm:w-72",
  3: "grid-cols-3 sm:w-96",
  4: "grid-cols-4 sm:w-[32rem]",
};

/** The segments below lg, where Loans has none. */
const MOBILE_TABS: readonly (readonly [PortfolioTab, string])[] = [
  ["trade", "Hedge"],
  ...(ORDER_BOOK_ENABLED ? ([["predict", "Predict"]] as const) : []),
  ["lp", "LP"],
  ...(BETS_TAB_ENABLED ? ([["bets", "Bets"]] as const) : []),
];

const PortfolioInner = () => {
  const params = useParams();
  const address = params.address;
  const { address: connectedAddress } = useAccount();
  const currentAddress = (address as `0x${string}`) || connectedAddress;
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  // Tab selection lives in the URL (`?view=lp`) so the LP view is directly
  // linkable — same pattern as the market page's buy/earn switch.
  const router = useRouter();
  const searchParams = useSearchParams();
  const view = searchParams.get("view");
  const activeTab: PortfolioTab =
    view === "lp" ||
    view === "loans" ||
    (view === "predict" && ORDER_BOOK_ENABLED) ||
    (view === "bets" && BETS_TAB_ENABLED)
      ? view
      : "trade";
  const setActiveTab = useCallback(
    (next: PortfolioTab) => {
      const nextParams = new URLSearchParams(searchParams.toString());
      if (next === "trade") nextParams.delete("view");
      else nextParams.set("view", next);
      const qs = nextParams.toString();
      router.replace(qs ? `?${qs}` : "?", { scroll: false });
    },
    [router, searchParams],
  );

  // Honor the /portfolio#lp anchor by canonicalizing it into ?view=lp on mount.
  useEffect(() => {
    if (window.location.hash.toLowerCase() === "#lp") setActiveTab("lp");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [lpPositions, setLpPositions] = useState<Array<{ value: bigint; [key: string]: any }>>([]);

  // Open rate bets, for the Bets tab's count.
  const { count: openBetCount } = useOpenBetCount();

  // Get Krystals data
  const krystalsData = useKrystalsData({ address: currentAddress as `0x${string}` | undefined });
  const isOwnWallet = !!connectedAddress && currentAddress?.toLowerCase() === connectedAddress.toLowerCase();
  // A Horizon Quest winner's sheet, own wallet only; it comes before the Krystals prompt.
  const questPrize = useQuestPrizePrompt(isOwnWallet ? connectedAddress : undefined);
  // Opens by itself, once per session, when your own wallet has a big claim waiting (see useKlaimPrompt).
  const klaimPrompt = useKlaimPrompt(
    isOwnWallet ? connectedAddress : undefined,
    krystalsData.klaimableNumeric,
    krystalsData.hasKlaimable,
  );

  // Fetch current block timestamp from the blockchain (same as PositionsTableWidget)
  const [currentBlockTimestamp, setCurrentBlockTimestamp] = useState<number | null>(null);

  // Get MockERC20 contract address dynamically from deployed contracts
  // const { data: mockERC20Info } = useDeployedContractInfo("MockERC20");
  const swapToken = USDC_BASE;

  // Debug log to verify swap token address
  // console.log("[Portfolio] MockERC20 info:", mockERC20Info);
  console.log("[Portfolio] Swap token address:", swapToken);

  // Get user's total collateral for the swap token
  const { totalBuyerCollateral, isLoading: isLoadingCollateral } = useUserTotalCollateral(currentAddress, swapToken);

  // Debug log to verify buyer collateral balance
  console.log("[Portfolio] Buyer collateral balance:", totalBuyerCollateral);
  console.log("[Portfolio] Is loading collateral:", isLoadingCollateral);

  // Get user's swap positions from indexer (unified swaps entity)
  const {
    data: swapsData,
    isLoading: isLoadingSwaps,
    refetch: refetchSwaps,
  } = useSwaps({
    chain: indexerChainName(targetNetwork),
    buyer: currentAddress,
  });

  // Swaps this address holds as wrapper NFTs (see userSwapPositions).
  const {
    data: wrappedSwaps,
    isLoading: isLoadingWrappedSwaps,
    refetch: refetchWrappedSwaps,
  } = useWrappedSwaps({ chain: indexerChainName(targetNetwork), owner: currentAddress, includeRedeemed: true });

  // NFT tokenId per currently-held wrapped swapId, for the "NFT #n" tag and Manage NFT action.
  // Redeemed NFTs are burned — their swaps stay in history but no longer carry the tag.
  const nftTokenIdBySwap = useMemo(
    () =>
      new Map(
        (wrappedSwaps ?? []).filter(s => s.wrapStatus === "active").map(s => [s.swapId.toLowerCase(), s.tokenId]),
      ),
    [wrappedSwaps],
  );

  // USD prices + decimals for every token the indexer has seen on this chain.
  // Powers the per-card USD grand totals; per-token native rows are unaffected.
  const { priceByToken: tokenPriceUsd, decimalsByToken: tokenDecimalsByAddr } = useTokenPricesUsd(
    indexerChainName(targetNetwork),
  );

  const isLoadingPositions = isLoadingSwaps || isLoadingWrappedSwaps;

  // LP positions across all markets — viewLPDashboard via useLpPositions (burn-priced
  // value, on-chain vest-cap state, vesting claim). Replaces the old inline
  // getAllMarketIds + viewLPPositions pipeline this page duplicated.
  //
  // Market allowlist decision: this page is deliberately NOT allowlist-filtered.
  // Everything here is scoped to the viewed address's own swaps / LP shares (their
  // funds), so positions in off-list markets stay visible and manageable. Nothing
  // on this page enumerates or links markets the user doesn't already hold — the
  // viewAllMarkets read below is only a lookup table keyed by those positions.
  // Row links land on /market/[marketId], which shows the Unknown Market modal +
  // banner for an off-list market.
  const { positions: lpDashboardPositions } = useLpPositions(currentAddress ?? undefined);

  // Optimistic swaps written by OrderWidget after a successful buySwap tx, before
  // the indexer has caught up. Pruned to a 10-minute TTL on mount and every minute
  // afterwards so stale entries (e.g. tx reorged out, indexer never caught up) don't
  // linger if no other state change triggers a re-render.
  const optimisticSwapsAll = useGlobalState(s => s.optimisticSwaps);
  const removeOptimisticSwap = useGlobalState(s => s.removeOptimisticSwap);
  const pruneOptimisticSwaps = useGlobalState(s => s.pruneOptimisticSwaps);

  useEffect(() => {
    const TTL_MS = 10 * 60 * 1000;
    pruneOptimisticSwaps(TTL_MS);
    const id = setInterval(() => pruneOptimisticSwaps(TTL_MS), 60 * 1000);
    return () => clearInterval(id);
  }, [pruneOptimisticSwaps]);

  // Drop optimistic entries the indexer has now confirmed (matched by chain + swapId).
  useEffect(() => {
    if (!swapsData?.items?.length || !optimisticSwapsAll.length) return;
    const indexed = new Set(swapsData.items.map(s => `${s.chain}-${s.swapId.toLowerCase()}`));
    for (const o of optimisticSwapsAll) {
      if (indexed.has(`${o.chain}-${o.swapId.toLowerCase()}`)) {
        removeOptimisticSwap(o.chain, o.swapId);
      }
    }
  }, [swapsData, optimisticSwapsAll, removeOptimisticSwap]);

  // Convert unified swap entities to the format expected by PositionsTableWidget
  const userSwapPositions = useMemo(() => {
    const chain = indexerChainName(targetNetwork);
    const connectedLc = connectedAddress?.toLowerCase();
    const viewLc = currentAddress?.toLowerCase();
    // Swaps the address holds as wrapper NFTs are owned by the wrapper contract on-chain, so the
    // `buyer:` query above misses them — merge them in from the wrapped-positions query.
    const directItems = swapsData?.items ?? [];
    const directIds = new Set(directItems.map(s => s.swapId.toLowerCase()));
    const indexerItems = [...directItems, ...(wrappedSwaps ?? []).filter(s => !directIds.has(s.swapId.toLowerCase()))];
    const indexedKeys = new Set(indexerItems.map(s => `${s.chain}-${s.swapId.toLowerCase()}`));

    // Only stitch optimistic entries when the connected wallet is viewing its own
    // portfolio and the entry's owner matches that wallet. Without this guard,
    // disconnected views or "browsing someone else's portfolio" would pick up the
    // current session's optimistic state.
    const showOptimistic = !!connectedLc && viewLc === connectedLc;
    const optimisticForUser = showOptimistic
      ? optimisticSwapsAll.filter(
          o =>
            o.chain === chain &&
            o.buyer.toLowerCase() === connectedLc &&
            !indexedKeys.has(`${o.chain}-${o.swapId.toLowerCase()}`),
        )
      : [];

    const merged = [...indexerItems, ...optimisticForUser];
    if (merged.length === 0) return [];

    return merged.map(swapEntity => {
      const swap = swapEntityToPosition(swapEntity);
      // While wrapped, the indexer's `buyer` is the wrapper contract; the NFT holder is the owner.
      if ("tokenId" in swapEntity && currentAddress) swap.userAddress = currentAddress;
      return {
        marketId: swapEntity.marketId,
        swapId: swapEntity.swapId,
        swap,
      };
    });
  }, [swapsData, wrappedSwaps, optimisticSwapsAll, targetNetwork, currentAddress, connectedAddress]);

  // Fetch current block timestamp. The page's loading gate below waits on it, so a
  // failed read (RPC proxy + public fallback both timing out) must not leave the page
  // on its skeleton forever: fall back to wall-clock seconds — on live chains within a
  // block of chain time, and only used here for expiry classification / countdowns —
  // and keep polling so a later successful read replaces it.
  const fetchBlockTimestamp = useCallback(async () => {
    if (!publicClient) return;
    try {
      const block = await publicClient.getBlock();
      setCurrentBlockTimestamp(Number(block.timestamp));
    } catch (error) {
      console.error("Failed to fetch block timestamp, falling back to wall clock:", error);
      setCurrentBlockTimestamp(prev => prev ?? Math.floor(Date.now() / 1000));
    }
  }, [publicClient]);

  useEffect(() => {
    fetchBlockTimestamp();
    // Same cadence as usePositionsData: tight on local hardhat (chain time can be
    // warped), slow on live chains to spare the RPC proxy.
    const pollMs = targetNetwork.id === 31337 ? 12_000 : 60_000;
    const id = setInterval(fetchBlockTimestamp, pollMs);
    return () => clearInterval(id);
  }, [fetchBlockTimestamp, targetNetwork.id]);

  // Adapt the hook's LpPosition shape to the row shape LPTab/LPPositionRow consume
  // (nested `position` struct kept for back-compat; capActive comes from the chain).
  const processedLPPositions = useMemo(
    () =>
      lpDashboardPositions.map(p => ({
        marketId: p.marketId,
        position: { shares: p.shares, entryPrice: p.entryPrice, vestEndTimestamp: p.vestEndTimestamp },
        value: p.value,
        sharePrice: p.sharePrice,
        market: p.market,
        description: p.description,
        capActive: p.capActive,
        fairValue: p.fairValue,
        vestingClaim: p.vestingClaim,
      })),
    [lpDashboardPositions],
  );

  // Update LP positions state
  useEffect(() => {
    setLpPositions(processedLPPositions);
  }, [processedLPPositions]);

  // marketId → human description labels for the LP transactions table. Markets
  // where the user no longer holds a position fall back to a truncated id.
  const lpMarketDescriptions = useMemo(() => {
    const record: Record<string, string> = {};
    for (const p of processedLPPositions) {
      if (p.description) record[p.marketId] = p.description;
    }
    return record;
  }, [processedLPPositions]);

  // Per-token live LP value (mark-to-market in token base units) keyed by
  // lowercased swapToken address. Sourced from on-chain reads (lpPositions)
  // so it reflects accrued interest between indexed events — the chart widget
  // uses it to override its rightmost point + headline stats.
  const liveLpValueByToken = useMemo(() => {
    const m = new Map<string, bigint>();
    for (const p of lpPositions) {
      const token = (p as any).market?.swapToken;
      if (!token) continue;
      const key = String(token).toLowerCase();
      m.set(key, (m.get(key) ?? 0n) + p.value);
    }
    return m;
  }, [lpPositions]);

  // Per-market live fair share price (WAD) keyed by lowercased marketId. The
  // chart widget turns it into yield accrued since the last indexed close.
  const liveSharePriceByMarket = useMemo(() => {
    const m = new Map<string, bigint>();
    for (const p of lpPositions) {
      if (p.sharePrice > 0n) m.set(p.marketId.toLowerCase(), p.sharePrice);
    }
    return m;
  }, [lpPositions]);

  // Get all markets data to check isPaused status. Lookup table only (keyed by the
  // user's own position marketIds below) — never rendered as a list, so it is
  // intentionally not allowlist-filtered.
  const { data: allMarketsData } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "viewAllMarkets" as any,
    args: [0n as any, 1000n as any, false] as any,
    query: { enabled: true, staleTime: 30_000 },
  } as any);

  // Process markets data to create maps of marketId -> isPaused and marketId -> marketData
  const { marketPauseStatus, marketsMap } = useMemo(() => {
    if (!allMarketsData)
      return { marketPauseStatus: new Map<string, boolean>(), marketsMap: new Map<string, MarketData>() };

    try {
      const raw = allMarketsData as any;
      const marketsRaw = (raw?.markets ?? raw?.[0] ?? []) as any[];
      const idsRaw = (raw?.marketIds ?? raw?.[1] ?? []) as string[];

      const pauseMap = new Map<string, boolean>();
      const dataMap = new Map<string, MarketData>();
      const n = Math.min(marketsRaw.length, idsRaw.length);

      for (let i = 0; i < n; i++) {
        const item = marketsRaw[i];
        // Note: cumulativeFloatingIndex and lastUpdate removed - now at oracle level
        const tupleLike = Array.isArray(item)
          ? item
          : [
              item.baseSwapRateOracle, // 0
              item.referenceRateOracle, // 1
              item.swapToken, // 2
              item.leverageMultiplier, // 3
              item.swapTerm, // 4
              item.rateType, // 5
              item.numBuckets, // 6
              item.exists, // 7
              item.correspondingMarketId, // 8
              [item.pool?.totalShares, item.pool?.totalCollateral, item.pool?.lockedCollateral], // 9
              item.utilFeeSlopeWad, // 10
              item.kinkUtilization, // 11
              item.maxKinkFeeWad, // 12
              item.earlyExitAllowed, // 13
              item.earlyExitFee, // 14
              item.liquidationIncentive, // 15
              item.terminated, // 16
              item.marketOwner, // 17
              item.bucketInterval, // 18
              item.riskPremiumOracle, // 19
              item.lpWhitelistEnabled, // 20
              item.minCollateral ?? item.minTradeSize, // 21 (stale ABIs label this minTradeSize)
            ];

        const marketData = processMarketData(tupleLike);
        if (marketData && marketData.exists) {
          pauseMap.set(idsRaw[i], marketData.terminated);
          dataMap.set(idsRaw[i], marketData);
        }
      }

      return { marketPauseStatus: pauseMap, marketsMap: dataMap };
    } catch (e) {
      console.error("Failed to process market pause status:", e);
      return { marketPauseStatus: new Map<string, boolean>(), marketsMap: new Map<string, MarketData>() };
    }
  }, [allMarketsData]);

  // State for per-token P&L breakdown. Each map is keyed by swapToken address (lowercased)
  // since users may have positions in markets with different swap tokens (USDC, ETH, etc.)
  // and bigint sums across heterogeneous tokens are mathematically meaningless.
  type TokenMap = Map<string, bigint>;
  const [pnlMetrics, setPnlMetrics] = useState<{
    swapPositionsValueByToken: TokenMap;
    openPositionsPnlByToken: TokenMap;
    allTimePnlByToken: TokenMap;
    settledCollateralByToken: TokenMap;
  }>({
    swapPositionsValueByToken: new Map(),
    openPositionsPnlByToken: new Map(),
    allTimePnlByToken: new Map(),
    settledCollateralByToken: new Map(),
  });

  // State for net amounts to pass to PositionsTableWidget
  const [netAmounts, setNetAmounts] = useState<Record<string, { netAmount: bigint; netRecipient: number }>>({});
  const [isLoadingNetAmounts, setIsLoadingNetAmounts] = useState(false);

  // Fetch net amounts and calculate P&L metrics, grouped per swapToken.
  useEffect(() => {
    const fetchPnlMetrics = async () => {
      if (!userSwapPositions || userSwapPositions.length === 0 || !publicClient) {
        setPnlMetrics({
          swapPositionsValueByToken: new Map(),
          openPositionsPnlByToken: new Map(),
          allTimePnlByToken: new Map(),
          settledCollateralByToken: new Map(),
        });
        setNetAmounts({});
        return;
      }

      setIsLoadingNetAmounts(true);

      try {
        const chainId = String(publicClient.chain.id);
        const swapCore = (deployedContracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found");
        }

        const totalCollateralByToken: TokenMap = new Map();
        const openPnlByToken: TokenMap = new Map();
        const allPnlByToken: TokenMap = new Map();
        const settledCollateralByToken: TokenMap = new Map();
        const newNetAmounts: Record<string, { netAmount: bigint; netRecipient: number }> = {};

        const addTo = (m: TokenMap, key: string, v: bigint) => m.set(key, (m.get(key) ?? 0n) + v);

        for (const { marketId, swapId, swap } of userSwapPositions) {
          if (!swap) continue;

          const market = marketsMap.get(marketId);
          if (!market?.swapToken) continue;
          const tokenKey = String(market.swapToken).toLowerCase();

          // Check if market is paused
          const isMarketPaused = marketPauseStatus.get(marketId);

          // Check if swap is settled
          const isSettled = swap.settled;

          // Settled swap P&L — "trading P&L" convention, anchored on the authoritative signed
          // realized transfer (netSettlement, buyer perspective: + = pool→buyer, − = buyer→pool;
          // emitted on SwapClosed). For a buyer-side liquidation we additionally subtract the
          // liquidationBounty — it's paid to the liquidator OUTSIDE the settlement transfer
          // ([Utils.sol:870-890]) and is real lost capital; pool-side liquidations refund it, so no
          // adjustment. ProtocolFee and the refunded bounty are NOT folded in — they show as
          // separate line items in the details panel. Mirrors how Open P&L uses settlement-leg only.
          if (isSettled) {
            // Defensive: settled but netSettlement absent — indexer hasn't backfilled the
            // SwapClosed handler's writes yet. Skip rather than contributing a fake zero.
            // netRecipient is written atomically with netSettlement by the SwapClosed handler, but
            // it's still required to classify a buyer-side liquidation — require both so a missing
            // netRecipient can't silently drop the bounty adjustment and overstate P&L.
            if (swap.netSettlement === undefined || swap.netRecipient === undefined) continue;

            // closureType is a newer SwapClosed field — legacy/partially-indexed liquidation rows
            // may have it absent. Fall back to the status-derived `liquidated` flag so the bounty
            // adjustment isn't silently skipped.
            const isLiquidation = swap.closureType === 2 || (swap.closureType === undefined && swap.liquidated);
            const buyerLiquidated = isLiquidation && swap.netRecipient === 0;
            const liquidationBounty = BigInt(swap.liquidationBounty || 0);

            const signedPnl = buyerLiquidated ? swap.netSettlement - liquidationBounty : swap.netSettlement;
            addTo(allPnlByToken, tokenKey, signedPnl);

            // Denominator for %: just the swap-backing collateral (matches the
            // Open-positions denom convention, so % return is comparable).
            addTo(settledCollateralByToken, tokenKey, BigInt(swap.collateralBalance || 0));
            continue;
          }

          // For open swaps, fetch current net amount from contract
          try {
            const { result } = await publicClient.simulateContract({
              address: swapCore.address,
              abi: swapCore.abi,
              functionName: "getFreshSwapNetAmount",
              args: [swapId],
            });

            if (!result || !Array.isArray(result) || result.length < 2) {
              console.warn(`[Swap ${swapId}] Invalid result from getSwapNetAmount`);
              continue;
            }

            const netAmount = result[0] as bigint;
            const netRecipient = Number(result[1]);

            newNetAmounts[swapId] = { netAmount, netRecipient };

            const signedPnl = netRecipient === 0 ? -netAmount : netAmount;

            if (!isMarketPaused) {
              addTo(openPnlByToken, tokenKey, signedPnl);
              const collateralBalance = BigInt(swap.collateralBalance || 0);
              addTo(totalCollateralByToken, tokenKey, collateralBalance);
            }
          } catch (error) {
            console.error(`Error fetching net amount for swap ${swapId}:`, error);
          }
        }

        // swapPositionsValue per token = totalCollateral + openPnl
        const swapPositionsValueByToken: TokenMap = new Map();
        const tokens = new Set([...totalCollateralByToken.keys(), ...openPnlByToken.keys()]);
        for (const t of tokens) {
          swapPositionsValueByToken.set(t, (totalCollateralByToken.get(t) ?? 0n) + (openPnlByToken.get(t) ?? 0n));
        }

        setPnlMetrics({
          swapPositionsValueByToken,
          openPositionsPnlByToken: openPnlByToken,
          allTimePnlByToken: allPnlByToken,
          settledCollateralByToken,
        });
        setNetAmounts(newNetAmounts);
      } catch (error) {
        console.error("Error calculating P&L metrics:", error);
      } finally {
        setIsLoadingNetAmounts(false);
      }
    };

    fetchPnlMetrics();
  }, [userSwapPositions, marketPauseStatus, publicClient, marketsMap]);

  // Get list of unclaimed expired swaps (excluding liquidated swaps)
  const unclaimedExpiredSwaps = useMemo(() => {
    if (!userSwapPositions || !currentBlockTimestamp) return [];

    return userSwapPositions.filter(({ marketId, swap }) => {
      if (!swap) return false;

      const market = marketsMap.get(marketId);
      if (!market) return false;

      // Exclude liquidated swaps
      if (swap.liquidated) return false;

      const entryTimestamp = Number(swap.entryTimestamp);
      const swapTerm = Number(market.swapTerm);
      const expiryTimestamp = entryTimestamp + swapTerm;
      const isExpired = currentBlockTimestamp > expiryTimestamp;
      return isExpired && !swap.settled;
    });
  }, [userSwapPositions, currentBlockTimestamp, marketsMap]);

  const unclaimedExpiredCount = unclaimedExpiredSwaps.length;

  // Create markets array for PositionsTableWidget from marketsMap (filtered to user's markets)
  const marketsForTable = useMemo(() => {
    const uniqueMarketIds = new Set(userSwapPositions.map(p => p.marketId));
    const result: Array<{ marketId: string; marketData: MarketData }> = [];
    for (const [marketId, marketData] of marketsMap) {
      if (uniqueMarketIds.has(marketId)) {
        result.push({ marketId, marketData });
      }
    }
    return result;
  }, [marketsMap, userSwapPositions]);

  // Callback to refetch indexer data after transactions (e.g., early exit)
  const onTransactionSuccess = async () => {
    // Small delay to allow indexer to process the event
    await new Promise(resolve => setTimeout(resolve, 2000));
    await Promise.all([refetchSwaps(), refetchWrappedSwaps()]);
  };

  // Refresh function to update both block timestamp and indexer data
  const handleRefresh = useCallback(async () => {
    await Promise.all([fetchBlockTimestamp(), refetchSwaps(), refetchWrappedSwaps()]);
  }, [fetchBlockTimestamp, refetchSwaps, refetchWrappedSwaps]);

  // Contract write hook for settling swaps
  const { writeContractAsync: writeSwapCoreAsync, isMining: isSettlingSwaps } = useScaffoldWriteContract({
    contractName: "SwapCore",
  });

  const isLoading = isLoadingCollateral || isLoadingPositions || !currentBlockTimestamp;

  // Show loading state
  if (isLoading) {
    return (
      <div className="container mx-auto px-4 py-8 space-y-6">
        <PanelSkeleton height="h-10" />
        <StatGridSkeleton tiles={4} className="lg:grid-cols-2" />
        {/* Phones get the card rows the positions render as there; a wide table skeleton would clip. */}
        <TableSkeleton rows={5} cols={6} className="max-md:hidden" />
        <CardListSkeleton cards={3} className="md:hidden" />
      </div>
    );
  }

  // Show connect wallet message if not connected
  if (!currentAddress) {
    return (
      <div className="container mx-auto px-4 py-8">
        {/* Below lg: a native empty state with the connect action in thumb reach. */}
        <div className="flex min-h-[calc(100dvh-12rem-var(--app-bottom-inset))] flex-col lg:hidden">
          <h1 className="text-4xl font-bold">Portfolio</h1>
          <div className="flex flex-1 flex-col items-center justify-center py-10 text-center">
            <span className="mb-4 grid size-16 place-items-center rounded-2xl bg-primary/10 text-primary">
              <WalletIcon className="size-8" aria-hidden="true" />
            </span>
            <h2 className="text-xl font-semibold tracking-[-0.01em] [font-family:inherit]!">Connect your wallet</h2>
            <p className="mt-2 max-w-xs text-[15px] leading-snug text-base-content/60">
              See your collateral, open positions, LP earnings and performance across every market in one place.
            </p>
          </div>
          <ConnectGate className="w-full h-[50px] min-h-[50px] text-base" gateConnectedState={false}>
            {() => null}
          </ConnectGate>
        </div>
        <div className="hidden lg:block">
          <SectionHeader title="Portfolio" subtitle="Connect your wallet to view your portfolio" />
          <EmptyState
            title="Wallet not connected"
            subtitle="Your portfolio will show collateral balances, active positions, trading activities, and performance metrics."
          >
            <div className="text-sm text-base-content/40 mt-2 space-y-1 text-left inline-block">
              <div>• Total collateral balances</div>
              <div>• Active positions across all markets</div>
              <div>• Trading and LP activities</div>
              <div>• Performance metrics</div>
            </div>
          </EmptyState>
        </div>
      </div>
    );
  }

  /* Paired with the commented-out Profit Card JSX block below — uncomment as a unit
     when restoring that card.
  // Format collateral values for display.
  // TODO: still USD-pegged formatting; used by ShareProfitButton's social share copy.
  // Once multi-token markets ship, the share copy needs per-token treatment too.
  const formatCollateralValue = (value: bigint) => {
    try {
      const amount = Number(value) / Math.pow(10, 6);
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(amount);
    } catch {
      return "$0.000000";
    }
  };

  // Union of token addresses across one or more maps — used to render rows once per token
  // even when a metric is missing for some tokens.
  const unionTokenKeys = (...maps: Map<string, bigint>[]) => {
    const s = new Set<string>();
    for (const m of maps) for (const k of m.keys()) s.add(k);
    return Array.from(s);
  };
  */

  // Convert a per-token bigint map to a USD aggregate using the indexer's price + decimals.
  // Returns { usd, partial } — `partial` is true if any token in the map lacks a price or
  // decimals (the missing tokens silently contribute 0 to `usd`); UI should signal that.
  const tokenMapToUsd = (m: Map<string, bigint>): { usd: number; partial: boolean } => {
    let usd = 0;
    let partial = false;
    for (const [token, value] of m.entries()) {
      const price = tokenPriceUsd.get(token);
      const decimals = tokenDecimalsByAddr.get(token);
      if (price === undefined || decimals === undefined || decimals <= 0) {
        partial = true;
        continue;
      }
      usd += (Number(value) / 10 ** decimals) * price;
    }
    return { usd, partial };
  };

  return (
    <div className="container mx-auto px-4 py-8">
      {questPrize.claimable && questPrize.prize && (
        <QuestPrizeBanner prize={questPrize.prize} onClaim={() => questPrize.setOpen(true)} />
      )}

      {/* Header: title + inline Trade/LP tabs, both left-aligned. */}
      <div className="mb-8">
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <h1 className="text-4xl font-bold">Portfolio</h1>
          {/* Below lg: iOS segmented control, equal segments filling the row. */}
          <div
            role="tablist"
            aria-label="Portfolio view"
            className={`lg:hidden grid gap-0.5 rounded-xl bg-base-content/[0.07] p-0.5 ${SEGMENT_GRID[MOBILE_TABS.length]}`}
          >
            {MOBILE_TABS.map(([tab, label]) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                onClick={() => setActiveTab(tab)}
                className={`min-h-9 rounded-[10px] px-3 text-[15px] font-semibold transition-colors duration-200 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
                  activeTab === tab
                    ? "bg-[var(--kv1-seg-thumb)] text-base-content shadow-[var(--kv1-seg-thumb-shadow)]"
                    : "text-base-content/60 active:bg-base-content/[0.06]"
                }`}
              >
                {label}
                {tab === "bets" && !!openBetCount && (
                  <span className="badge badge-primary badge-xs ml-1.5 align-middle">{openBetCount}</span>
                )}
              </button>
            ))}
          </div>
          <div role="tablist" className="tabs tabs-boxed w-fit hidden lg:flex">
            <a
              role="tab"
              className={`tab ${activeTab === "trade" ? "tab-active" : ""}`}
              onClick={() => setActiveTab("trade")}
            >
              Hedge
            </a>
            {ORDER_BOOK_ENABLED && (
              <a
                role="tab"
                className={`tab ${activeTab === "predict" ? "tab-active" : ""}`}
                onClick={() => setActiveTab("predict")}
              >
                Predict
              </a>
            )}
            <a
              role="tab"
              className={`tab ${activeTab === "lp" ? "tab-active" : ""}`}
              onClick={() => setActiveTab("lp")}
            >
              LP
            </a>
            <a
              role="tab"
              className={`tab ${activeTab === "loans" ? "tab-active" : ""}`}
              onClick={() => setActiveTab("loans")}
            >
              Loans
            </a>
            {BETS_TAB_ENABLED && (
              <a
                role="tab"
                className={`tab gap-1.5 ${activeTab === "bets" ? "tab-active" : ""}`}
                onClick={() => setActiveTab("bets")}
              >
                Bets
                {!!openBetCount && (
                  <span className="badge badge-primary badge-sm" aria-label={`${openBetCount} open`}>
                    {openBetCount}
                  </span>
                )}
              </a>
            )}
          </div>
        </div>
        <p className="text-base-content/60 mt-2 max-w-2xl">
          Manage your interest rate swap positions and track your performance
        </p>
      </div>

      {/* Referral + Krystals share one row on both views. Without a connected
          wallet there is no referral widget, so the Krystals card spans the full row. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6">
        {connectedAddress && <ReferralWidget className="mb-0 h-full" />}
        <div className={`card relative overflow-hidden ${connectedAddress ? "" : "lg:col-span-2"}`}>
          {krystalsData.currentNumeric > 0 && (
            <KrystalShowcase className="absolute bottom-0 right-0 h-full w-auto max-w-[48%] sm:max-w-[60%]" />
          )}
          <div className="card-body relative">
            <h2 className="widget-title mb-4 flex items-center gap-2">
              Krystals
              <a
                href={KRYSTALS_DOCS_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="tooltip tooltip-bottom normal-case tracking-normal font-normal text-base-content/60 hover:text-primary"
                data-tip="What are Krystals? Read the docs"
                aria-label="Krystals documentation"
              >
                <InformationCircleIcon aria-hidden="true" className="h-4 w-4" />
              </a>
              {krystalsData.program?.goal !== null && (
                <span className="badge badge-ghost badge-sm">Season {krystalsData.program?.season ?? 1}</span>
              )}
            </h2>
            <div className="text-sm text-base-content/40 mb-1">Balance</div>
            <div className="metric-value text-3xl">{currentAddress ? krystalsData.formattedCurrent : "—"}</div>
            {isOwnWallet && krystalsData.accruingNumeric > 0 && (
              <div className="text-sm text-base-content/60 mt-1 tabular-nums">
                +{krystalsAccruingFormat.format(krystalsData.accruingNumeric)} earning · claimable at the next update
              </div>
            )}
            {isOwnWallet && krystalsData.claimStatus === "ready" && (
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <span className="text-sm text-primary tabular-nums">+{krystalsData.formattedKlaimable} claimable</span>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => klaimPrompt.setOpen(true)}>
                  Claim
                </button>
              </div>
            )}
            {isOwnWallet && krystalsData.claimStatus === "pending" && (
              <div className="text-sm text-base-content/40 mt-3">Claims open soon</div>
            )}
            {isOwnWallet && krystalsData.claimStatus === "paused" && (
              <div className="text-sm text-warning mt-3">Claims are paused</div>
            )}
            {krystalsData.program && krystalsData.program.goal === null ? (
              <div className="text-sm text-base-content/50 mt-6">
                Season {krystalsData.program.season - 1} complete · next season soon
              </div>
            ) : krystalsData.program?.goal ? (
              <div className="mt-6 max-w-xs">
                <div className="flex justify-between text-xs text-base-content/50 tabular-nums">
                  <span>Holders</span>
                  <span>
                    {holdersFormat.format(krystalsData.program.holders)} /{" "}
                    {holdersFormat.format(krystalsData.program.goal)}
                  </span>
                </div>
                <progress
                  className="progress progress-primary w-full h-1.5"
                  value={krystalsData.program.holders}
                  max={krystalsData.program.goal}
                  aria-label="Holders toward the season goal"
                />
                <div className="text-xs text-base-content/50 tabular-nums">
                  Earning {krystalsData.program.rate} per $1 a day
                  {krystalsData.program.nextCliff &&
                    ` · ${krystalsData.program.nextCliff.rate} at ${holdersFormat.format(krystalsData.program.nextCliff.holders)} holders`}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {isOwnWallet && connectedAddress && questPrize.prize && (
        <QuestPrizeModal
          key={connectedAddress}
          isOpen={questPrize.open}
          onClose={questPrize.close}
          account={connectedAddress}
          prize={questPrize.prize}
        />
      )}
      {isOwnWallet && (
        <KlaimModal
          isOpen={klaimPrompt.open && !questPrize.open}
          onClose={klaimPrompt.close}
          klaimableNumeric={krystalsData.klaimableNumeric}
          currentDisplay={krystalsData.formattedCurrent}
          totalDisplay={krystalsData.formattedTotal}
          account={connectedAddress}
          claim={krystalsData.claim}
          onClaimed={krystalsData.refetchClaim}
        />
      )}

      {/* Main Cards - Trading Performance and Collateral */}
      <div
        className={`grid grid-cols-1 lg:grid-cols-2 gap-6 ${activeTab === "loans" || activeTab === "bets" ? "" : "mb-8"}`}
      >
        {/* Profit Card — temporarily replaced by Metrics card below
        {activeTab === "trade" &&
          (() => {
            // ShareProfitButton is single-token by design (social copy). Pick the first token
            // with any open or settled PnL — accurate in single-token deployments; for
            // multi-token, social share underrepresents and needs a follow-up redesign.
            // TODO(multi-token-share): per-token share copy or aggregated USD-equivalent.
            const shareToken =
              unionTokenKeys(pnlMetrics.openPositionsPnlByToken, pnlMetrics.allTimePnlByToken)[0] ?? null;
            const shareOpenPnl = shareToken ? (pnlMetrics.openPositionsPnlByToken.get(shareToken) ?? 0n) : 0n;
            const shareAllPnl = shareToken ? (pnlMetrics.allTimePnlByToken.get(shareToken) ?? 0n) : 0n;
            const shareOpenDenom = shareToken
              ? (pnlMetrics.swapPositionsValueByToken.get(shareToken) ?? 0n) - shareOpenPnl
              : 0n;
            const shareSettledDenom = shareToken ? (pnlMetrics.settledCollateralByToken.get(shareToken) ?? 0n) : 0n;
            const fmtPct = (pnl: bigint, denom: bigint) => {
              if (denom === 0n) return "0.00%";
              const pct = (Number(pnl) / Number(denom)) * 100;
              return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
            };

            const openTokens = unionTokenKeys(pnlMetrics.openPositionsPnlByToken);
            const settledTokens = unionTokenKeys(pnlMetrics.allTimePnlByToken);

            return (
              <div className="card">
                <div className="card-body">
                  <div className="flex items-center justify-between mb-4">
                    <h2 className="widget-title">Profit</h2>
                    {userSwapPositions && userSwapPositions.length > 0 && (
                      <ShareProfitButton
                        openPositionsPnl={shareOpenPnl}
                        openPositionsPnlPercent={fmtPct(shareOpenPnl, shareOpenDenom)}
                        settledPnl={shareAllPnl}
                        settledPnlPercent={fmtPct(shareAllPnl, shareSettledDenom)}
                        formatValue={formatCollateralValue}
                        krystalsEarned={krystalsData.totalNumeric}
                        formatKrystals={() => krystalsData.formattedTotal}
                      />
                    )}
                  </div>
                  {userSwapPositions && userSwapPositions.length > 0 ? (
                    <div className="space-y-6">
                      <div>
                        <div className="text-sm text-base-content/40 mb-1">Open Positions P&L</div>
                        {openTokens.length === 0 ? (
                          <div className="metric-value text-2xl text-base-content/40">--</div>
                        ) : (
                          <>
                            {(() => {
                              const usd = tokenMapToUsd(pnlMetrics.openPositionsPnlByToken);
                              return (
                                <div className={`metric-value text-3xl ${usd.usd >= 0 ? "text-success" : "text-error"}`}>
                                  {formatUsdAggregate(usd)}
                                </div>
                              );
                            })()}
                            <div className="space-y-0.5 mt-1">
                              {openTokens.map(token => {
                                const pnl = pnlMetrics.openPositionsPnlByToken.get(token) ?? 0n;
                                const value = pnlMetrics.swapPositionsValueByToken.get(token) ?? 0n;
                                const denom = value - pnl;
                                return (
                                  <TokenPnlRow key={token} tokenAddress={token} pnl={pnl} collateralDenom={denom} />
                                );
                              })}
                            </div>
                          </>
                        )}
                        <div className="text-xs text-base-content/40 mt-1">Unrealized gains/losses on active swaps</div>
                      </div>
                      <div>
                        <div className="text-sm text-base-content/40 mb-1">Settled P&L</div>
                        {settledTokens.length === 0 ? (
                          <div className="metric-value text-2xl text-base-content/40">--</div>
                        ) : (
                          <>
                            {(() => {
                              const usd = tokenMapToUsd(pnlMetrics.allTimePnlByToken);
                              return (
                                <div className={`metric-value text-3xl ${usd.usd >= 0 ? "text-success" : "text-error"}`}>
                                  {formatUsdAggregate(usd)}
                                </div>
                              );
                            })()}
                            <div className="space-y-0.5 mt-1">
                              {settledTokens.map(token => {
                                const pnl = pnlMetrics.allTimePnlByToken.get(token) ?? 0n;
                                const denom = pnlMetrics.settledCollateralByToken.get(token) ?? 0n;
                                return (
                                  <TokenPnlRow key={token} tokenAddress={token} pnl={pnl} collateralDenom={denom} />
                                );
                              })}
                            </div>
                          </>
                        )}
                        <div className="text-xs text-base-content/40 mt-1">
                          Realized gains/losses from closed positions
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="text-center py-8 text-base-content/40">
                      <p>No trading positions yet</p>
                      <p className="text-sm mt-2">Open your first swap to start trading</p>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}
        */}

        {/* Swaps to Claim Card */}
        {activeTab === "trade" && (
          <div className="card">
            <div className="card-body">
              <h2 className="widget-title mb-4">Swaps to Claim</h2>
              <div className="space-y-6">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-sm text-base-content/40 mb-1">Count</div>
                    <div className="metric-value text-3xl">{unclaimedExpiredCount}</div>
                    <div className="text-xs text-base-content/40 mt-1">
                      Expired swaps that have not yet been settled
                    </div>
                  </div>
                  <div>
                    <button
                      className="btn btn-success w-full sm:w-auto"
                      disabled={unclaimedExpiredCount === 0 || isSettlingSwaps}
                      onClick={async () => {
                        try {
                          // Batch settle all expired swaps in a single call
                          const swapIds = unclaimedExpiredSwaps
                            .map(({ swap }) => swap?.swapId)
                            .filter((id): id is string => !!id);
                          if (swapIds.length > 0) {
                            // No market or product: one batch can span several markets and products.
                            await writeSwapCoreAsync(
                              {
                                functionName: "makePayment",
                                args: [swapIds] as any,
                              },
                              { analytics: { action: "settle" } },
                            );
                          }
                        } catch (error) {
                          console.error("Failed to settle swaps:", error);
                        }
                      }}
                    >
                      {isSettlingSwaps ? <span className="loading loading-spinner loading-sm" /> : "Claim Swap Funds"}
                    </button>
                  </div>
                </div>
                <div>
                  <div className="text-sm text-base-content/40 mb-1">Open Swap Collateral</div>
                  {pnlMetrics.swapPositionsValueByToken.size === 0 ? (
                    <div className="metric-value text-3xl text-base-content/40">--</div>
                  ) : (
                    <>
                      <div className="metric-value text-3xl text-primary">
                        {formatUsdAggregate(tokenMapToUsd(pnlMetrics.swapPositionsValueByToken))}
                      </div>
                      <div className="space-y-0.5 mt-1">
                        {Array.from(pnlMetrics.swapPositionsValueByToken.entries()).map(([token, value]) => (
                          <TokenAmountRow
                            key={token}
                            tokenAddress={token}
                            value={value}
                            className="text-sm text-base-content/60"
                          />
                        ))}
                      </div>
                    </>
                  )}
                  <div className="text-xs text-base-content/40 mt-1">
                    Collateral locked in active swap positions (excluding order book positions)
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === "predict" && <ClaimFundsCard address={currentAddress} canTransact={isOwnWallet} />}

        {/* Metrics Card */}
        {activeTab === "trade" && <MetricsCard address={currentAddress} />}
        {activeTab === "predict" && <MetricsCard address={currentAddress} orderBook />}

        {/* LP Tab - portfolio performance chart (replaces the old LP Collateral card;
            its "Current Value" stat already shows what that card showed). */}
        {activeTab === "lp" && lpPositions.length > 0 && (
          <div className="lg:col-span-2">
            <LpPortfolioChartWidget
              account={currentAddress}
              liveLpValueByToken={liveLpValueByToken}
              liveSharePriceByMarket={liveSharePriceByMarket}
            />
          </div>
        )}

        {/* LP Tab - net rate exposure across the pools this address funds. */}
        {activeTab === "lp" && lpDashboardPositions.length > 0 && (
          <div className="lg:col-span-2">
            <LpExposureWidget positions={lpDashboardPositions} />
          </div>
        )}
      </div>

      {/* Tab Content */}
      {activeTab === "trade" && (
        <TradeTab
          positions={userSwapPositions}
          markets={marketsForTable}
          netAmounts={netAmounts}
          currentBlockTimestamp={currentBlockTimestamp}
          isLoadingNetAmounts={isLoadingNetAmounts}
          onTransactionSuccess={onTransactionSuccess}
          onRefresh={handleRefresh}
          isRefreshing={false}
          nftTokenIdBySwap={nftTokenIdBySwap}
        />
      )}
      {activeTab === "predict" && <OrderBookTrades address={currentAddress} canTransact={isOwnWallet} />}
      {activeTab === "lp" && (
        <LPTab
          allSwapPositions={userSwapPositions}
          lpPositions={processedLPPositions}
          account={currentAddress}
          marketDescriptions={lpMarketDescriptions}
        />
      )}
      {activeTab === "bets" && (
        <BetsTab isOwnWallet={!!connectedAddress && currentAddress?.toLowerCase() === connectedAddress.toLowerCase()} />
      )}
      {activeTab === "loans" && (
        <FixedRateLoansTab
          address={currentAddress}
          canTransact={!!connectedAddress && currentAddress?.toLowerCase() === connectedAddress.toLowerCase()}
        />
      )}
    </div>
  );
};

// Trade Tab Component - receives all data as props from Portfolio
const TradeTab: React.FC<{
  positions: Array<{ marketId: string; swapId: string; swap: any }>;
  markets: Array<{ marketId: string; marketData: MarketData }>;
  netAmounts: Record<string, { netAmount: bigint; netRecipient: number }>;
  currentBlockTimestamp: number | null;
  isLoadingNetAmounts: boolean;
  onTransactionSuccess?: () => Promise<void>;
  onRefresh?: () => Promise<void>;
  isRefreshing?: boolean;
  /** swapId (lowercase) → wrapper NFT tokenId, for positions held as NFTs. */
  nftTokenIdBySwap: Map<string, string>;
}> = ({
  positions,
  markets,
  netAmounts,
  currentBlockTimestamp,
  isLoadingNetAmounts,
  onTransactionSuccess,
  onRefresh,
  isRefreshing,
  nftTokenIdBySwap,
}) => {
  return (
    <div className="space-y-6">
      {onRefresh && (
        <div className="flex items-center justify-end gap-2 mb-2">
          <button
            className="btn btn-sm btn-ghost gap-2"
            onClick={onRefresh}
            disabled={isRefreshing}
            title="Refresh positions and block timestamp"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              strokeWidth={2}
              stroke="currentColor"
              className={`w-4 h-4 ${isRefreshing ? "animate-spin" : ""}`}
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182m0-4.991v4.99"
              />
            </svg>
            Refresh
          </button>
        </div>
      )}
      <PositionsTableWidget
        markets={markets}
        title="Swap Positions"
        positions={positions}
        netAmounts={netAmounts}
        referenceRate={null}
        referenceRateRaw={null}
        currentBlockTimestamp={currentBlockTimestamp}
        isLoadingPositions={false}
        isLoadingNetAmounts={isLoadingNetAmounts}
        isLoadingReferenceRate={false}
        onTransactionSuccess={onTransactionSuccess}
        renderIdTag={({ swapId }) => {
          const tokenId = nftTokenIdBySwap.get(swapId.toLowerCase());
          return tokenId ? <span className="badge badge-primary badge-sm ml-1">NFT #{tokenId}</span> : null;
        }}
        // Wrapped swaps are owned by the wrapper contract, so SwapCore's Close/Claim don't apply —
        // they are unwrapped, sent or redeemed from the NFT page instead.
        renderActions={({ swapId }) =>
          nftTokenIdBySwap.has(swapId.toLowerCase()) ? (
            <Link href="/nft" className="btn btn-sm btn-outline">
              Manage NFT
            </Link>
          ) : undefined
        }
      />
    </div>
  );
};

// Single per-token amount row — looks up decimals + symbol from the chain via hooks.
// Used in Collateral / LP Collateral displays.
const TokenAmountRow: React.FC<{ tokenAddress: string; value: bigint; className?: string }> = ({
  tokenAddress,
  value,
  className,
}) => {
  const { targetNetwork } = useTargetNetwork();
  const { symbol } = useTokenSymbol(tokenAddress);
  const { data: decimalsRaw } = useTokenDecimals(tokenAddress, Number(targetNetwork.id));
  const decimals = Array.isArray(decimalsRaw) ? Number(decimalsRaw[0]) : Number(decimalsRaw);
  return <div className={className}>{formatTokenAmount(value, decimals, symbol)}</div>;
};

/* Paired with the commented-out Profit Card JSX block in <Portfolio> — uncomment
   as a unit when restoring that card.
// Per-token PnL row — secondary breakdown beneath a USD aggregate. Shows the token-native
// PnL value with sign-aware color and a per-token return percentage in muted text.
const TokenPnlRow: React.FC<{
  tokenAddress: string;
  pnl: bigint;
  collateralDenom: bigint;
}> = ({ tokenAddress, pnl, collateralDenom }) => {
  const { targetNetwork } = useTargetNetwork();
  const { symbol } = useTokenSymbol(tokenAddress);
  const { data: decimalsRaw } = useTokenDecimals(tokenAddress, Number(targetNetwork.id));
  const decimals = Array.isArray(decimalsRaw) ? Number(decimalsRaw[0]) : Number(decimalsRaw);

  const returnPct =
    collateralDenom === 0n
      ? "0.00%"
      : (() => {
          const pct = (Number(pnl) / Number(collateralDenom)) * 100;
          return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
        })();

  return (
    <div className={`text-sm ${pnl >= 0n ? "text-success" : "text-error"}`}>
      {formatTokenAmount(pnl, decimals, symbol)} <span className="text-base-content/40">({returnPct})</span>
    </div>
  );
};
*/

// Row in the LP Positions table — fetches per-market token decimals + symbol
// so Shares / Share Price / Value all render in the swapToken's units.
const LPPositionRow: React.FC<{
  marketId: string;
  position: any;
  value: bigint;
  sharePrice: bigint;
  market: any;
  description: string;
  /** On-chain profit-vest cap state (viewLPDashboard) — withdrawing now burns at entryPrice. */
  capActive: boolean;
  /** Informational mark-to-market at the fair mid price (shares × fairPrice). */
  fairValue: bigint;
  /** This LP's share of settlement gains still vesting into the pool. */
  vestingClaim: bigint;
  flow: LpCapitalFlow | undefined;
  flowsLoading: boolean;
  flowsError: boolean;
  /** Opens the Supply/Withdraw modal for this position's market. */
  onManage: () => void;
  /** "row" renders a table row (md+); "card" renders a tappable list row for phones. */
  layout?: "row" | "card";
}> = ({
  marketId,
  position,
  value,
  sharePrice,
  market,
  description,
  capActive,
  fairValue,
  vestingClaim,
  flow,
  flowsLoading,
  flowsError,
  onManage,
  layout = "row",
}) => {
  const router = useRouter();
  const { targetNetwork } = useTargetNetwork();
  const marketUrl = useMarketHref();
  const { symbol: tokenSymbol } = useTokenSymbol(market?.swapToken);
  const { data: tokenDecimalsRaw } = useTokenDecimals(market?.swapToken, Number(targetNetwork.id));
  const tokenDecimals = Array.isArray(tokenDecimalsRaw) ? Number(tokenDecimalsRaw[0]) : Number(tokenDecimalsRaw);

  const sharesDisplay =
    position?.shares && Number.isFinite(tokenDecimals) && tokenDecimals > 0
      ? (Number(position.shares) / 10 ** tokenDecimals).toFixed(2)
      : "0.00";

  // sharePrice is WAD (1e18) and is a unit-less ratio; no token symbol.
  const sharePriceDisplay = sharePrice ? (Number(sharePrice) / 1e18).toFixed(6) : "0.000000";

  // Share of the pool — this LP's shares / pool's total shares.
  const poolShareDisplay =
    market?.pool?.totalShares && position?.shares
      ? `${((Number(position.shares) / Number(market.pool.totalShares)) * 100).toFixed(2)}%`
      : "0%";

  // LP direction is opposite of buyer rateType:
  //   BUY_FIXED (0) → buyer pays fixed → LP receives fixed → profits when rates fall (Short ↓)
  //   BUY_FLOATING (1) → buyer pays floating → LP receives floating → profits when rates rise (Long ↑)
  const isFixedSide = market?.rateType === 0;
  const directionLabel = isFixedSide ? "Short ↓" : "Long ↑";
  const directionTitle = isFixedSide ? "LP profits when rates fall" : "LP profits when rates rise";

  // Market duration = the swap term (uint32 seconds) from the on-chain Market struct.
  const durationDisplay = market?.swapTerm ? formatSwapTerm(Number(market.swapTerm)) : "--";

  // Profit-vest status. capActive is read on-chain (viewLPDashboard / getLpVestState
  // semantics). Renders a "Profit cap active" badge under Share Price when binding.
  const vestCapActive = capActive;
  const vestEndTs = (position?.vestEndTimestamp as bigint) ?? 0n;
  const vestActive = vestEndTs > 0n && Number(vestEndTs) * 1000 > Date.now();
  const vestEndLabel = vestActive ? new Date(Number(vestEndTs) * 1000).toLocaleDateString() : null;

  if (layout === "card") {
    const href = marketUrl(marketId, "earn");
    return (
      <li className="list-row-press relative border-b border-base-content/5 px-6 py-3.5 last:border-b-0">
        {/* Whole row opens the market's Earn view; Manage sits above the link so it keeps its own tap. */}
        <Link href={href} className="absolute inset-0" aria-label={`Open ${description || marketId.slice(0, 10)}`} />
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[15px] font-medium leading-snug [overflow-wrap:anywhere]">
              {description || marketId.slice(0, 10)}
            </div>
            <div className="mt-0.5 text-[13px] text-base-content/60" title={directionTitle}>
              {directionLabel} · {durationDisplay} · {poolShareDisplay} of pool
            </div>
          </div>
          <div className="shrink-0 text-right font-mono text-[15px] font-semibold tabular-nums">
            {formatTokenAmount(value, tokenDecimals, tokenSymbol)}
          </div>
        </div>
        <div className="mt-2 flex items-center justify-between gap-3">
          <div className="min-w-0 text-[13px] font-mono tabular-nums">
            <ReturnOnCapitalCell
              flow={flow}
              flowsLoading={flowsLoading}
              flowsError={flowsError}
              value={value}
              decimals={tokenDecimals}
              symbol={tokenSymbol}
            />
          </div>
          <button
            type="button"
            className="relative min-h-11 shrink-0 rounded-full bg-base-content/[0.07] px-4 text-sm font-semibold text-primary active:bg-base-content/[0.12] disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            disabled={!market}
            onClick={onManage}
          >
            Manage
          </button>
        </div>
        {(vestEndLabel || fairValue > 0n || vestingClaim > 0n) && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-base-content/50">
            {vestCapActive && vestEndLabel && <span className="badge badge-warning badge-xs">Profit cap active</span>}
            {vestEndLabel && <span>Vesting until {vestEndLabel}</span>}
            {fairValue > 0n && <span>MtM {formatTokenAmount(fairValue, tokenDecimals, tokenSymbol)}</span>}
            {vestingClaim > 0n && <span>+{formatTokenAmount(vestingClaim, tokenDecimals, tokenSymbol)} vesting</span>}
          </div>
        )}
      </li>
    );
  }

  return (
    <tr className="hover:bg-base-200/60 cursor-pointer" onClick={() => router.push(marketUrl(marketId, "earn"))}>
      <td className="font-mono text-sm">{marketId.slice(0, 8)}</td>
      <td className="text-sm">{description || "N/A"}</td>
      <td className="text-xs uppercase tracking-wide" title={directionTitle}>
        {directionLabel}
      </td>
      <td className="text-sm whitespace-nowrap">{durationDisplay}</td>
      <td className="font-mono">{sharesDisplay}</td>
      <td className="font-mono">
        {sharePriceDisplay}
        {vestEndLabel && (
          <div className="mt-1 flex flex-col gap-0.5">
            {vestCapActive && (
              <span
                className="badge badge-warning badge-xs"
                title="Withdrawing now is capped at your entry share price. Profit above it is forfeited until the vest ends."
              >
                Profit cap active
              </span>
            )}
            <span className="text-[10px] text-base-content/50">Vesting until {vestEndLabel}</span>
          </div>
        )}
      </td>
      <td className="font-mono">
        {formatTokenAmount(value, tokenDecimals, tokenSymbol)}
        {fairValue > 0n && (
          <div
            className="text-xs text-base-content/50"
            title="Mark-to-market at the fair mid price — informational. The main number is what you can withdraw right now (burn price, vest-cap aware)."
          >
            MtM {formatTokenAmount(fairValue, tokenDecimals, tokenSymbol)}
          </div>
        )}
        {vestingClaim > 0n && (
          <div
            className="text-xs text-base-content/50"
            title="Your share of settlement gains still vesting into the pool — flows into your value automatically as it drips."
          >
            +{formatTokenAmount(vestingClaim, tokenDecimals, tokenSymbol)} vesting
          </div>
        )}
      </td>
      <td className="font-mono">{poolShareDisplay}</td>
      <td className="text-sm font-mono">
        <ReturnOnCapitalCell
          flow={flow}
          flowsLoading={flowsLoading}
          flowsError={flowsError}
          value={value}
          decimals={tokenDecimals}
          symbol={tokenSymbol}
        />
      </td>
      {/* stopPropagation on both the cell and the button — the row itself navigates. */}
      <td onClick={e => e.stopPropagation()}>
        <button
          className="btn btn-sm btn-outline"
          disabled={!market}
          onClick={e => {
            e.stopPropagation();
            onManage();
          }}
        >
          Manage
        </button>
      </td>
    </tr>
  );
};

// LP Tab Component
const LPTab: React.FC<{
  allSwapPositions: Array<{ marketId: string; swapId: string; [key: string]: any }>;
  lpPositions: Array<{
    marketId: string;
    position: any;
    value: bigint;
    sharePrice: bigint;
    market: any;
    description: string;
    capActive: boolean;
    fairValue: bigint;
    vestingClaim: bigint;
  }>;
  /** LP address the positions belong to — scopes the capital-flows query. */
  account?: string;
  /** marketId → human description labels for the LP transactions table. */
  marketDescriptions?: Record<string, string>;
}> = ({ lpPositions, account, marketDescriptions }) => {
  // One query for the account's cumulative supply/withdraw across every market.
  const { targetNetwork: lpTargetNetwork } = useTargetNetwork();
  const {
    flows,
    isLoading: flowsLoading,
    error: flowsError,
  } = useLpCapitalFlows(account, indexerChainName(lpTargetNetwork));

  // Supply/Withdraw modal, opened from a row's Manage button. Keyed by market
  // id (not the row object) so the modal always renders the freshest row data
  // after a refetch.
  const [manageMarketId, setManageMarketId] = useState<string | null>(null);
  const manageRow = manageMarketId ? lpPositions.find(p => p.marketId === manageMarketId) : undefined;

  return (
    <div className="space-y-6">
      {/* LP Positions */}
      <div className="card">
        <div className="card-body">
          <h3 className="widget-title">LP Positions</h3>
          {lpPositions.length === 0 ? (
            <div className="text-center py-8 text-base-content/40">
              <p>No LP positions</p>
              <p className="text-sm mt-2">Provide liquidity to see your positions here</p>
            </div>
          ) : (
            <>
              <ul className="-mx-6 -mb-6 md:hidden">
                {lpPositions.map(row => (
                  <LPPositionRow
                    key={row.marketId}
                    {...row}
                    layout="card"
                    flow={flows[row.marketId.toLowerCase()]}
                    flowsLoading={flowsLoading}
                    flowsError={flowsError}
                    onManage={() => setManageMarketId(row.marketId)}
                  />
                ))}
              </ul>
              <div className="hidden md:block overflow-x-auto">
                <table className="table table-zebra table-readable w-full">
                  <thead>
                    <tr>
                      <th>Market ID</th>
                      <th>Description</th>
                      <th>Direction</th>
                      <th>Duration</th>
                      <th>Shares</th>
                      <th>Share Price</th>
                      <th>Value</th>
                      <th>Pool %</th>
                      <th title="Money-weighted return on capital: current value + total withdrawn − total supplied.">
                        Return on Capital
                      </th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {lpPositions.map(row => (
                      <LPPositionRow
                        key={row.marketId}
                        {...row}
                        flow={flows[row.marketId.toLowerCase()]}
                        flowsLoading={flowsLoading}
                        flowsError={flowsError}
                        onManage={() => setManageMarketId(row.marketId)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </div>

      {/* LP Transaction History — deposits/withdrawals across all markets */}
      <LpTransactionsTable account={account} marketDescriptions={marketDescriptions} />

      {/* Supply/Withdraw modal — reuses the existing SupplyLiquidityWidget so the
          MAX / approval-gate / share-preview UX stays in one place. */}
      {manageRow && (
        <Modal
          isOpen
          onClose={() => setManageMarketId(null)}
          title={manageRow.description || `${manageRow.marketId.slice(0, 10)}...`}
          size="md"
        >
          <SupplyLiquidityWidget
            market={manageRow.market}
            marketId={manageRow.marketId}
            title="Supply / Withdraw"
            sticky={false}
          />
        </Modal>
      )}
    </div>
  );
};

// useSearchParams requires a Suspense boundary on statically rendered routes.
const Portfolio: NextPage = () => (
  <Suspense fallback={null}>
    <PortfolioInner />
  </Suspense>
);

export default Portfolio;
