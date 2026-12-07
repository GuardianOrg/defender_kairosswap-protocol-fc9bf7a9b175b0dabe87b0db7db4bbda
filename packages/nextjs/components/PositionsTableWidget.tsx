import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import ms from "ms";
import { useAccount, usePublicClient } from "wagmi";
import { ChevronDownIcon, ClipboardDocumentListIcon } from "@heroicons/react/24/outline";
import { ConnectGate } from "~~/components/ConnectGate";
import EarlyExitModal from "~~/components/EarlyExitModal";
import { useTokenSymbolCache } from "~~/components/TokenSymbolProvider";
import { CopyableHash } from "~~/components/ui/CopyableHash";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { useTokenPricesUsd } from "~~/hooks/useIndexer";
import { fx } from "~~/services/fx/fx";
import { currentThemeName } from "~~/styles/theme";
import { marketLabel } from "~~/utils/analytics";
import { getParsedError, indexerChainName } from "~~/utils/scaffold-eth";
import { getFriendlyErrorMessage } from "~~/utils/scaffold-eth/friendlyError";
import {
  MarketData,
  SwapPosition,
  netFixedRateWad,
  useCurrentReferenceRate,
  useTokenDecimals,
  useTokenSymbol,
} from "~~/utils/swapMarkets";

// The fixed leg as displayed. BUY_FIXED pays the stored swapRate, which already carries the pool
// fee. BUY_FLOATING receives the bare baseRate, with the fee priced into the floating leg it pays
// — the display deducts it from fixed instead, so both directions read their fee off the fixed leg
// and the number doubles as break-even. Uses the position's entry-locked utilFee/riskPremium, not
// today's quote.
const displayFixedRate = (swap: SwapPosition, rateType: number | undefined): bigint | undefined =>
  rateType === 0 ? swap.swapRate : netFixedRateWad(swap.baseRate, (swap.utilFee ?? 0n) + (swap.riskPremium ?? 0n));

// Market type for the component
export type Market = {
  marketId: string;
  marketData: MarketData;
};

// Position with market info
export type PositionWithMarket = {
  marketId: string;
  swapId: string;
  swap: SwapPosition;
};

// Net amount data
export type NetAmountData = {
  netAmount: bigint;
  netRecipient: number;
};

// Props for the presentational component
interface PositionsTableWidgetProps {
  markets: Market[];
  title?: string;
  // Data from parent (fetched via usePositionsData hook)
  positions: PositionWithMarket[];
  netAmounts: Record<string, NetAmountData>;
  referenceRate: number | null;
  referenceRateRaw: string | null;
  currentBlockTimestamp: number | null;
  isLoadingPositions: boolean;
  isLoadingNetAmounts: boolean;
  isLoadingReferenceRate: boolean;
  // Callback to refetch data after transactions (e.g., early exit)
  onTransactionSuccess?: () => Promise<void>;
  // Optional custom early exit handler for vault-owned swaps
  /**
   * Custom early-exit handler (vault-owned swaps). minExitAmount floors the buyer payout (0n = off).
   * Resolve `true` once the exit has executed; anything else (a rejection it caught, `false`, nothing)
   * gets no success celebration.
   */
  onEarlyExit?: (swapId: string, minExitAmount?: bigint) => Promise<boolean | void>;
  /**
   * Caller-supplied row actions (e.g. the NFT page's Wrap/Unwrap/Send). Whatever it returns
   * replaces the built-in Close/Claim for that row; return `undefined` to keep the built-ins.
   */
  renderActions?: (position: PositionWithMarket, status: string) => React.ReactNode | undefined;
  /** Optional small label under the swap ID (e.g. "NFT #3"). */
  renderIdTag?: (position: PositionWithMarket) => React.ReactNode;
  /** Content rendered between the header and the table (e.g. an authorization bar). */
  banner?: React.ReactNode;
}

// Positions Table Widget Component - PURELY PRESENTATIONAL
const PositionsTableWidget: React.FC<PositionsTableWidgetProps> = ({
  markets,
  title = "Swap Positions",
  positions,
  netAmounts,
  currentBlockTimestamp,
  isLoadingPositions,
  isLoadingNetAmounts,
  onTransactionSuccess,
  onEarlyExit,
  renderActions,
  renderIdTag,
  banner,
}) => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const marketUrl = useMarketHref();
  const theme = currentThemeName;
  const publicClient = usePublicClient({ chainId: targetNetwork.id });

  // Local UI state only
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [activePositionsTab, setActivePositionsTab] = useState<"open" | "expired">("open");

  // State for early exit modal
  const [earlyExitModal, setEarlyExitModal] = useState<{
    isOpen: boolean;
    swapId: string;
    marketId: string;
    netObligation: bigint | null;
    buyerOwes: boolean | null;
    // Total swap-token amount returned to the buyer's wallet on exit: remaining
    // collateral (after settlement) + prefunded liquidation bounty. Distinct from
    // netObligation, which is only the settlement delta. null until previewed.
    totalReturned: bigint | null;
    isLoading: boolean;
    // Human-readable reason the preview simulation reverted (friendly E-code
    // message when recognized), shown in the modal instead of a generic failure.
    errorMessage: string | null;
  }>({
    isOpen: false,
    swapId: "",
    marketId: "",
    netObligation: null,
    buyerOwes: null,
    totalReturned: null,
    isLoading: false,
    errorMessage: null,
  });

  // Derived values
  const isSingleMarket = markets.length === 1;
  const singleMarket = isSingleMarket ? markets[0] : null;

  // Get token decimals for formatting
  const { data: swapTokenDecimals } = useTokenDecimals(
    singleMarket?.marketData.swapToken || markets[0]?.marketData.swapToken || "",
    Number(targetNetwork.id),
  );

  // Indexer-sourced USD price + decimals maps, keyed by lowercase token address.
  // Used by NotionalCell to optionally annotate the token amount with its
  // USD equivalent. Degrades gracefully when the indexer isn't reachable
  // (empty maps → token-only display).
  const { priceByToken, decimalsByToken } = useTokenPricesUsd(indexerChainName(targetNetwork));

  // Per-reference-oracle index + convention, used to compute the live TWAR
  // (time-weighted average rate) for open swaps. Keyed by lowercase oracle
  // address. `fresh` distinguishes the projected-to-now index (getFreshIndex)
  // from the stored fallback, whose accrual stops at `lastUpdate` — the TWAR
  // math must end its elapsed window at the same instant the index stops.
  const [oracleIndexData, setOracleIndexData] = useState<
    Map<string, { currentIndex: bigint; convention: number; lastUpdate: number; fresh: boolean }>
  >(new Map());

  // Collect unique reference oracles across all positions in this view, each with
  // one marketId that uses it (getFreshIndex is keyed by market; the underlying
  // index it projects is oracle-scoped, so any representative market works).
  // Memoised on positions + markets, so the array identity is stable across renders
  // when those inputs don't change — safe to depend on directly in the effect below.
  const uniqueRefOracles = useMemo(() => {
    const byOracle = new Map<string, string>();
    for (const { marketId } of positions) {
      const m = markets.find(x => x.marketId === marketId)?.marketData;
      if (m?.referenceRateOracle) {
        const key = m.referenceRateOracle.toLowerCase();
        if (!byOracle.has(key)) byOracle.set(key, marketId);
      }
    }
    return Array.from(byOracle.entries()).map(([oracle, marketId]) => ({ oracle, marketId }));
  }, [positions, markets]);

  useEffect(() => {
    if (!publicClient || !targetNetwork?.id || uniqueRefOracles.length === 0) return;
    let cancelled = false;
    const fetchAll = async () => {
      const chainId = String(targetNetwork.id);
      // getOracleIndexData lives on SwapCore (Views doesn't expose it directly).
      const swapCore = (deployedContracts as any)[chainId]?.SwapCore;
      if (!swapCore?.address || !swapCore?.abi) return;
      const next = new Map<string, { currentIndex: bigint; convention: number; lastUpdate: number; fresh: boolean }>();
      await Promise.all(
        uniqueRefOracles.map(async ({ oracle, marketId }) => {
          try {
            const res = (await publicClient.readContract({
              address: swapCore.address,
              abi: swapCore.abi,
              functionName: "getOracleIndexData",
              args: [oracle as `0x${string}`],
            })) as readonly [bigint, bigint, number, bigint];
            // Prefer the index projected to the current block: the stored index
            // only advances when a transaction touches the oracle, so on a quiet
            // market it lags `now` and would understate the TWAR. Fall back to
            // the stored value (accurate through `lastUpdate`) when the
            // projection reverts, e.g. during a reference-oracle outage.
            let currentIndex = res[0];
            let fresh = false;
            try {
              currentIndex = (await publicClient.readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "getFreshIndex",
                args: [marketId as `0x${string}`],
              })) as bigint;
              fresh = true;
            } catch {
              // keep the stored index
            }
            next.set(oracle, { currentIndex, convention: Number(res[2]), lastUpdate: Number(res[1]), fresh });
          } catch (err) {
            console.warn(`[TWAR] getOracleIndexData failed for ${oracle}:`, err);
          }
        }),
      );
      if (!cancelled) setOracleIndexData(next);
    };
    fetchAll();
    return () => {
      cancelled = true;
    };
    // currentBlockTimestamp tick refreshes the indices on the same cadence as the
    // rest of the live data (every ~12s via usePositionsData).
  }, [uniqueRefOracles, publicClient, targetNetwork?.id, currentBlockTimestamp]);

  // Hook for writing to SwapCore contract
  const { writeContractAsync: writeSwapCoreAsync, isMining: isWritingSwapCore } = useScaffoldWriteContract({
    contractName: "SwapCore",
  });
  // Early-exit submit lock. The write hook's own lock covers the direct SwapCore path, but the
  // vault path (`onEarlyExit`) is the caller's — hold the modal's Confirm for the whole await
  // either way so a re-click can't queue a second exitSwapEarly behind the first.
  const exitLock = useRef(false);
  const [isExitPending, setIsExitPending] = useState(false);

  // Token identity for the early-exit modal's swap (opened for one swap at a time).
  // Decimals resolve from the swap's own market token via the indexer-sourced
  // `decimalsByToken` map (the same per-row source PnLCell/NotionalCell use), so the
  // modal is correct even in multi-market portfolio/vault views where the opened
  // swap's token differs from markets[0]; falls back to markets[0]'s decimals.
  const modalSwapToken = markets.find(m => m.marketId === earlyExitModal.marketId)?.marketData.swapToken;
  const modalDecimals =
    (modalSwapToken ? decimalsByToken.get(modalSwapToken.toLowerCase()) : undefined) ??
    (Array.isArray(swapTokenDecimals) ? swapTokenDecimals[0] : swapTokenDecimals);
  const { symbol: modalSwapSymbol } = useTokenSymbol(modalSwapToken);

  // marketLabel() of a row's market for its transaction events. The symbol comes from the cache the rows'
  // own symbol reads fill (no extra RPC reads); one not cached yet leaves the market off. No product: the
  // same table lists swaps from more than one product. Never throws, so it can't stop the write it labels.
  const tokenSymbols = useTokenSymbolCache();
  const txMarket = (marketId: string): string | undefined => {
    try {
      const market = markets.find(m => m.marketId === marketId)?.marketData;
      if (!market) return undefined;
      const symbol = tokenSymbols?.getSymbol(`${targetNetwork.id}:${market.swapToken.toLowerCase()}`);
      return marketLabel(symbol, market.swapTerm, market.rateType);
    } catch {
      return undefined;
    }
  };

  const formatTimeLeft = (entryTimestamp: bigint | undefined, swapTerm: bigint | undefined) => {
    if (!entryTimestamp || !swapTerm || !currentBlockTimestamp) return "-";

    const expirySec = Number(entryTimestamp) + Number(swapTerm);
    const timeLeftSec = expirySec - currentBlockTimestamp;

    if (timeLeftSec <= 0) return "Expired";

    try {
      return ms(timeLeftSec * 1000, { long: true });
    } catch {
      return "-";
    }
  };

  const formatSwapRate = (val: bigint | undefined) => {
    if (val === undefined) return "-";
    try {
      const rateInWad = Number(val);
      const rateAsDecimal = rateInWad / 10 ** 18;
      return new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(rateAsDecimal);
    } catch {
      return val.toString();
    }
  };

  // Compute the live TWAR for an open swap: annualized average floating rate
  // between entry and now, in signed WAD. Mirrors SwapFormulas.deriveRateFromIndex.
  // Returns null when we don't have enough data (oracle not yet fetched, or zero elapsed).
  const computeTwarPct = (swap: SwapPosition, market?: MarketData): number | null => {
    if (!market || !currentBlockTimestamp) return null;
    const oracleData = oracleIndexData.get(market.referenceRateOracle.toLowerCase());
    if (!oracleData) return null;
    const entryIndex = swap.entryFloatingIndex;
    if (!entryIndex || entryIndex === 0n) return null;
    // Elapsed window must end where the index's accrual ends: `now` for a
    // projected (fresh) index, `lastUpdate` for the stored fallback. Mixing a
    // stale index with a to-now window deflates the average.
    const endTimestamp = oracleData.fresh
      ? currentBlockTimestamp
      : Math.min(currentBlockTimestamp, oracleData.lastUpdate);
    const elapsed = endTimestamp - Number(swap.entryTimestamp);
    if (elapsed <= 0) return null;
    const ratio = Number(oracleData.currentIndex) / Number(entryIndex);
    if (ratio <= 0) return null;
    const YEAR = 31_536_000;
    let rate: number;
    if (oracleData.convention === 2) {
      // SpotCompoundRate: rate = ln(ratio) × YEAR / elapsed
      rate = (Math.log(ratio) * YEAR) / elapsed;
    } else {
      // Cumulative / SpotRate share the linear form; SpotRate gets a correction below.
      rate = ((ratio - 1) * YEAR) / elapsed;
      if (oracleData.convention === 1) {
        // SpotRate correction: corrected = rate × entryIndex / INITIAL_INDEX (RAY)
        const INITIAL_INDEX = 1e27;
        const sign = rate < 0 ? -1 : 1;
        rate = (sign * (Math.abs(rate) * Number(entryIndex))) / INITIAL_INDEX;
      }
    }
    return rate;
  };

  const formatTwar = (swap: SwapPosition, market?: MarketData): string => {
    const rate = computeTwarPct(swap, market);
    if (rate === null) return "...";
    return new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(rate);
  };

  const getSwapStatus = (swap: SwapPosition | null, market?: MarketData) => {
    if (!swap || !currentBlockTimestamp) return "...";

    const entryTimestamp = Number(swap.entryTimestamp);
    const swapTerm = market?.swapTerm ? Number(market.swapTerm) : 0;

    if (!market || swapTerm === 0) {
      return "Unknown";
    }

    const expiryTimestamp = entryTimestamp + swapTerm;
    const isExpired = currentBlockTimestamp > expiryTimestamp;
    const hasEarlyExit = swap.isEarlyExit;

    if (swap.liquidated) return "Liquidated";
    if (hasEarlyExit) return "Exit";
    if (isExpired) {
      return swap.settled ? "Settled" : "Expired";
    }
    if (swap.settled) return "Closed";
    return "Open";
  };

  const getSwapType = (swap: SwapPosition | null, market?: MarketData) => {
    if (!swap || !market) return "-";
    return market.rateType === 0 ? "FIXED" : "VARIABLE";
  };

  // Filter positions
  const openPositions = positions.filter(({ swap, marketId }) => {
    const market = markets.find(m => m.marketId === marketId)?.marketData;
    const status = getSwapStatus(swap, market);
    return swap && status === "Open" && !swap.liquidated;
  });

  const expiredPositions = positions.filter(({ swap, marketId }) => {
    const market = markets.find(m => m.marketId === marketId)?.marketData;
    const status = getSwapStatus(swap, market);
    return swap && (status === "Expired" || status === "Settled" || status === "Exit" || swap.liquidated);
  });

  // Sort positions by entry timestamp (newest first)
  const sortByTimestamp = (a: { swap: SwapPosition }, b: { swap: SwapPosition }) => {
    return Number(b.swap.entryTimestamp) - Number(a.swap.entryTimestamp);
  };

  const sortedOpenPositions = [...openPositions].sort(sortByTimestamp);
  const sortedExpiredPositions = [...expiredPositions].sort(sortByTimestamp);

  const openPositionsCount = sortedOpenPositions.length;
  const expiredPositionsCount = sortedExpiredPositions.length;
  const filteredPositions = activePositionsTab === "open" ? sortedOpenPositions : sortedExpiredPositions;

  const hasClaimableSwaps = sortedExpiredPositions.some(({ swap, marketId }) => {
    const market = markets.find(m => m.marketId === marketId)?.marketData;
    const status = getSwapStatus(swap, market);
    return status === "Expired";
  });

  // Closing early is a market-level permission (Market.earlyExitAllowed); where it is off, the
  // position must be held to maturity and closeSwap reverts, so the row offers no action at all.
  // Mirrors hasClaimableSwaps: the Actions column only exists if some row can actually fill it —
  // across a multi-market portfolio that can be true for some markets and not others, so the
  // column is gated on "any", and the button itself on the row's own market.
  const hasClosableSwaps = sortedOpenPositions.some(({ swap, marketId }) => {
    const market = markets.find(m => m.marketId === marketId)?.marketData;
    return getSwapStatus(swap, market) === "Open" && market?.earlyExitAllowed;
  });

  // Custom actions for a row, or undefined when the row keeps the built-in Close/Claim.
  const customActions = (position: PositionWithMarket) => {
    if (!renderActions) return undefined;
    const market = markets.find(m => m.marketId === position.marketId)?.marketData;
    return renderActions(position, getSwapStatus(position.swap, market));
  };
  const hasCustomActions = filteredPositions.some(p => customActions(p) !== undefined);

  const showActionsColumn =
    hasCustomActions ||
    (activePositionsTab === "open" && hasClosableSwaps) ||
    (activePositionsTab === "expired" && hasClaimableSwaps);
  // The <th>s below: nine shared, TWAR (one market) or Market (several), and Actions when shown.
  const columnCount = 10 + (showActionsColumn ? 1 : 0);

  const toggleExpanded = (swapId: string) => {
    const newExpanded = new Set(expandedRows);
    if (newExpanded.has(swapId)) {
      newExpanded.delete(swapId);
    } else {
      newExpanded.add(swapId);
    }
    setExpandedRows(newExpanded);
  };

  // Handle opening the early exit modal
  const handleOpenEarlyExitModal = async (marketId: string, swapId: string) => {
    if (!publicClient || !targetNetwork?.id) return;

    setEarlyExitModal({
      isOpen: true,
      swapId,
      marketId,
      netObligation: null,
      buyerOwes: null,
      totalReturned: null,
      isLoading: true,
      errorMessage: null,
    });

    try {
      const chainId = String(targetNetwork.id);
      const swapCore = (deployedContracts as any)[chainId]?.SwapCore;

      if (!swapCore?.address || !swapCore?.abi) {
        throw new Error("SwapCore contract not found");
      }

      const { result } = await publicClient.simulateContract({
        address: swapCore.address,
        abi: swapCore.abi,
        functionName: "exitSwapEarly",
        args: [[{ swapId: swapId as `0x${string}`, minExitAmount: BigInt(0) }], connectedAddress],
        account: connectedAddress,
      });

      // Return type: SettlementResult[] — array of { settlementAmount, netRecipient }
      const results = result as readonly { settlementAmount: bigint; netRecipient: number }[];
      if (results && results.length > 0) {
        const settlementAmount = results[0].settlementAmount;
        const buyerOwes = Number(results[0].netRecipient) === 0; // 0 = LP receives = buyer owes

        // Reconstruct the total returned to the buyer's wallet, mirroring
        // Utils.settleSwap: collateralBalance is credited/debited by settlementAmount,
        // then (remaining collateral + liquidationBounty) is released. settlementAmount
        // is already capped at available collateral, so the debited path never underflows.
        const swap = positions.find(p => p.swapId === swapId)?.swap;
        let totalReturned: bigint | null = null;
        if (swap) {
          const remainingCollateral = buyerOwes
            ? swap.collateralBalance - settlementAmount
            : swap.collateralBalance + settlementAmount;
          totalReturned = remainingCollateral + swap.liquidationBounty;
        }

        setEarlyExitModal({
          isOpen: true,
          swapId,
          marketId,
          netObligation: settlementAmount,
          buyerOwes,
          totalReturned,
          isLoading: false,
          errorMessage: null,
        });
      }
    } catch (error) {
      console.error("Error fetching early exit preview:", error);
      setEarlyExitModal(prev => ({
        ...prev,
        isLoading: false,
        errorMessage: getFriendlyErrorMessage(error) ?? getParsedError(error),
      }));
    }
  };

  const handleCloseEarlyExitModal = () => {
    setEarlyExitModal({
      isOpen: false,
      swapId: "",
      marketId: "",
      netObligation: null,
      buyerOwes: null,
      totalReturned: null,
      isLoading: false,
      errorMessage: null,
    });
  };

  const handleConfirmEarlyExit = async (minExitAmount: bigint) => {
    if (exitLock.current) return;
    exitLock.current = true;
    setIsExitPending(true);
    try {
      // Use custom early exit handler if provided (for vault-owned swaps)
      let executed: boolean;
      if (onEarlyExit) {
        executed = (await onEarlyExit(earlyExitModal.swapId, minExitAmount)) === true;
      } else {
        // Default: direct SwapCore call for user-owned swaps. minExitAmount floors the
        // total buyer payout (E552 on breach; 0n = protection off), derived in the modal
        // from the previewed total-returned minus the user's slippage tolerance.
        // No hash: queued in a Safe behind other owners, so nothing to celebrate yet.
        executed = !!(await (writeSwapCoreAsync as any)(
          {
            functionName: "exitSwapEarly",
            args: [[{ swapId: earlyExitModal.swapId, minExitAmount }], connectedAddress],
          },
          { analytics: { action: "exit_early", market: txMarket(earlyExitModal.marketId) } },
        ));
      }
      if (executed) fx.celebrate("swapClosed");
      handleCloseEarlyExitModal();
      // Refetch indexer data after successful early exit. The write helper
      // already waited for the receipt; this brief pause lets Ponder ingest
      // the SwapClosed event before we refetch so closure fields are present.
      if (onTransactionSuccess) {
        await new Promise(r => setTimeout(r, 1500));
        await onTransactionSuccess();
      }
    } catch (error) {
      console.error("Failed to close swap:", error);
    } finally {
      exitLock.current = false;
      setIsExitPending(false);
    }
  };

  const handleClaim = async (marketId: string, swapId: string) => {
    try {
      const hash = await writeSwapCoreAsync(
        {
          functionName: "makePayment",
          args: [[swapId]] as any,
        },
        { analytics: { action: "settle", market: txMarket(marketId) } },
      );
      if (hash) fx.celebrate("claimed");
      // useScaffoldWriteContract already waited for the receipt;
      // brief pause lets Ponder ingest the SwapClosed event so the
      // refetch picks up closure fields (buyerCollateralReleased,
      // floatingRate, closureType, etc.) on the first try.
      if (onTransactionSuccess) {
        await new Promise(r => setTimeout(r, 1500));
        await onTransactionSuccess();
      }
    } catch (error) {
      console.error("Failed to settle swap:", error);
    }
  };

  const isLoading = isLoadingPositions;
  const emptyMessage = (
    <>
      <div className="text-4xl mb-2 max-lg:hidden">📋</div>
      <span className="mx-auto mb-3 grid size-14 place-items-center rounded-2xl bg-primary/10 text-primary lg:hidden">
        <ClipboardDocumentListIcon className="size-7" aria-hidden="true" />
      </span>
      <p>{activePositionsTab === "open" ? "No open positions" : "No expired or settled positions"}</p>
      {activePositionsTab === "open" && (
        <p className="text-sm">Your positions will appear here when you start trading</p>
      )}
      {/* Phones/tablets: a real Connect button rather than a text-only prompt. ConnectGate renders
          nothing further once connected, and keeps the geofence + Terms gates in front of it. */}
      {!connectedAddress && (
        <div className="mx-auto mt-5 w-full max-w-sm lg:hidden">
          <ConnectGate className="w-full h-[3.25rem] text-base">{() => null}</ConnectGate>
        </div>
      )}
    </>
  );

  return (
    <div className={`positions-widget positions-widget--${theme} card`}>
      <div className="card-body">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between mb-4">
          <h3 className="positions-widget__title">{title}</h3>
          {/* Full width until lg so both tabs share the row evenly and neither label wraps. */}
          <div role="tablist" className="tabs tabs-boxed flex-nowrap w-full lg:w-auto">
            <button
              role="tab"
              aria-selected={activePositionsTab === "open"}
              className={`tab flex-1 lg:flex-none whitespace-nowrap ${activePositionsTab === "open" ? "tab-active" : ""}`}
              onClick={() => setActivePositionsTab("open")}
            >
              {/* Title above already says "Positions"; the short label keeps both tabs on one row at 320px */}
              <span className="sm:hidden">Open</span>
              <span className="hidden sm:inline">Open Positions</span>&nbsp;({openPositionsCount})
            </button>
            <button
              role="tab"
              aria-selected={activePositionsTab === "expired"}
              className={`tab flex-1 lg:flex-none whitespace-nowrap ${activePositionsTab === "expired" ? "tab-active" : ""}`}
              onClick={() => setActivePositionsTab("expired")}
            >
              Expired ({expiredPositionsCount})
            </button>
          </div>
        </div>

        {banner}

        {/* Phones: one grouped card per position instead of a 10-column table that has to be
            scrolled sideways. Tapping the card body expands the same details panel the table
            row does; actions sit on their own row so they never nest inside the tap target. */}
        <div className="md:hidden">
          {isLoading ? (
            <div className="text-center py-8">
              <div className="loading loading-spinner loading-md"></div>
              <p className="mt-2">Loading positions...</p>
            </div>
          ) : filteredPositions.length > 0 ? (
            <ul className="flex flex-col gap-3">
              {filteredPositions.map(({ marketId, swapId, swap }) => {
                const market = markets.find(m => m.marketId === marketId)?.marketData;
                const status = getSwapStatus(swap, market);
                const isClosed = swap.settled || !!swap.liquidated || swap.isEarlyExit;
                const expanded = expandedRows.has(swapId);
                const rowActions = customActions({ marketId, swapId, swap });
                const hasRowActions = rowActions !== undefined;
                const canClose =
                  !hasRowActions && activePositionsTab === "open" && status === "Open" && market?.earlyExitAllowed;
                const canClaim = !hasRowActions && activePositionsTab === "expired" && status === "Expired";
                return (
                  <li key={swapId} className="rounded-2xl bg-base-content/[0.04] overflow-hidden">
                    <button
                      type="button"
                      className="list-row-press w-full text-left px-4 pt-3 pb-2"
                      onClick={() => toggleExpanded(swapId)}
                      aria-expanded={expanded}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className={`badge ${market?.rateType === 0 ? "badge-secondary" : "badge-primary"}`}>
                          Paying {getSwapType(swap, market).toLowerCase()}
                        </span>
                        <span className={`badge ${statusBadgeClass(status)}`}>{status}</span>
                      </div>
                      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm tabular-nums">
                        <div>
                          <dt className="text-xs text-base-content/60">Notional</dt>
                          <dd>
                            <NotionalCell
                              amount={swap.notionalAmount}
                              swapToken={market?.swapToken}
                              priceByToken={priceByToken}
                              decimalsByToken={decimalsByToken}
                            />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Fixed rate</dt>
                          <dd className="font-mono">{formatSwapRate(displayFixedRate(swap, market?.rateType))}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Variable rate</dt>
                          <dd className="font-mono">
                            <VariableRateCell marketId={marketId} formatRate={formatSwapRate} />
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-base-content/60">Collateral</dt>
                          <dd>
                            <CollateralBalanceCell
                              collateralBalance={swap.collateralBalance}
                              swapToken={market?.swapToken}
                              decimalsByToken={decimalsByToken}
                            />
                          </dd>
                        </div>
                        {isSingleMarket ? (
                          <div>
                            <dt className="text-xs text-base-content/60">TWAR</dt>
                            <dd className="font-mono">
                              {swap.floatingRate !== undefined
                                ? formatSignedRate(swap.floatingRate)
                                : isClosed
                                  ? "..."
                                  : formatTwar(swap, market)}
                            </dd>
                          </div>
                        ) : (
                          <div>
                            <dt className="text-xs text-base-content/60">Expiry</dt>
                            <dd>{formatTimeLeft(swap.entryTimestamp, market?.swapTerm)}</dd>
                          </div>
                        )}
                        <div>
                          <dt className="text-xs text-base-content/60">Entry</dt>
                          <dd>{formatEntryDate(swap.entryTimestamp)}</dd>
                        </div>
                        {isSingleMarket && (
                          <div>
                            <dt className="text-xs text-base-content/60">Expiry</dt>
                            <dd>{formatTimeLeft(swap.entryTimestamp, market?.swapTerm)}</dd>
                          </div>
                        )}
                      </dl>
                      <span className="mt-2 flex items-center justify-center text-base-content/40" aria-hidden="true">
                        <ChevronDownIcon className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
                      </span>
                      <span className="sr-only">{expanded ? "Hide swap details" : "Show swap details"}</span>
                    </button>
                    <div className="flex items-center justify-between gap-3 border-t border-base-content/10 px-4 py-2">
                      <div className="flex items-center gap-2 text-xs text-base-content/60">
                        Swap ID
                        <SwapIdCopyButton swapId={swapId} />
                        {renderIdTag?.({ marketId, swapId, swap })}
                      </div>
                      <div className="flex items-center gap-2">
                        {rowActions}
                        {canClose && (
                          <button
                            className="btn btn-sm btn-outline btn-error min-h-11! min-w-20"
                            onClick={() => handleOpenEarlyExitModal(marketId, swapId)}
                          >
                            Close
                          </button>
                        )}
                        {canClaim && (
                          <button
                            className="btn btn-sm btn-success min-h-11! min-w-20"
                            disabled={isWritingSwapCore}
                            onClick={() => handleClaim(marketId, swapId)}
                          >
                            Claim
                          </button>
                        )}
                        {!isSingleMarket && (
                          <Link href={marketUrl(marketId)} className="btn btn-sm btn-primary min-h-11! min-w-20">
                            View
                          </Link>
                        )}
                      </div>
                    </div>
                    {expanded && (
                      <SwapDetailsPanel
                        swap={swap}
                        market={market}
                        formatRate={formatSwapRate}
                        priceByToken={priceByToken}
                        decimalsByToken={decimalsByToken}
                        twarLabel={swap.floatingRate === undefined && !isClosed ? formatTwar(swap, market) : null}
                        netAmountData={netAmounts[swapId]}
                        isLoadingNetAmounts={isLoadingNetAmounts}
                      />
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="text-center px-4 py-8 text-base-content/60">{emptyMessage}</div>
          )}
        </div>

        {/* @container lets full-width rows (loading/empty/details) size to the visible
            scroll viewport (100cqw) and stay pinned while the columns scroll on tablets.
            On desktop the table is w-full, so 100cqw equals the table width. */}
        <div className="hidden md:block overflow-x-auto @container">
          <table className="table table-zebra table-readable w-full">
            <thead>
              <tr>
                <th>ID</th>
                <th>Paying</th>
                <th>Collateral</th>
                <th>Notional</th>
                {isSingleMarket && <th title="Time-Weighted Average Rate so far">TWAR</th>}
                <th>Fixed Rate</th>
                <th title="The market's current variable rate">Variable Rate</th>
                <th>Entry</th>
                <th>Expiry</th>
                <th>Status</th>
                {showActionsColumn && <th>Actions</th>}
                {!isSingleMarket && <th>Market</th>}
              </tr>
            </thead>
            <tbody>
              {isLoading ? (
                <tr>
                  <td colSpan={columnCount} className="p-0!">
                    <div className="sticky left-0 w-[100cqw] text-center py-8">
                      <div className="loading loading-spinner loading-md"></div>
                      <p className="mt-2">Loading positions...</p>
                    </div>
                  </td>
                </tr>
              ) : filteredPositions && filteredPositions.length > 0 ? (
                filteredPositions.map(({ marketId, swapId, swap }) => {
                  const market = markets.find(m => m.marketId === marketId)?.marketData;
                  const status = getSwapStatus(swap, market);
                  // On-chain closure flags. If any is set, the contract considers the swap
                  // closed and floatingRate is the realized value — but there's a brief
                  // window between the closing tx mining and Ponder ingesting SwapClosed
                  // where floatingRate is still undefined. During that window we must NOT
                  // fall through to formatTwar, which would compute a moving live rate on
                  // a settled position.
                  const isClosed = swap.settled || !!swap.liquidated || swap.isEarlyExit;
                  const rowActions = customActions({ marketId, swapId, swap });
                  const hasRowActions = rowActions !== undefined;

                  return (
                    <React.Fragment key={swapId}>
                      <tr
                        className={`cursor-pointer hover:bg-base-200 ${expandedRows.has(swapId) ? "bg-base-200" : ""}`}
                        onClick={() => toggleExpanded(swapId)}
                        title="Click to toggle swap details"
                      >
                        <td>
                          <SwapIdCopyButton swapId={swapId} />
                          {renderIdTag?.({ marketId, swapId, swap })}
                        </td>
                        <td>
                          <span className={`badge ${market?.rateType === 0 ? "badge-secondary" : "badge-primary"}`}>
                            {getSwapType(swap, market)}
                          </span>
                        </td>
                        <td>
                          <CollateralBalanceCell
                            collateralBalance={swap.collateralBalance}
                            swapToken={market?.swapToken}
                            decimalsByToken={decimalsByToken}
                          />
                        </td>
                        <td>
                          <NotionalCell
                            amount={swap.notionalAmount}
                            swapToken={market?.swapToken}
                            priceByToken={priceByToken}
                            decimalsByToken={decimalsByToken}
                          />
                        </td>
                        {isSingleMarket && (
                          <td>
                            {swap.floatingRate !== undefined
                              ? // Closed swap — show the realized floating rate captured at settlement.
                                formatSignedRate(swap.floatingRate)
                              : isClosed
                                ? // Closed on-chain, indexer hasn't backfilled floatingRate yet.
                                  "..."
                                : // Open swap — compute live TWAR from entry/current indices.
                                  formatTwar(swap, market)}
                          </td>
                        )}
                        <td>{formatSwapRate(displayFixedRate(swap, market?.rateType))}</td>
                        <td>
                          <VariableRateCell marketId={marketId} formatRate={formatSwapRate} />
                        </td>
                        <td>{formatEntryDate(swap.entryTimestamp)}</td>
                        <td>{formatTimeLeft(swap.entryTimestamp, market?.swapTerm)}</td>
                        <td>
                          <span className={`badge ${statusBadgeClass(status)}`}>{status}</span>
                        </td>
                        {showActionsColumn && hasRowActions && (
                          <td>
                            <div className="flex items-center gap-2" onClick={e => e.stopPropagation()}>
                              {rowActions}
                            </div>
                          </td>
                        )}
                        {showActionsColumn && !hasRowActions && activePositionsTab === "open" && (
                          <td>
                            {status === "Open" && market?.earlyExitAllowed && (
                              <button
                                className="btn btn-sm btn-outline btn-error"
                                onClick={e => {
                                  e.stopPropagation();
                                  handleOpenEarlyExitModal(marketId, swapId);
                                }}
                                title="Close this swap position"
                              >
                                Close
                              </button>
                            )}
                          </td>
                        )}
                        {showActionsColumn && !hasRowActions && activePositionsTab === "expired" && (
                          <td>
                            {status === "Expired" && (
                              <button
                                className="btn btn-sm btn-success"
                                disabled={isWritingSwapCore}
                                onClick={e => {
                                  e.stopPropagation();
                                  handleClaim(marketId, swapId);
                                }}
                                title="Claim collateral and profits from this swap"
                              >
                                Claim
                              </button>
                            )}
                          </td>
                        )}
                        {!isSingleMarket && (
                          <td>
                            <div onClick={e => e.stopPropagation()}>
                              <Link href={marketUrl(marketId)} className="btn btn-sm btn-primary">
                                View
                              </Link>
                            </div>
                          </td>
                        )}
                      </tr>
                      {expandedRows.has(swapId) && (
                        <tr>
                          <td colSpan={columnCount} className="p-0!">
                            <div className="sticky left-0 w-[100cqw]">
                              <SwapDetailsPanel
                                swap={swap}
                                market={market}
                                formatRate={formatSwapRate}
                                priceByToken={priceByToken}
                                decimalsByToken={decimalsByToken}
                                twarLabel={
                                  swap.floatingRate === undefined && !isClosed ? formatTwar(swap, market) : null
                                }
                                netAmountData={netAmounts[swapId]}
                                isLoadingNetAmounts={isLoadingNetAmounts}
                              />
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={columnCount} className="p-0!">
                    <div className="sticky left-0 w-[100cqw] text-center px-4 py-8 text-base-content/60">
                      {emptyMessage}
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <EarlyExitModal
        isOpen={earlyExitModal.isOpen}
        isLoading={earlyExitModal.isLoading}
        isSubmitting={isExitPending || isWritingSwapCore}
        swapId={earlyExitModal.swapId}
        netObligation={earlyExitModal.netObligation}
        buyerOwes={earlyExitModal.buyerOwes}
        totalReturned={earlyExitModal.totalReturned}
        errorMessage={earlyExitModal.errorMessage}
        decimals={modalDecimals}
        symbol={modalSwapSymbol}
        onClose={handleCloseEarlyExitModal}
        onConfirm={handleConfirmEarlyExit}
      />
    </div>
  );
};

// Map closureType (0=settled, 1=earlyExit, 2=liquidated) to a user-readable label.
// Falls back to inference from boolean flags for positions where closureType
// isn't populated (e.g. market detail page reads on-chain, not indexer).
export function statusBadgeClass(status: string): string {
  if (status === "Open") return "badge-success";
  if (status === "Expired") return "badge-warning";
  if (status === "Settled") return "badge-info";
  if (status === "Exit" || status === "Liquidated") return "badge-error";
  return "badge-neutral";
}

function formatEntryDate(entryTimestamp: bigint | undefined): string {
  if (!entryTimestamp) return "-";
  return new Date(Number(entryTimestamp) * 1000).toLocaleString(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function getClosureLabel(swap: SwapPosition): string | null {
  if (swap.closureType === 0) return "Settled at expiry";
  if (swap.closureType === 1) return "Early exit";
  if (swap.closureType === 2) return "Liquidated";
  if (swap.liquidated) return "Liquidated";
  if (swap.isEarlyExit) return "Early exit";
  if (swap.settled) return "Settled at expiry";
  return null;
}

// Format a signed WAD rate (1e18 scale) as a percent — `floatingRate` from the
// SwapClosed event can be negative.
function formatSignedRate(val: bigint | undefined): string {
  if (val === undefined || val === null) return "-";
  const negative = val < 0n;
  const abs = negative ? -val : val;
  const decimal = Number(abs) / 1e18;
  const formatted = new Intl.NumberFormat("en-US", {
    style: "percent",
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  }).format(decimal);
  return negative ? `-${formatted}` : formatted;
}

export function DetailField({
  label,
  value,
  hint,
  highlight,
}: {
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  highlight?: "success" | "error" | "warning";
}) {
  const valueColor =
    highlight === "success"
      ? "text-success"
      : highlight === "error"
        ? "text-error"
        : highlight === "warning"
          ? "text-warning"
          : "";
  return (
    <div className="bg-base-200 p-3 rounded">
      <div className="text-xs uppercase tracking-wide text-base-content/60">{label}</div>
      <div className={`font-mono text-sm mt-1 ${valueColor}`}>{value}</div>
      {hint !== undefined && hint !== null && <div className="text-xs text-base-content/50 mt-0.5">{hint}</div>}
    </div>
  );
}

// User-facing swap details panel. Reveals the per-position fee, settlement, and
// realized-rate data the indexer captures but the main row doesn't have space
// for. Sections gracefully omit when the source data is missing (e.g. market
// detail page reads positions on-chain and won't have closure fields).
function SwapDetailsPanel({
  swap,
  market,
  formatRate,
  priceByToken,
  decimalsByToken,
  twarLabel,
  netAmountData,
  isLoadingNetAmounts,
}: {
  swap: SwapPosition;
  market?: MarketData;
  formatRate: (val: bigint | undefined) => string;
  priceByToken: Map<string, number>;
  decimalsByToken: Map<string, number>;
  /** Pre-formatted TWAR string for the open-swap case. Null for closed swaps
   *  (where the realized `floatingRate` lives in the Settlement section). */
  twarLabel: string | null;
  /** Live net-amount data for open swaps (drives unrealized P&L). Undefined for
   *  closed swaps (which compute P&L from on-chain settlement fields instead). */
  netAmountData?: NetAmountData;
  isLoadingNetAmounts?: boolean;
}) {
  const closureLabel = getClosureLabel(swap);
  // A swap is "closed" if EITHER the indexer captured closure fields (closureType /
  // closedTimestamp from the SwapClosed event) OR the on-chain struct flags say so
  // (settled / liquidated / isEarlyExit from a raw chain read via usePositionsData).
  // Without the on-chain-flag fallback, any caller that doesn't enrich with indexer
  // data would render settled positions as Open and hide the Settlement section.
  const hasClosure =
    swap.closureType !== undefined ||
    swap.closedTimestamp !== undefined ||
    swap.settled ||
    !!swap.liquidated ||
    swap.isEarlyExit;
  const { symbol: swapTokenSymbol } = useTokenSymbol(market?.swapToken);

  // P&L for the headline card. Mirrors the formula that previously lived in
  // the main row's P/L column:
  //   open swap → unrealized, from the live netAmount hook
  //   closed swap → realized, from settlement fields:
  //     normal settle / early exit: ±totalPaymentsMade
  //     buyer liquidation:          −(totalPaymentsMade + bounty)
  //     pool liquidation:           +totalPaymentsMade (bounty refunded)
  const pnlCard = (() => {
    if (!hasClosure) {
      if (!netAmountData) {
        return <span className="font-mono text-sm text-base-content/60">{isLoadingNetAmounts ? "..." : "-"}</span>;
      }
      const isLoss = netAmountData.netRecipient === 0;
      return (
        <PnLCell
          amount={netAmountData.netAmount}
          isLoss={isLoss}
          swapToken={market?.swapToken}
          decimalsByToken={decimalsByToken}
          priceByToken={priceByToken}
          showUsd
          neutralLoss
        />
      );
    }
    const netSettlement = swap.netSettlement;
    // netRecipient is written atomically with netSettlement by the SwapClosed handler, but it's
    // still required to classify a buyer-side liquidation — require both so a missing netRecipient
    // can't silently drop the bounty adjustment and overstate P&L.
    if (netSettlement === undefined || swap.netRecipient === undefined) {
      return <span className="font-mono text-sm text-base-content/60">-</span>;
    }
    // Authoritative signed realized transfer (buyer perspective) from SwapClosed. A buyer-side
    // liquidation also loses the liquidationBounty, paid to the liquidator outside the settlement
    // transfer. closureType is a newer field — fall back to the status-derived `liquidated` flag so
    // the bounty adjustment isn't silently skipped on legacy/partially-indexed rows.
    const isLiquidation = swap.closureType === 2 || (swap.closureType === undefined && swap.liquidated);
    const buyerLiquidated = isLiquidation && swap.netRecipient === 0;
    const liquidationBounty = swap.liquidationBounty ?? 0n;
    const pnl = buyerLiquidated ? netSettlement - liquidationBounty : netSettlement;
    const isLoss = pnl < 0n;
    return (
      <PnLCell
        amount={isLoss ? -pnl : pnl}
        isLoss={isLoss}
        swapToken={market?.swapToken}
        decimalsByToken={decimalsByToken}
        priceByToken={priceByToken}
        showUsd
        neutralLoss
      />
    );
  })();

  const entryDate = swap.entryTimestamp ? new Date(Number(swap.entryTimestamp) * 1000).toLocaleString() : "-";
  const closedDate = swap.closedTimestamp ? new Date(Number(swap.closedTimestamp) * 1000).toLocaleString() : null;

  // Render a token-denominated amount in this swap's token units. The
  // "headline" balances (notional, collateral posted, pool collateral,
  // liquidation bounty) also get a USD annotation when the indexer has a
  // price; everything else stays token-only since the USD value isn't
  // informative for tiny fee amounts.
  const tokenAmount = (amount: bigint | undefined, showUsd = false) => (
    <NotionalCell
      amount={amount}
      swapToken={market?.swapToken}
      priceByToken={priceByToken}
      decimalsByToken={decimalsByToken}
      showUsd={showUsd}
    />
  );

  // Plain-text token-amount formatter for use inside hint sentences (where a
  // React component would be awkward). Compact number + token symbol when the
  // ERC20 contract read has resolved.
  const tokenAmountText = (amount: bigint | undefined): string => {
    if (amount === undefined || !market?.swapToken) return "-";
    const decimals = decimalsByToken.get(market.swapToken.toLowerCase());
    if (decimals === undefined || decimals <= 0) return amount.toString();
    const value = Number(amount) / 10 ** decimals;
    const compact = new Intl.NumberFormat("en-US", {
      notation: "compact",
      maximumFractionDigits: 2,
      compactDisplay: "short",
    }).format(value);
    return swapTokenSymbol ? `${compact} ${swapTokenSymbol}` : compact;
  };

  return (
    <div className="bg-base-300 p-4">
      {/* P&L headline */}
      <div className="mb-4">
        <h4 className="text-sm font-semibold uppercase tracking-wide text-base-content/70 mb-2">P&amp;L</h4>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2">
          <DetailField label={hasClosure ? "Net Payments" : "Unrealized Net Payments"} value={pnlCard} />
        </div>
      </div>

      {/* Entry */}
      <div className="mb-4">
        <h4 className="text-sm font-semibold uppercase tracking-wide text-base-content/70 mb-2">Entry</h4>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
          <DetailField label="Notional" value={tokenAmount(swap.notionalAmount, true)} />
          <DetailField label="Collateral posted" value={tokenAmount(swap.collateralBalance, true)} />
          <DetailField label="Pool collateral" value={tokenAmount(swap.poolCollateralBacking, true)} />
          <DetailField
            label={market?.rateType === 0 ? "Fixed rate (paying)" : "Fixed rate (receiving)"}
            value={formatRate(displayFixedRate(swap, market?.rateType))}
          />
          <DetailField label="Entry time" value={entryDate} />
          {swap.marketId && <DetailField label="Market ID" value={<CopyableHash value={swap.marketId} />} />}
          {twarLabel !== null && (
            <DetailField
              label="Time-Weighted Average Rate"
              value={twarLabel}
              hint="TWAR of the swap; can change up until settlement"
            />
          )}
          {swap.liquidationBounty !== undefined && swap.liquidationBounty > 0n && (
            <DetailField
              label="Liquidation bounty"
              value={tokenAmount(swap.liquidationBounty, true)}
              hint="Prefunded; returned at expiry if not liquidated"
            />
          )}
        </div>
      </div>

      {/* Fees */}
      <div className="mb-4">
        <h4 className="text-sm font-semibold uppercase tracking-wide text-base-content/70 mb-2">Fees at entry</h4>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
          <DetailField label="Utilization fee" value={formatRate(swap.utilFee)} hint="Annualized" />
          <DetailField label="Risk premium" value={formatRate(swap.riskPremium)} hint="Annualized" />
          {swap.protocolFee !== undefined && <DetailField label="Protocol fee" value={tokenAmount(swap.protocolFee)} />}
        </div>
      </div>

      {/* Settlement — only when closed */}
      {hasClosure && (
        <div>
          <h4 className="text-sm font-semibold uppercase tracking-wide text-base-content/70 mb-2">Settlement</h4>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
            {closureLabel && (
              <DetailField
                label="Closed as"
                value={closureLabel}
                highlight={
                  swap.closureType === 2 || swap.liquidated
                    ? "error"
                    : swap.closureType === 1 || swap.isEarlyExit
                      ? "warning"
                      : undefined
                }
              />
            )}
            {closedDate && <DetailField label="Closed at" value={closedDate} />}
            {swap.buyerCollateralReleased !== undefined && (
              <DetailField
                label="Returned to buyer"
                value={tokenAmount(swap.buyerCollateralReleased, true)}
                hint={`Entry was ${tokenAmountText(swap.collateralBalance)}`}
              />
            )}
            {swap.lpCollateralReleased !== undefined && (
              <DetailField label="LP collateral released" value={tokenAmount(swap.lpCollateralReleased, true)} />
            )}
            {swap.amountSettled !== undefined && (
              <DetailField label="Amount settled" value={tokenAmount(swap.amountSettled, true)} />
            )}
            {swap.netSettlement !== undefined && (
              <DetailField
                label="Net settled"
                value={tokenAmount(swap.netSettlement, true)}
                hint="+ you received / − you paid"
                highlight={swap.netSettlement > 0n ? "success" : swap.netSettlement < 0n ? "error" : undefined}
              />
            )}
            {swap.fixedPayment !== undefined && (
              <DetailField
                label={`Fixed leg payment (${market?.rateType === 0 ? "you" : "pool"})`}
                value={tokenAmount(swap.fixedPayment, true)}
              />
            )}
            {swap.floatingPayment !== undefined && (
              <DetailField
                label={`Floating leg payment (${market?.rateType === 0 ? "pool" : "you"})`}
                value={tokenAmount(swap.floatingPayment, true)}
              />
            )}
            {swap.floatingRate !== undefined && (
              <DetailField
                label="Realized floating rate"
                value={formatSignedRate(swap.floatingRate)}
                hint="Annualized"
                highlight={swap.floatingRate < 0n ? "error" : undefined}
              />
            )}
            {swap.closureType === 1 && swap.earlyExitFee !== undefined && swap.earlyExitFee > 0n && (
              <DetailField
                label="Early exit fee (retained)"
                value={tokenAmount(swap.earlyExitFee)}
                highlight="warning"
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// SwapIdCopyButton component
function SwapIdCopyButton({ swapId }: { swapId: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await navigator.clipboard.writeText(swapId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <div className="flex items-center justify-center">
      <button
        onClick={handleCopy}
        className="p-2 -m-2 touch-manipulation hover:text-primary focus-visible:text-primary"
        title={`Copy Swap ID: ${swapId}`}
        aria-label="Copy swap ID"
      >
        <svg width="16" height="16" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M8 5H6a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M8 5a2 2 0 002 2h2a2 2 0 002-2M8 5a2 2 0 012-2h2a2 2 0 012 2m0 0h2a2 2 0 012 2v3m2 4H10m0 0l3-3m-3 3l3 3"
          />
        </svg>
      </button>
      {copied && <span className="ml-1 text-success text-xs">Copied!</span>}
    </div>
  );
}

// VariableRateCell — the market's current variable (reference) rate, the same figure the market
// page shows. Every row's read shares one batched request (see useCurrentReferenceRate).
function VariableRateCell({
  marketId,
  formatRate,
}: {
  marketId: string;
  formatRate: (val: bigint | undefined) => string;
}) {
  const { referenceRateWad, isLoading } = useCurrentReferenceRate(marketId);
  if (isLoading) return <>...</>;
  return <>{formatRate(referenceRateWad)}</>;
}

// CollateralBalanceCell — shows the original collateral the buyer posted at
// swap entry. The "returned at close" value is still surfaced in the expanded
// Swap Details panel ("Returned to buyer"), so we keep this cell minimal.
function CollateralBalanceCell({
  collateralBalance,
  swapToken,
  decimalsByToken,
}: {
  collateralBalance: bigint | undefined;
  swapToken: string | undefined;
  decimalsByToken: Map<string, number>;
}) {
  const { symbol } = useTokenSymbol(swapToken);
  const tokenSymbol = symbol || "Token";
  const decimals = swapToken ? decimalsByToken.get(swapToken.toLowerCase()) : undefined;

  if (!collateralBalance) {
    return <span className="text-gray-400">0.00 {tokenSymbol}</span>;
  }
  // Decimals not yet available from the indexer snapshot — show raw bigint
  // rather than guessing 6 (USDC's decimals) and silently misreporting WETH
  // (18), WBTC (8), etc. by orders of magnitude.
  if (decimals === undefined || decimals <= 0) {
    return (
      <span className="font-mono text-sm text-base-content/60" title="Loading decimals…">
        {collateralBalance.toString()}
      </span>
    );
  }

  // Plain number in the swap token's units (no $ — the token isn't necessarily USD-pegged).
  const formatted = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(collateralBalance) / 10 ** decimals);

  return (
    <span className="font-mono text-sm" title={`${tokenSymbol} collateral posted`}>
      {formatted} {tokenSymbol}
    </span>
  );
}

// NotionalCell — renders a token amount in its native units ("1.5K USDC") with
// an optional USD annotation when the indexer has a price for the token. Used
// for the main Notional column and the Swap Details panel.
function NotionalCell({
  amount,
  swapToken,
  priceByToken,
  decimalsByToken,
  showUsd = false,
}: {
  amount: bigint | undefined;
  swapToken: string | undefined;
  priceByToken: Map<string, number>;
  decimalsByToken: Map<string, number>;
  /** When true, append "(≈ $X)" to the right of the token amount. Off for the
   *  compact main-table column; on inside the expanded Swap Details panel. */
  showUsd?: boolean;
}) {
  const { symbol } = useTokenSymbol(swapToken);
  if (amount === undefined || !swapToken) return <span className="font-mono text-sm text-base-content/60">-</span>;

  const tokenKey = swapToken.toLowerCase();
  const decimals = decimalsByToken.get(tokenKey);
  const price = priceByToken.get(tokenKey);

  if (decimals === undefined || decimals <= 0) {
    // Fall back to raw bigint until decimals arrive
    return (
      <span className="font-mono text-sm text-base-content/60" title="Loading decimals…">
        {amount.toString()}
      </span>
    );
  }

  const value = Number(amount) / 10 ** decimals;
  const compact = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
    compactDisplay: "short",
  }).format(value);

  const usd = showUsd && price !== undefined ? value * price : null;
  const usdCompact =
    usd !== null
      ? new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
          notation: "compact",
          maximumFractionDigits: 2,
          compactDisplay: "short",
        }).format(usd)
      : null;

  return (
    <span className="font-mono text-sm" title={symbol ? `${symbol} notional` : undefined}>
      {compact} {symbol || ""}
      {usdCompact && <span className="ml-1 text-base-content/50 text-xs">({usdCompact})</span>}
    </span>
  );
}

// Compact USD formatter matching the convention used elsewhere in the app
// (see tools/protocol-metrics/page.tsx). Mirrors that file so non-USD market
// P&L can be cross-referenced against protocol-wide USD aggregates.
function formatUsdCompact(value: number): string {
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(2)}K`;
  return `$${value.toFixed(2)}`;
}

// PnLCell — renders a signed P&L value in the row's swap-token units (e.g.
// "1.5K WETH" / "(1.5K WETH)"). Loss → accounting parens. By default a loss
// also gets text-error; pass `neutralLoss` to keep losses in the default text
// color (used by the P&L card so a losing position doesn't shout red at the
// user). The previous inline formatter prepended "$" which was misleading
// for non-USD tokens. Decimals come from the indexer's `decimalsByToken`
// map (correct per-row); symbol comes from a per-row useTokenSymbol contract
// read (hook lives here rather than inline in the parent's .map()).
//
// When `showUsd` is set and a price is available, a muted secondary USD
// annotation is appended ("(1.5K WETH) ($4.5M)"). This matters for upcoming
// non-USD markets so users can aggregate P&L across mixed-denomination swaps.
function PnLCell({
  amount,
  isLoss,
  swapToken,
  decimalsByToken,
  priceByToken,
  showUsd = false,
  neutralLoss = false,
}: {
  /** Absolute magnitude (already abs'd by caller). */
  amount: bigint;
  isLoss: boolean;
  swapToken: string | undefined;
  decimalsByToken: Map<string, number>;
  priceByToken?: Map<string, number>;
  showUsd?: boolean;
  /** When true, a losing value renders in the default text color instead of
   *  red. Accounting parens still distinguish it from a gain. */
  neutralLoss?: boolean;
}) {
  const { symbol } = useTokenSymbol(swapToken);
  const tokenKey = swapToken?.toLowerCase();
  const decimals = tokenKey ? decimalsByToken.get(tokenKey) : undefined;
  const price = showUsd && tokenKey ? priceByToken?.get(tokenKey) : undefined;
  const colorClass = isLoss ? (neutralLoss ? "" : "text-error") : "text-success";

  if (decimals === undefined || decimals <= 0) {
    return <span className={`font-mono text-sm ${colorClass}`}>...</span>;
  }

  const value = Number(amount) / 10 ** decimals;
  let compact: string;
  if (value >= 1e9) compact = `${(value / 1e9).toFixed(1)}B`;
  else if (value >= 1e6) compact = `${(value / 1e6).toFixed(1)}M`;
  else if (value >= 1e3) compact = `${(value / 1e3).toFixed(1)}K`;
  else if (value >= 0.01) compact = value.toFixed(2);
  else if (value > 0) compact = value.toFixed(6);
  else compact = "0";

  const tokenText = symbol ? `${compact} ${symbol}` : compact;
  const tokenDisplay = isLoss ? `(${tokenText})` : tokenText;
  // Loss USD also uses accounting parens for visual parity with the token side.
  const usdDisplay =
    price !== undefined
      ? (() => {
          const usdStr = formatUsdCompact(value * price);
          return isLoss ? `(${usdStr})` : usdStr;
        })()
      : null;

  return (
    <span className={`font-mono text-sm ${colorClass}`}>
      {tokenDisplay}
      {usdDisplay && <span className="ml-1 text-base-content/50 text-xs">{usdDisplay}</span>}
    </span>
  );
}

export default PositionsTableWidget;
