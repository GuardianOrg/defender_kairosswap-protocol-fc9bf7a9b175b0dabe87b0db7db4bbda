import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { calculateProfitAtRateDifference } from "./yieldCalculations";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ExtractAbiFunctionNames } from "abitype";
import { erc20Abi, formatUnits, maxUint256 } from "viem";
import { parseUnits } from "viem";
import {
  useAccount,
  useConfig,
  usePublicClient,
  useReadContract,
  useReadContracts,
  useSwitchChain,
  useWriteContract,
} from "wagmi";
import { simulateContract } from "wagmi/actions";
// React Context-based cache lives in TokenSymbolProvider
import { useTokenSymbolCache } from "~~/components/TokenSymbolProvider";
import externalContracts from "~~/contracts/externalContracts";
import {
  useDeployedContractInfo,
  useScaffoldReadContract,
  useScaffoldWriteContract,
  useTargetNetwork,
  useTransactor,
} from "~~/hooks/scaffold-eth";
import scaffoldConfig from "~~/scaffold.config";
import { type TxAnalytics, trackTx } from "~~/utils/analytics";
import { API_BASE, historyBeginstamp } from "~~/utils/apiBase";
import { requiresApproveReset } from "~~/utils/approveReset";
import { isSafeConnector, safeWrongNetworkMessage } from "~~/utils/safeWallet";
import { getParsedError, notification } from "~~/utils/scaffold-eth";
import {
  type AbiFunctionReturnType,
  type ContractAbi,
  PREFLIGHT_DEADLINE_MS,
  contracts,
  withDeadline,
} from "~~/utils/scaffold-eth/contract";
import {
  extractErrorCode,
  getFriendlyErrorMessage,
  isBareRevert,
  isDeterministicRevert,
} from "~~/utils/scaffold-eth/friendlyError";

// Helper function to get color classes for positive/negative values
export const getRateColorClass = (value: string | number | null | undefined): string => {
  if (!value) return "text-base-content/60";

  const numValue = typeof value === "string" ? parseFloat(value) : value;

  if (isNaN(numValue)) return "text-base-content/60";

  if (numValue > 0) return "text-success";
  if (numValue < 0) return "text-error";
  return "text-base-content/60";
};

// WAD constant for 18 decimal precision
const WAD = BigInt("1000000000000000000"); // 1e18

// Pool share-price floor. MUST match Utils.MIN_SHARE_PRICE in SwapCore (and the mirrored
// constant in KairosMarketAdapter). A pool sitting at this floor has more outstanding shares
// than its collateral can back — the "dead-share" regime.
export const MIN_SHARE_PRICE = BigInt("1000000000000"); // 1e12

/**
 * True when a pool has been wiped to (near) zero collateral by adverse settlement while LP
 * shares remain outstanding and un-burned ("dead shares"). In this state SwapCore prices a
 * fresh deposit at the MIN_SHARE_PRICE floor, so the new collateral is immediately shared with
 * the worthless dead shares — diluting the depositor on the spot.
 *
 * Mirrors KairosMarketAdapter.allocate()'s on-chain guard exactly:
 *   poolShares > 0 && poolCollateral * WAD < poolShares * (MIN_SHARE_PRICE + 1)
 * The strict `< (MIN_SHARE_PRICE + 1)` matches SwapCore's truncated integer share price (it
 * catches the band just above the rational boundary where the floored on-chain price is still
 * the floor) and closes the dust-seed bypass (seeding 1 wei mints ~1e6 floor-priced shares, so
 * the pool stays at the floor). Returns false while metrics are still loading (undefined) — the
 * on-chain revert (E414) remains the ultimate backstop for active pools.
 */
export const isPoolWiped = (totalShares: bigint | undefined, totalCollateral: bigint | undefined): boolean => {
  if (totalShares === undefined || totalCollateral === undefined) return false;
  if (totalShares === 0n) return false;
  return totalCollateral * WAD < totalShares * (MIN_SHARE_PRICE + 1n);
};

/**
 * Antiderivative of the kinked fee curve: F(u) = ∫[0→u] f(t) dt.
 * Mirrors SwapFormulas._feeIntegral exactly.
 */
const _feeIntegral = (u: bigint, utilFeeSlopeWad: bigint, kinkUtilization: bigint, maxKinkFeeWad: bigint): bigint => {
  if (u === 0n) return 0n;

  if (u <= kinkUtilization) {
    // F_lin(u) = slope * u² / 2
    return (((u * u) / WAD) * utilFeeSlopeWad) / (2n * WAD);
  }

  // F_lin(kink) = slope * kink² / 2
  const fAtKink = (((kinkUtilization * kinkUtilization) / WAD) * utilFeeSlopeWad) / (2n * WAD);
  const excess = u - kinkUtilization;
  const maxExcess = WAD - kinkUtilization;

  // slope * kink * (u - kink)
  const linearTerm = (((utilFeeSlopeWad * kinkUtilization) / WAD) * excess) / WAD;

  // maxKinkFee * excess³ / (3 * maxExcess²)
  // = maxKinkFee * (excess/maxExcess)² * excess / 3
  const excessNorm = (excess * WAD) / maxExcess;
  const excessNormSq = (excessNorm * excessNorm) / WAD;
  const cubicTerm = (((excessNormSq * maxKinkFeeWad) / WAD) * excess) / (3n * WAD);

  return fAtKink + linearTerm + cubicTerm;
};

const SECONDS_IN_YEAR_WAD = 31_536_000n;
const MIN_RATE_WAD = 10n ** 14n;

/** abs(rate) floored at MIN_RATE — matches SwapFormulas.effectiveRate. */
export const effectiveRate = (rate: bigint): bigint => {
  const abs = rate < 0n ? -rate : rate;
  return abs < MIN_RATE_WAD ? MIN_RATE_WAD : abs;
};

/**
 * Calculate the pool's notional capacity given a base rate, term, and leverage.
 * Mirrors SwapFormulas.calculateAvailableLiquidity. Use with `pool.totalCollateral`
 * to derive the `totalLiquidity` argument for `calculateUtilizationFee`.
 */
export const calculateAvailableLiquidity = (
  poolCollateral: bigint,
  baseRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint => {
  if (poolCollateral === 0n || term === 0n) return 0n;
  const numerator = (poolCollateral * leverageMultiplier) / effectiveRate(baseRate);
  return (numerator * SECONDS_IN_YEAR_WAD) / term;
};

/**
 * Maximum leverage for a swap rate/term. Mirrors SwapFormulas.calculateMaxLeverage exactly
 * (floor mulDiv, then floor divide by term). The on-chain function is internal (no ABI
 * surface), so this mirror is the only way to compute it client-side.
 */
export const calculateMaxLeverage = (swapRateWad: bigint, term: bigint, leverageMultiplierWad: bigint): bigint => {
  if (term === 0n) return 0n;
  return (leverageMultiplierWad * WAD * SECONDS_IN_YEAR_WAD) / effectiveRate(swapRateWad) / term;
};

/**
 * Integral-based utilization fee — path-independent (splitting trades doesn't change total fee).
 * Mirrors SwapFormulas.calculateUtilizationFee exactly.
 *
 *   uPre  = 1 - availableLiquidity / totalLiquidity              (current fill ratio)
 *   uPost = (totalLiquidity - availableLiquidity + tradeSize) / totalLiquidity
 *   avg fee rate = (F(uPost) - F(uPre)) * totalLiquidity / tradeSize
 *
 * `totalLiquidity` is the pool's max notional capacity — derive via
 * `calculateAvailableLiquidity(pool.totalCollateral, baseRate, term, leverage)`.
 */
export const calculateUtilizationFee = (
  tradeSize: bigint,
  availableLiquidity: bigint,
  totalLiquidity: bigint,
  utilFeeSlopeWad: bigint,
  kinkUtilization: bigint,
  maxKinkFeeWad: bigint,
): bigint => {
  if (totalLiquidity === 0n) return 0n;
  if (availableLiquidity > totalLiquidity) return 0n;
  if (tradeSize === 0n || tradeSize > availableLiquidity) return 0n;

  const uPre = WAD - (availableLiquidity * WAD) / totalLiquidity;
  const uPost = ((totalLiquidity - availableLiquidity + tradeSize) * WAD) / totalLiquidity;

  const integralPre = _feeIntegral(uPre, utilFeeSlopeWad, kinkUtilization, maxKinkFeeWad);
  const integralPost = _feeIntegral(uPost, utilFeeSlopeWad, kinkUtilization, maxKinkFeeWad);

  return ((integralPost - integralPre) * totalLiquidity) / tradeSize;
};

// Helper function to format currency with K/M/B/T suffixes
const formatCompactCurrency = (value: number): string => {
  return new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
    compactDisplay: "short",
  }).format(value);
};

/**
 * Format an on-chain token amount for display: "{compact value} {symbol}", e.g. "7.39B USDC".
 * Pass `decimals` from the swapToken's ERC20 decimals; pass `symbol` from useTokenSymbol.
 * Returns "-" while either is loading so the UI doesn't show a misleading number.
 */
export const formatTokenAmount = (
  value: bigint | number | string | undefined | null,
  decimals: number | undefined,
  symbol: string | undefined,
): string => {
  if (value === undefined || value === null) return "-";
  if (!Number.isFinite(decimals) || (decimals as number) <= 0 || !symbol) return "-";
  try {
    const amount = Number(formatUnits(BigInt(value), decimals as number));
    return `${formatCompactCurrency(amount)} ${symbol}`;
  } catch {
    return String(value);
  }
};

// Helper function to format share price (WAD value, 18 decimals) as dollar amount
export const formatSharePrice = (sharePrice: bigint | number | string | undefined | null): string => {
  if (sharePrice === undefined || sharePrice === null) return "-";

  try {
    const value = typeof sharePrice === "bigint" ? sharePrice : BigInt(sharePrice);
    const formatted = formatUnits(value, 18);
    const num = Number(formatted);
    return `$${num.toFixed(6)}`;
  } catch {
    return "-";
  }
};

// Market data interface - matches Types.Market struct order
export interface MarketData {
  baseSwapRateOracle: string; // 0
  referenceRateOracle: string; // 1
  swapToken: string; // 2
  leverageMultiplier: bigint; // 3
  swapTerm: bigint; // 4
  rateType: number; // 5
  numBuckets: bigint; // 6
  exists: boolean; // 7
  correspondingMarketId: string; // 8
  pool: {
    // 9
    totalShares: bigint;
    totalCollateral: bigint;
    lockedCollateral: bigint;
  };
  utilFeeSlopeWad: bigint; // 10
  kinkUtilization: bigint; // 11
  maxKinkFeeWad: bigint; // 12
  earlyExitAllowed: boolean; // 13
  earlyExitFee: bigint; // 14
  liquidationIncentive: bigint; // 15
  terminated: boolean; // 16
  marketOwner: string; // 17
  bucketInterval: bigint; // 18
  riskPremiumOracle: string; // 19
  lpWhitelistEnabled: boolean; // 20
  minCollateral: bigint; // 21
}

// Swap position interface - matches on-chain struct (14 fields)
// Optional fields are sourced from the indexer (SwapClosed event), not from the contract struct
export interface SwapPosition {
  swapId: string;
  marketId: string;
  userAddress: string;
  collateralBalance: bigint; // buyer's collateral backing the swap (entry deposit when sourced from indexer; live balance when sourced from chain)
  notionalAmount: bigint;
  baseRate: bigint;
  swapRate: bigint;
  entryTimestamp: bigint;
  entryFloatingIndex: bigint;
  poolCollateralBacking: bigint;
  settled: boolean;
  isEarlyExit: boolean;
  utilFee: bigint;
  riskPremium: bigint;
  liquidationBounty: bigint;
  // Indexer-sourced fields — present only when this position was built from the
  // indexer's `swaps` row, not from a raw on-chain struct read.
  protocolFee?: bigint;
  totalPaymentsMade?: bigint;
  netRecipient?: number;
  liquidated?: boolean;
  // From SwapClosed event (only present on closed swaps)
  closureType?: number; // 0=settled, 1=earlyExit, 2=liquidated
  buyerCollateralReleased?: bigint;
  lpCollateralReleased?: bigint;
  amountSettled?: bigint;
  floatingPayment?: bigint;
  fixedPayment?: bigint;
  earlyExitFee?: bigint;
  floatingRate?: bigint; // signed annualized WAD — realized floating rate over the swap lifetime
  netSettlement?: bigint; // signed realized net transfer (buyer perspective): + = received, − = paid
  closedTimestamp?: number;
}

// Market summary interface for the table
export interface MarketSummary {
  marketId: string;
  swapToken: string;
  rateType: string;
  swapTerm: string;
  poolLockedCollateral: string;
  exists: boolean;
}

// Hook to get all market IDs
export const useAllMarketIds = () => {
  const { targetNetwork } = useTargetNetwork();
  const queryClient = useQueryClient();

  const { data, error, isLoading, refetch } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getAllMarketIds",
    query: {
      // Include chainId in the query key to ensure it refetches when network changes
      enabled: !!targetNetwork?.id,
      staleTime: 30_000,
    },
  });

  // Force refetch when network changes by invalidating all contract queries
  useEffect(() => {
    if (targetNetwork?.id) {
      // Invalidate all contract-related queries to force refetch
      queryClient.invalidateQueries({
        predicate: query => {
          // Invalidate queries that contain contract data
          return query.queryKey.some(key => typeof key === "object" && key && "contractName" in key);
        },
      });
      refetch();
    }
  }, [targetNetwork?.id, refetch, queryClient]);

  // Return empty array if there's an error, no data, or no target network
  return {
    data: targetNetwork ? data || [] : [],
    error: targetNetwork ? error : null,
    isLoading: targetNetwork ? isLoading : false,
  };
};

// Hook to get market data by ID
export const useRawMarketData = (marketId: string) => {
  const result = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "markets",
    args: [(marketId || "0x0000000000000000000000000000000000000000000000000000000000000000") as `0x${string}`],
    query: { staleTime: 30_000 },
  });

  // Process the raw data into MarketData format with memoization
  const processedData = useMemo(() => {
    return processMarketData(result.data);
  }, [result.data]);

  return {
    ...result,
    data: processedData,
  };
};

// Hook to get token decimals
export const useTokenDecimals = (tokenAddress: string, chainId: number) => {
  // Read decimals() straight off the ERC20 via viem's standard ABI (typed as number, no `as any`).
  // decimals() is immutable, so read once and never refetch — no need for the block-watching that
  // useScaffoldReadContract enables by default.
  return useReadContract({
    abi: erc20Abi,
    functionName: "decimals",
    address: tokenAddress ? (tokenAddress as `0x${string}`) : undefined,
    chainId,
    query: { enabled: !!tokenAddress, staleTime: Infinity },
  });
};

// Hook to get token allowance (ERC20 allowance(owner, spender)). Plain wagmi read
// with the generic ERC20 ABI — must not depend on a per-chain externalContracts
// entry, or the query silently never runs on chains missing it and the approval
// gate falls through to a doomed transfer.
export const useTokenAllowance = (
  tokenAddress: string | undefined,
  ownerAddress: string | undefined,
  spenderAddress: string | undefined,
  chainId: number,
) => {
  return useReadContract({
    abi: erc20Abi,
    functionName: "allowance",
    address: tokenAddress ? (tokenAddress as `0x${string}`) : undefined,
    args: [ownerAddress as `0x${string}`, spenderAddress as `0x${string}`],
    chainId,
    query: {
      enabled: !!tokenAddress && !!ownerAddress && !!spenderAddress,
      // The scaffold hook this replaced refetched every block; poll instead so
      // externally-made approvals/revokes still show up.
      refetchInterval: 15_000,
    },
  });
};

// Hook to get user positions
export const useUserPositions = (marketId: string, userAddress: string) => {
  const { data: lpCollateralBalance } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getLpValue",
    args: [marketId as `0x${string}`, userAddress],
    // User LP value with no post-tx refetch path — keep it live.
    watch: true,
  });

  // Buyer collateral is held in individual swap positions, not queryable via a single getter
  const buyerCollateralBalance = 0n;

  return { lpCollateralBalance, buyerCollateralBalance };
};

// Hook to get market totals
// Note: Buyers no longer have a global balance - they supply collateral directly in buySwap
// and receive it back directly on settlement
export const useMarketTotals = (marketId: string) => {
  const { data: totalLpCollateral } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "totalLPAvailableCollateral",
    args: [marketId as `0x${string}`],
    query: {
      enabled: !!marketId,
      staleTime: 30_000,
    },
  });

  // Buyers no longer have a global balance - return 0n for backwards compatibility
  return { totalBuyerCollateral: 0n, totalLpCollateral };
};

// Hook to get pool share price for a market
export const usePoolSharePrice = (marketId: string) => {
  return useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getPoolSharePrice",
    args: [marketId as `0x${string}`],
    query: {
      enabled: !!marketId && marketId !== "0x0000000000000000000000000000000000000000000000000000000000000000",
      staleTime: 30_000,
    },
  });
};

// Hook to get raw pool metrics: [totalShares, totalCollateral, lockedCollateral].
// This is a pure storage read — oracle-independent, so it stays correct even when the
// reference oracle (whose failure typically wipes the pool) is reverting. Pair with isPoolWiped().
export const usePoolMetrics = (marketId: string) => {
  return useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getPoolMetrics",
    args: [marketId as `0x${string}`],
    query: {
      enabled: !!marketId && marketId !== "0x0000000000000000000000000000000000000000000000000000000000000000",
      staleTime: 30_000,
    },
  } as any);
};

// Hook to get wallet balance
export const useWalletBalance = (tokenAddress: string, userAddress: string, chainId: number) => {
  return useScaffoldReadContract({
    contractName: "WETH", // Use WETH ABI for any ERC20
    functionName: "balanceOf",
    args: [userAddress],
    chainId,
    address: tokenAddress as `0x${string}`,
    // Wallet balance moves on trades/transfers outside this widget's post-tx refetch — keep it live.
    watch: true,
  } as any);
};

// Hook for supply collateral
export const useSupplyCollateral = () => {
  return useScaffoldWriteContract({ contractName: "SwapCore" });
};

// Hook for withdraw collateral
export const useWithdrawCollateral = () => {
  return useScaffoldWriteContract({ contractName: "SwapCore" });
};

// Hook for buy swap
export const useBuySwap = () => {
  return useScaffoldWriteContract({ contractName: "SwapCore" });
};

// Hook for token approvals
export const useTokenApproval = () => {
  return useWriteContract();
};

// viem's erc20Abi carries no error definitions, so a reverting approve/transfer can
// only surface as a raw selector. Extend it with the standard OpenZeppelin v5 ERC-20
// errors so preflight simulation decodes them to named errors (which friendlyError
// then maps to human-readable messages).
const erc20AbiWithErrors = [
  ...erc20Abi,
  {
    type: "error",
    name: "ERC20InsufficientBalance",
    inputs: [
      { name: "sender", type: "address" },
      { name: "balance", type: "uint256" },
      { name: "needed", type: "uint256" },
    ],
  },
  { type: "error", name: "ERC20InvalidSender", inputs: [{ name: "sender", type: "address" }] },
  { type: "error", name: "ERC20InvalidReceiver", inputs: [{ name: "receiver", type: "address" }] },
  {
    type: "error",
    name: "ERC20InsufficientAllowance",
    inputs: [
      { name: "spender", type: "address" },
      { name: "allowance", type: "uint256" },
      { name: "needed", type: "uint256" },
    ],
  },
  { type: "error", name: "ERC20InvalidApprover", inputs: [{ name: "approver", type: "address" }] },
  { type: "error", name: "ERC20InvalidSpender", inputs: [{ name: "spender", type: "address" }] },
] as const;

// The automatic reset-to-zero path is restricted to the requiresApproveReset allowlist so an
// unknown token bare-reverting on approve(max) for some OTHER cause can never have a working
// allowance wiped by a speculative approve(0).

/** How long a mined approval waits for the allowance read to show it: one read a second for up to 15 s. */
const APPROVAL_CONFIRM_ATTEMPTS = 15;
const APPROVAL_CONFIRM_INTERVAL_MS = 1_000;

// Combined allowance + approve helper
export const useAllowanceGate = (
  tokenAddress: string | undefined,
  ownerAddress: string | undefined,
  spenderAddress: string | undefined,
  chainId: number,
  requiredAmount?: bigint,
  /** Product and market for the approve transaction events, so approvals count with the product they serve. */
  analytics?: Omit<TxAnalytics, "action">,
  /** What `approveMax` asks the wallet to approve: unlimited unless set (at least `requiredAmount` when set). */
  approveAmount?: bigint,
) => {
  const { data: allowance, refetch: refetchAllowance } = useTokenAllowance(
    tokenAddress,
    ownerAddress,
    spenderAddress,
    chainId,
  );
  const { writeContractAsync: approveAsync } = useTokenApproval();
  const writeTx = useTransactor();
  const wagmiConfig = useConfig();
  const { address: connectedAddress, chain: walletChain, connector } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const [isApproving, setIsApproving] = useState(false);
  // The approval is mined and the allowance read hasn't caught up yet (isApproving stays true meanwhile).
  const [isConfirmingApproval, setIsConfirmingApproval] = useState(false);
  // Synchronous re-entrancy lock — `isApproving` is React state, so the disabled re-render
  // lags a fast double-click; the ref does not (see useScaffoldWriteContract.inFlight).
  const approveInFlight = useRef(false);

  // False while the allowance read is still loading (or failed). requiresApproval is
  // also false then — consumers must treat "not loaded" as "don't submit yet", not as
  // "approved": a write sent in that window reverts on transferFrom in wallet pre-flight.
  const isAllowanceLoaded = allowance !== undefined;

  const requiresApproval = (() => {
    try {
      if (allowance === undefined) return false;
      const currentAllowance = BigInt(allowance as any);
      // If no required amount is specified, check if allowance is zero (backward compatible)
      if (requiredAmount === undefined) {
        return currentAllowance === 0n;
      }
      // If required amount is specified, check if current allowance is less than required
      return currentAllowance < requiredAmount;
    } catch {
      return false;
    }
  })();

  const approveMax = async () => {
    if (!tokenAddress || !spenderAddress) return;
    if (!connectedAddress) {
      notification.error("Connect your wallet first.");
      return;
    }
    if (approveInFlight.current) return;
    approveInFlight.current = true;
    const target = approveAmount ?? maxUint256;

    try {
      setIsApproving(true);

      // The allowance READ above is pinned to `chainId`, but a write without one
      // follows whatever chain the wallet currently sits on. A wallet still on
      // another network would sign an approve for this token ADDRESS on the WRONG
      // chain — a gas-burning no-op at best, an approval of an unrelated contract
      // that happens to live at the same address at worst — while this gate keeps
      // reporting "approval required". Switch the wallet first; fail loud if the
      // user declines.
      if (walletChain?.id !== chainId) {
        const chainName = wagmiConfig.chains.find(c => c.id === chainId)?.name ?? `chain ${chainId}`;
        // A Safe exists on one chain and its connector cannot switch — say so instead of
        // failing the switch and reporting it as a wallet on the wrong network.
        if (isSafeConnector(connector)) {
          const message = safeWrongNetworkMessage(walletChain?.name, chainName);
          notification.error(message);
          throw new Error(message);
        }
        try {
          await switchChainAsync({ chainId });
        } catch (switchError) {
          notification.error(`Wallet is connected to the wrong network. Please switch to ${chainName} and retry.`);
          throw switchError;
        }
      }

      // Pre-flight the approve on the app's RPC (whose transport preserves revert
      // payloads) so a reverting approve surfaces a decoded reason BEFORE the wallet
      // round-trip — wallets report pre-flight reverts as junk like "Unexpected
      // error". Bounded and best-effort: only a deterministic revert (decoded, bare
      // "0x", or message-only "execution reverted") blocks; a transport failure or
      // timeout resolves null and the wallet estimates itself.
      const preflight = async (amount: bigint): Promise<unknown | null> => {
        try {
          await withDeadline(
            simulateContract(wagmiConfig, {
              abi: erc20AbiWithErrors,
              address: tokenAddress as `0x${string}`,
              functionName: "approve",
              args: [spenderAddress as `0x${string}`, amount],
              account: connectedAddress,
              chainId,
            }),
            PREFLIGHT_DEADLINE_MS,
          );
          return null;
        } catch (error) {
          if (isDeterministicRevert(error)) return error;
          console.warn("[useAllowanceGate] approve preflight inconclusive, proceeding to wallet:", error);
          return null;
        }
      };

      const approveAnalytics = (amount: bigint): TxAnalytics => ({
        ...analytics,
        action: amount === 0n ? "approve_reset" : "approve",
      });

      const sendApprove = (amount: bigint) =>
        writeTx(
          () =>
            approveAsync({
              abi: erc20AbiWithErrors,
              address: tokenAddress as `0x${string}`,
              functionName: "approve",
              args: [spenderAddress as `0x${string}`, amount],
              // Pin the write to the gate's chain so wagmi refuses a wrong-chain send
              // even if the wallet flips networks mid-flow.
              chainId,
            }),
          { analytics: approveAnalytics(amount) },
        );

      let revertError = await preflight(target);

      // USDT-style tokens revert a non-zero → non-zero approve to guard against the
      // approval race. The automatic reset is restricted to ALLOWLISTED tokens known
      // to enforce that rule, and further gated on the pattern's signature — a bare
      // revert with no reason/data (solc-0.4 `require`), an allowance already set,
      // and approve(0) simulating clean. A speculative reset on an unknown token
      // could wipe a working allowance when the follow-up approve(max) fails anyway
      // (pre-PR, a failing approve left the allowance untouched), so unknown tokens
      // get a targeted hint below instead of an on-chain approve(0).
      const currentAllowance = allowance !== undefined ? BigInt(allowance as any) : 0n;
      if (
        revertError !== null &&
        isBareRevert(revertError) &&
        requiresApproveReset(chainId, tokenAddress) &&
        currentAllowance > 0n &&
        (await preflight(0n)) === null
      ) {
        notification.info("This token requires resetting the allowance to 0 before raising it — two approvals needed.");
        const resetHash = await sendApprove(0n);
        // No hash: nothing executed on-chain yet — under a Safe the reset is a proposal queued
        // behind other owners (the transactor's toast said so). The raise can't be pre-flighted
        // or sent until it executes; the button keeps offering the approval for a later click.
        if (!resetHash) return;
        revertError = await preflight(target);
      }

      if (revertError !== null) {
        const usdtStyleHint =
          isBareRevert(revertError) && currentAllowance > 0n && !requiresApproveReset(chainId, tokenAddress)
            ? " Your existing allowance was left untouched. If this token requires resetting the allowance to 0 before raising it (USDT-style), revoke the current approval first and retry."
            : "";
        notification.error(getParsedError(revertError) + usdtStyleHint);
        // Stopped before the wallet opens, so the transactor never reports it.
        trackTx("Failed", approveAnalytics(target), { reason: "precheck" });
        throw revertError;
      }

      const approveHash = await sendApprove(target);
      // As above: a queued proposal has not changed the allowance, so there is nothing to refetch.
      if (!approveHash) return;

      // Mined, but the first read can still come from a node a block behind. Re-read every second until it
      // shows the approval (or give up and leave it to the poll), with the button still busy meanwhile, so it
      // never offers a second approval for one already made.
      setIsConfirmingApproval(true);
      const needed = requiredAmount ?? 1n;
      for (let attempt = 0; attempt < APPROVAL_CONFIRM_ATTEMPTS; attempt++) {
        const { data } = await refetchAllowance();
        if (data !== undefined && BigInt(data as any) >= needed) break;
        await new Promise(resolve => setTimeout(resolve, APPROVAL_CONFIRM_INTERVAL_MS));
      }
    } catch (error) {
      console.error("Approval failed:", error);
      throw error;
    } finally {
      approveInFlight.current = false;
      setIsApproving(false);
      setIsConfirmingApproval(false);
    }
  };

  return { allowance, isAllowanceLoaded, requiresApproval, approveMax, isApproving, isConfirmingApproval };
};

// Exact swap-term label: the largest whole unit that divides the term evenly — never rounds
// (ms's long format rounds to the nearest unit, so a 36-hour term would read "2 days").
// Day is the largest unit: terms are set in days and settle on an exact second count, so a
// 30-day term reads "30 days" rather than borrowing a calendar month it doesn't track.
export const formatSwapTerm = (seconds: number): string => {
  const units: [number, string][] = [
    [86400, "day"],
    [3600, "hour"],
    [60, "minute"],
    [1, "second"],
  ];
  const [size, name] = units.find(([s]) => seconds % s === 0) ?? [1, "second"];
  const n = seconds / size;
  return `${n} ${name}${n === 1 ? "" : "s"}`;
};

// Utility functions for formatting
export const formatValue = (key: keyof MarketData, value: any) => {
  if (value === undefined || value === null) return "-";

  // Address fields
  if (key.endsWith("Oracle") || key.endsWith("Token") || key === "swapToken") {
    return value; // Return address string for Address component
  }

  // Currency-shaped fields no longer formatted here — callers must use formatTokenAmount(value, decimals, symbol).
  // Keeping the value unformatted is intentional: a wrong-decimals fallback would silently misrepresent token amounts.
  if (["availableLiquidity", "paymentTokenPool", "totalPaymentsMade", "poolCollateralLocked"].includes(key)) {
    return value.toString();
  }

  // rateType
  if (key === "rateType") {
    return value === 0 ? "Pay Fixed Rate" : "Pay Floating Rate";
  }

  if (key === "swapTerm") {
    return formatSwapTerm(Number(value));
  }

  // exists as Yes/No
  if (key === "exists") {
    return value ? "Yes" : "No";
  }

  // BigInts: add commas
  if (typeof value === "bigint" || /^\d+$/.test(String(value))) {
    try {
      return Number(value).toLocaleString();
    } catch {
      return value.toString();
    }
  }

  return value.toString();
};

export const poolFieldLabels = {
  totalShares: "Total Pool Shares",
  totalCollateral: "Total Pool Collateral",
  lockedCollateral: "Locked Collateral",
} as const;

export const formatPoolValue = (key: keyof typeof poolFieldLabels, value: any) => {
  if (value === undefined || value === null) return "-";

  // USDC formatting (6 decimals, $ and K/M/B/T suffixes) for collateral fields
  if (["totalCollateral", "lockedCollateral"].includes(key)) {
    try {
      const amount = Number(formatUnits(BigInt(value), 6));
      return `$${formatCompactCurrency(amount)}`;
    } catch {
      return value.toString();
    }
  }

  // Share count formatting - just add commas, no currency
  if (key === "totalShares") {
    try {
      return BigInt(value).toLocaleString();
    } catch {
      return value.toString();
    }
  }

  // Default: BigInts with commas
  if (typeof value === "bigint" || /^\d+$/.test(String(value))) {
    try {
      return Number(value).toLocaleString();
    } catch {
      return value.toString();
    }
  }

  return value.toString();
};

// Hook to get reference rate from oracle contract using IKairosRateOracle interface
// Hardcoded ABI for getRate - all IKairosRateOracle contracts share this interface
const ORACLE_GET_RATE_ABI = [
  {
    inputs: [],
    name: "getRate",
    outputs: [
      { internalType: "int256", name: "rate", type: "int256" },
      { internalType: "bool", name: "isValid", type: "bool" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

const ORACLE_DECIMALS_ABI = [
  {
    inputs: [],
    name: "decimals",
    outputs: [{ internalType: "uint8", name: "", type: "uint8" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

export const useReferenceRate = (referenceRateOracleAddress: string | undefined, chainId: number) => {
  // Use wagmi's useReadContract to call getRate on the specific oracle address
  // This works with any contract that implements IKairosRateOracle interface:
  // - KairosOracle_* contracts
  // - PythAdapter_* contracts
  // - BaseSwapRate
  // - MockOracle
  // - Any other contract with getRate() function returning (int256 rate, bool isValid)
  const {
    data: getRateData,
    isLoading: dataLoading,
    error,
  } = useReadContract({
    address: referenceRateOracleAddress as `0x${string}`,
    abi: ORACLE_GET_RATE_ABI,
    functionName: "getRate",
    args: undefined,
    chainId: chainId as any,
    query: {
      enabled: !!referenceRateOracleAddress,
      staleTime: 30_000, // 30s — prevents excessive refetching while allowing recovery
      refetchOnWindowFocus: false,
      retry: 2, // retry on transient RPC failures
    },
  });

  // Parse the rate from the getRate response
  // getRate returns (int256 rate, bool isValid)
  let referenceRateWad: bigint | undefined;

  if (getRateData && Array.isArray(getRateData) && getRateData.length >= 2) {
    const rate = getRateData[0]; // rate is at index 0
    const isValid = getRateData[1]; // isValid is at index 1
    if (rate && typeof rate === "bigint" && rate > 0n && isValid) {
      referenceRateWad = rate;
    }
  }

  return {
    referenceRateWad,
    isLoading: dataLoading,
    error,
  };
};

// Every cumulative-index adapter implements this, whatever venue sits behind it —
// CumulativeIndexBorrowAave, CumulativeIndexSupplyAave, CumulativeIndexBorrowCompound,
// CumulativeIndexSupplyMorpho, and the Sepolia mock alike. Each projects its venue's index
// to the CURRENT block internally (Aave via getReserveNormalizedVariableDebt, Compound from
// lastAccrualTime, Morpho from lastUpdate), so this read never depends on a poke.
const CUMULATIVE_INDEX_ABI = [
  {
    inputs: [],
    name: "getCumulativeIndex",
    outputs: [
      { internalType: "uint256", name: "cumulativeIndex", type: "uint256" },
      { internalType: "bool", name: "isValid", type: "bool" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

// SwapCore's per-oracle index state: the last value the protocol recorded, and when.
const ORACLE_INDEX_DATA_ABI = [
  {
    inputs: [{ internalType: "address", name: "oracle", type: "address" }],
    name: "getOracleIndexData",
    outputs: [
      { internalType: "uint256", name: "currentIndex", type: "uint256" },
      { internalType: "uint256", name: "lastUpdate", type: "uint256" },
      { internalType: "uint8", name: "convention", type: "uint8" },
      { internalType: "int256", name: "cumulativeRateTime", type: "int256" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

// Multicall3's clock. Read in the SAME aggregate as the indices so the elapsed window is
// chain-time minus chain-time — see the `nowSec` note in useLiveIndexReferenceRates.
const MULTICALL3_CLOCK_ABI = [
  {
    inputs: [],
    name: "getCurrentBlockTimestamp",
    outputs: [{ internalType: "uint256", name: "timestamp", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

// Below this the window is too short to annualize usefully: a single block's growth carries
// whatever momentary spike the venue saw, so a 12s window quotes it at full strength where a
// minute dilutes it. Not a precision guard — the arithmetic is exact well below this.
const MIN_INDEX_WINDOW_SEC = 60;

/**
 * Earlier live-index reads, keyed `${chainId}:${oracle}`, each stamped with its read's chain time.
 * Module-level so every consumer of the shared query anchors on the same history: a card that
 * mounts late quotes what the cards already on the page quote.
 */
const liveIndexSamples = new Map<string, { t: number; index: bigint }[]>();

/**
 * Refetch heartbeat that backs off to at least a minute while the read is failing, so a faster
 * opt-in beat (the live rate chart) can't keep hammering an RPC that is rate-limiting or down.
 * Returns to the requested beat on the next success.
 */
const heartbeatWithBackoff = (ms: number) => (query: { state: { status: string } }) =>
  query.state.status === "error" ? Math.max(ms, 60_000) : ms;

/**
 * Live reference rate for each market's oracle, derived from cumulative-index growth.
 *
 * Why not read the protocol's own derived rate: `Views.viewCurrentReferenceRate` sources both
 * ends of its window from RECORDED snapshots, and `RateIndexLib.getIndexAt` extrapolates from
 * the last two once the target is past the newest. So it can hold no information from after
 * the last poke, at any window width — a spike stays on screen until someone pokes again.
 *
 * What this does instead: pair the adapter's LIVE index (projected to the current block, no
 * poke involved) against an earlier index and annualize the growth between them. The earlier
 * index is this session's newest read at least MIN_INDEX_WINDOW_SEC old, or the protocol's last
 * recorded value if that is newer. So after the first refetch the window is about a minute
 * rather than however long it has been since the last poke, and it always ENDS AT NOW. On the
 * first read there is no earlier sample, and the window runs back to the last poke.
 *
 * Venue-agnostic by construction: the only contract call is `getCumulativeIndex()`, which
 * every adapter implements. Adding Morpho or Compound markets needs no frontend change.
 *
 * An oracle that doesn't answer (a spot-convention oracle, which has no cumulative index)
 * simply gets no entry, and the caller falls back to the protocol-derived path.
 */
export const useLiveIndexReferenceRates = (
  referenceRateOracles: (string | undefined)[],
  chainId: number,
  refetchIntervalMs: number = 60_000,
) => {
  const { data: swapCoreInfo } = useDeployedContractInfo({ contractName: "SwapCore" });
  const swapCoreAddress = swapCoreInfo?.address as `0x${string}` | undefined;

  // Sorted + deduped so every consumer on the page builds an identical query key and
  // react-query collapses them onto one request, whatever order the markets arrived in.
  const oracles = useMemo(() => {
    const set = new Set<string>();
    for (const a of referenceRateOracles) {
      if (a && a !== "0x0000000000000000000000000000000000000000") set.add(a.toLowerCase());
    }
    return Array.from(set).sort();
  }, [referenceRateOracles]);

  // Multicall3 carries a getCurrentBlockTimestamp() so the clock can be read in the same
  // aggregate as the indices. Deployed at the same address on every real chain; absent on a
  // bare hardhat node, where we degrade to the browser clock.
  const wagmiConfigForChain = useConfig();
  const multicall3Address = wagmiConfigForChain.chains.find(c => c.id === chainId)?.contracts?.multicall3?.address as
    | `0x${string}`
    | undefined;
  const clockOffset = multicall3Address ? 1 : 0;

  // Every read is keyed by data we already hold — none depends on another's result, so they
  // share ONE multicall rather than needing a second round trip.
  const {
    data: indexRead,
    isLoading: indexLoading,
    error,
  } = useReadContracts({
    contracts: [
      ...(multicall3Address
        ? [
            {
              address: multicall3Address,
              abi: MULTICALL3_CLOCK_ABI,
              functionName: "getCurrentBlockTimestamp" as const,
              chainId,
            },
          ]
        : []),
      ...oracles.flatMap(oracle => [
        {
          address: oracle as `0x${string}`,
          abi: CUMULATIVE_INDEX_ABI,
          functionName: "getCumulativeIndex" as const,
          chainId,
        },
        {
          address: swapCoreAddress,
          abi: ORACLE_INDEX_DATA_ABI,
          functionName: "getOracleIndexData" as const,
          args: [oracle as `0x${string}`],
          chainId,
        },
      ]),
    ],
    query: {
      enabled: oracles.length > 0 && !!swapCoreAddress,
      // The live index moves every block, so this must not be cached for the session:
      // staleTime alone only MARKS data stale, it never fetches. Same 60s heartbeat the
      // Views path used, and still one request regardless of how many markets are on screen.
      // A consumer may ask for a faster beat (the live rate chart); react-query runs the
      // shared query at the shortest interval among its observers, so every card stays in step.
      staleTime: Math.min(30_000, refetchIntervalMs),
      gcTime: Infinity,
      refetchInterval: heartbeatWithBackoff(refetchIntervalMs),
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: true,
      retry: 2,
    },
  });

  /** Lowercased oracle address → annualized rate in WAD, derived from index growth. */
  const { ratesByOracle, liveOracles, reads } = useMemo(() => {
    const ratesByOracle = new Map<string, bigint>();
    const liveOracles = new Set<string>();
    const reads: { key: string; t: number; index: bigint }[] = [];

    // Both ends of the window must be chain time. `liveIndex` is computed at the read block's
    // timestamp, so pairing it with the browser clock would fold two unrelated errors into the
    // rate: a skewed clock (unbounded — a minute fast on a two-minute window under-reports by a
    // third, and still clears MIN_INDEX_WINDOW_SEC), and re-evaluating Date.now() on every
    // consumer that mounts against the SAME cached result, which would have two cards on one
    // page quote different rates from identical data. Reading the clock inside the aggregate
    // makes elapsed exact and identical for every consumer. Only a chain without Multicall3
    // (a bare hardhat node) falls back to the browser clock.
    const clockEntry = multicall3Address ? indexRead?.[0] : undefined;
    const chainNow = clockEntry?.status === "success" ? Number(clockEntry.result as bigint) : undefined;
    const nowSec = chainNow !== undefined && Number.isFinite(chainNow) ? chainNow : Math.floor(Date.now() / 1000);

    oracles.forEach((oracle, i) => {
      const liveEntry = indexRead?.[clockOffset + i * 2];
      const snapEntry = indexRead?.[clockOffset + i * 2 + 1];
      if (liveEntry?.status !== "success" || snapEntry?.status !== "success") return;

      // Both decode as a named object or a positional tuple depending on the ABI/viem pairing.
      const live = liveEntry.result as any;
      const snap = snapEntry.result as any;
      const liveIndex = (Array.isArray(live) ? live[0] : live?.cumulativeIndex) as bigint | undefined;
      const isValid = (Array.isArray(live) ? live[1] : live?.isValid) as boolean | undefined;
      const snapIndex = (Array.isArray(snap) ? snap[0] : snap?.currentIndex) as bigint | undefined;
      const lastUpdate = (Array.isArray(snap) ? snap[1] : snap?.lastUpdate) as bigint | undefined;

      // The oracle answered getCumulativeIndex() at all, so it IS a cumulative adapter —
      // record that even when the reading is unusable, so the caller knows which path applies.
      liveOracles.add(oracle);

      if (!isValid || typeof liveIndex !== "bigint" || typeof snapIndex !== "bigint") return;
      if (typeof lastUpdate !== "bigint" || snapIndex <= 0n) return;

      const key = `${chainId}:${oracle}`;
      reads.push({ key, t: nowSec, index: liveIndex });

      let anchorIndex = snapIndex;
      let anchorTime = Number(lastUpdate);
      for (const s of liveIndexSamples.get(key) ?? []) {
        if (nowSec - s.t >= MIN_INDEX_WINDOW_SEC && s.t > anchorTime) {
          anchorIndex = s.index;
          anchorTime = s.t;
        }
      }

      // No growth: the venue isn't accruing (Aave at zero scaled debt returns the stored
      // index; Morpho only projects while totalBorrowAssets > 0). Nothing to annualize.
      if (liveIndex <= anchorIndex) return;

      const elapsed = nowSec - anchorTime;
      if (!Number.isFinite(elapsed) || elapsed < MIN_INDEX_WINDOW_SEC) return;

      // Take the ratio in bigint first. The indices are ~1e27 and differ by a part in ~1e7,
      // so converting each to a float before dividing would discard the difference entirely.
      const growthWad = ((liveIndex - anchorIndex) * 10n ** 18n) / anchorIndex;
      const growth = Number(growthWad) / 1e18;
      if (!Number.isFinite(growth) || growth <= 0) return;

      // log1p, not log(1 + x): growth is small enough that the naive form loses precision.
      const rate = (Math.log1p(growth) * Number(SECONDS_IN_YEAR_WAD)) / elapsed;
      if (!Number.isFinite(rate) || rate <= 0) return;

      ratesByOracle.set(oracle, BigInt(Math.round(rate * 1e18)));
    });

    return { ratesByOracle, liveOracles, reads };
  }, [oracles, indexRead, multicall3Address, clockOffset, chainId]);

  // Recorded after render, so a read is only ever an anchor for later reads. Every consumer
  // records the same reads; the timestamp check keeps that idempotent.
  useEffect(() => {
    for (const { key, t, index } of reads) {
      const samples = liveIndexSamples.get(key) ?? [];
      if (samples.length > 0 && samples[samples.length - 1].t >= t) continue;
      samples.push({ t, index });
      // Only the newest sample old enough to anchor, and anything newer, can still be chosen.
      let firstUsable = 0;
      samples.forEach((s, j) => {
        if (t - s.t >= MIN_INDEX_WINDOW_SEC) firstUsable = j;
      });
      liveIndexSamples.set(key, samples.slice(firstUsable));
    }
  }, [reads]);

  return {
    ratesByOracle,
    /** Lowercased addresses of the oracles that answered as cumulative-index adapters. */
    liveOracles,
    isLoading: oracles.length > 0 && indexLoading,
    error,
  };
};

/**
 * Every market's reference oracle, off the one aggregate read the markets pages already run.
 *
 * Deliberately calls `viewAllMarkets` with the same args as `useAllMarketsView(0, 100, true)`
 * so it lands on that hook's existing react-query entry — on the markets pages this costs no
 * request at all, and elsewhere it's a single shared aggregate read rather than one read per
 * market. Returns lowercased marketId → referenceRateOracle.
 */
const useReferenceOraclesByMarket = () => {
  const { data: deployedContract } = useDeployedContractInfo({ contractName: "Views" });

  const { data, isLoading } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "viewAllMarkets" as any,
    args: [BigInt(0), BigInt(100), true] as any,
    query: {
      enabled: !!deployedContract?.address && !!deployedContract?.abi,
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
    },
  } as any);

  return useMemo(() => {
    // Both tuple and named outputs, same as useAllMarketsView's normalizer.
    const marketsRaw = ((data as any)?.markets ?? (data as any)?.[0] ?? []) as any[];
    const idsRaw = ((data as any)?.marketIds ?? (data as any)?.[1] ?? []) as string[];

    const byMarket = new Map<string, string>();
    const oracles: string[] = [];
    const len = Math.min(marketsRaw.length, idsRaw.length);
    for (let i = 0; i < len; i++) {
      const item = marketsRaw[i];
      if (!item) continue;
      // referenceRateOracle is field 1 of Types.Market.
      const oracle = Array.isArray(item) ? item[1] : item.referenceRateOracle;
      if (typeof oracle !== "string" || !idsRaw[i]) continue;
      byMarket.set(idsRaw[i].toLowerCase(), oracle);
      oracles.push(oracle);
    }
    return { byMarket, oracles, isLoading };
  }, [data, isLoading]);
};

/**
 * "Current reference rate" for a market.
 *
 * Derived from live cumulative-index growth (see `useLiveIndexReferenceRates`) rather than
 * from `Views.viewCurrentReferenceRate`, which sources both ends of its window from recorded
 * snapshots and so can hold nothing from after the last poke — leaving a spike on screen
 * until someone pokes again. The live derivation always ends at NOW, so a rate that has come
 * back down decays out of the average.
 *
 * Spot-convention oracles have no cumulative index and keep the protocol-derived path. That
 * fallback is not only a display concern: the rate feeds `useAvailableLiquidity`, which gates
 * on a non-zero rate, so dropping it would take down available liquidity, the E508 capacity
 * gate, the E503 dust gate and the util-fee curve with it — the order widget, not just the
 * rate label.
 *
 * Request cost is flat in the number of markets: one shared aggregate read for the oracle
 * map, then one multicall covering every oracle on the page.
 *
 * Use this in user-facing "current rate" displays (prediction cards, hero, market list).
 * The legacy `useReferenceRate(oracleAddress)` is direct-oracle and only works for spot
 * conventions — kept around for tools that still want raw oracle reads.
 */
export const useCurrentReferenceRate = (
  marketId: string | undefined,
  windowSeconds: number = 15 * 60,
  { refetchIntervalMs = 60_000 }: { refetchIntervalMs?: number } = {},
) => {
  const { targetNetwork } = useTargetNetwork();
  const { byMarket, oracles, isLoading: marketsLoading } = useReferenceOraclesByMarket();

  const referenceRateOracle = marketId ? byMarket.get(marketId.toLowerCase()) : undefined;

  const {
    ratesByOracle,
    liveOracles,
    isLoading: liveLoading,
    error: liveError,
  } = useLiveIndexReferenceRates(oracles, targetNetwork.id, refetchIntervalMs);

  const isLiveIndex = referenceRateOracle ? liveOracles.has(referenceRateOracle.toLowerCase()) : false;
  const liveRateWad = isLiveIndex ? ratesByOracle.get(referenceRateOracle!.toLowerCase()) : undefined;

  // Protocol-derived fallback, taken whenever the live derivation has FINISHED without
  // producing a usable rate. Keying it on the rate rather than on `isLiveIndex` matters:
  // `useReadContracts` defaults to allowFailure, so a reverting read comes back as a failure
  // entry inside a query that itself succeeded — react-query never sees a throw, `retry`
  // never fires, and nothing re-reads while the page stays mounted. It also covers the
  // legitimately-unusable cases: a venue that isn't accruing, or a window too short to
  // annualize. Either way the market would otherwise be left with no rate — and so no
  // liquidity, capacity or dust gate, since all three key off it.
  //
  // The two loading checks keep it from firing while resolution is still in flight — without
  // them it runs once per market on first paint, which is the per-market fan-out the batched
  // path exists to avoid. In the healthy case `liveRateWad` is set, so it never fires.
  const fallbackEnabled = !!marketId && !marketsLoading && !liveLoading && liveRateWad === undefined;
  const {
    data,
    isLoading: viewsLoading,
    error: viewsError,
  } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "viewCurrentReferenceRate" as any,
    args: [
      (marketId || "0x0000000000000000000000000000000000000000000000000000000000000000") as `0x${string}`,
      BigInt(windowSeconds),
    ] as any,
    query: {
      enabled: fallbackEnabled,
      staleTime: Math.min(30_000, refetchIntervalMs),
      // Same slow heartbeat as viewAllMarkets: the displayed reference rate should keep
      // moving on a long-open tab now that block-watch is off by default.
      refetchInterval: heartbeatWithBackoff(refetchIntervalMs),
      refetchOnWindowFocus: false,
      retry: 2,
    },
  });

  let fallbackRateWad: bigint | undefined;
  if (data && Array.isArray(data) && data.length >= 2) {
    const rate = data[0];
    const isValid = data[1];
    if (typeof rate === "bigint" && rate > 0n && isValid) {
      fallbackRateWad = rate;
    }
  }

  return {
    referenceRateWad: liveRateWad ?? fallbackRateWad,
    // The fallback only starts once resolution finishes, so a market on that path is still
    // resolving its rate while viewsLoading is true — report that rather than flashing "--".
    isLoading: !!marketId && (marketsLoading || liveLoading || (fallbackEnabled && viewsLoading)),
    error: fallbackEnabled ? viewsError : liveError,
  };
};

/**
 * Net fixed rate a BUY_FLOATING buyer receives once the pool fee is taken out.
 *
 * The contract prices the pool fee into the floating leg the buyer pays
 * (`Views.calculateSwapRate`: referenceRate + utilFee + riskPremium). The UI displays it
 * deducted from the fixed leg instead. Both legs carry the same notional and term, so
 *
 *     Fixed − (Variable + Fee)  ≡  (Fixed − Fee) − Variable
 *
 * and the net is identical. Showing it this way leaves "Pay Variable" as the bare
 * underlying rate — cross-checkable against the venue — and makes the displayed fixed rate
 * the break-even the buyer actually cares about.
 *
 * Goes negative when the pool fee exceeds the fixed rate (reachable past the util-fee kink);
 * that is rendered as-is, since it correctly signals a quote worth refusing.
 */
export const netFixedRateWad = (baseRateWad: bigint | undefined, poolFeeWad: bigint | undefined): bigint | undefined =>
  baseRateWad === undefined ? undefined : baseRateWad - (poolFeeWad ?? 0n);

/** Percent formatter that keeps the sign — net fixed rates may be negative. */
export const formatRatePct = (wad: bigint) =>
  new Intl.NumberFormat("en-US", {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(wad) / 1e18);

/**
 * Compute the "all-in" floating-leg rate for display: referenceRate + utilFee + riskPremium.
 *
 * For BUY_FLOATING the buyer pays the realized floating rate plus locked-at-entry markups.
 * The contract's `Views.calculateSwapRate` returns 0 for FLOATING + Cumulative (sentinel,
 * since settlement uses index ratios), so the UI has to assemble the all-in number itself.
 *
 * `allInWad` is that contract-shaped figure. Displays instead pair `referenceRateWad` with
 * `netFixedWad` (see `netFixedRateWad`) — same net, better-read legs.
 *
 * @param market           The BUY_FLOATING market struct
 * @param marketId         The BUY_FLOATING marketId (used for live reference rate lookup)
 * @param tradeSize        Notional used for util-fee curve evaluation. Pass a representative
 *                         size (e.g. 2% of available liquidity) for table-style displays.
 */
export const useAllInFloatingRate = (
  market: MarketData | undefined,
  marketId: string | undefined,
  tradeSize: bigint | undefined,
) => {
  const { targetNetwork } = useTargetNetwork();
  const { referenceRateWad, isLoading: refLoading } = useCurrentReferenceRate(marketId);
  const { riskPremiumWad } = useRiskPremium(market?.riskPremiumOracle, targetNetwork?.id ?? 31337);
  const { availableLiquidity } = useAvailableLiquidity(
    marketId ?? "",
    referenceRateWad,
    market?.swapTerm,
    market?.leverageMultiplier,
  );

  const totalLiquidity =
    market && referenceRateWad !== undefined
      ? calculateAvailableLiquidity(
          market.pool.totalCollateral,
          referenceRateWad,
          market.swapTerm,
          market.leverageMultiplier,
        )
      : 0n;

  const utilFeeWad =
    tradeSize && availableLiquidity && market
      ? calculateUtilizationFee(
          tradeSize,
          availableLiquidity,
          totalLiquidity,
          market.utilFeeSlopeWad,
          market.kinkUtilization,
          market.maxKinkFeeWad,
        )
      : 0n;

  const allInWad = referenceRateWad !== undefined ? referenceRateWad + utilFeeWad + (riskPremiumWad ?? 0n) : undefined;

  // The fixed leg this market's buyer receives — the market's OWN base rate, not the twin's
  // (a Cumulative pair does not share one base-rate quote). Same read OrderWidget makes, so
  // react-query serves both from one entry.
  const { baseRate: ownBaseRateRaw, isLoading: baseLoading } = useBaseSwapRate(marketId);
  const ownBaseRateWad = (ownBaseRateRaw as unknown as bigint | undefined) ?? undefined;

  const poolFeeWad = utilFeeWad + (riskPremiumWad ?? 0n);
  const netFixedWad = netFixedRateWad(ownBaseRateWad, poolFeeWad);

  const formatPct = formatRatePct;

  return {
    allInWad,
    allInFormatted: allInWad !== undefined ? formatPct(allInWad) : null,
    referenceRateWad,
    referenceRateFormatted: referenceRateWad !== undefined ? formatPct(referenceRateWad) : null,
    utilFeeWad,
    utilFeeFormatted: utilFeeWad > 0n ? formatPct(utilFeeWad) : null,
    riskPremiumWad: riskPremiumWad ?? 0n,
    riskPremiumFormatted: riskPremiumWad && riskPremiumWad > 0n ? formatPct(riskPremiumWad) : null,
    /** utilFee + riskPremium — the LP markup, deducted from the fixed leg for display. */
    poolFeeWad,
    poolFeeFormatted: formatPct(poolFeeWad),
    /** Fixed rate received net of the pool fee. May be negative. */
    netFixedWad,
    netFixedFormatted: netFixedWad !== undefined ? formatPct(netFixedWad) : null,
    // Kept as the reference-rate gate so the "Pay Variable" cell doesn't spin on the base read.
    isLoading: refLoading,
    netFixedLoading: baseLoading,
  };
};

/**
 * Compute the "all-in" fixed-leg rate for display: baseRate + utilFee + riskPremium.
 * Mirror of useAllInFloatingRate but for the BUY_FIXED side; returns the same shape
 * so the table cells can render symmetrically.
 *
 * @param market           The BUY_FIXED market struct
 * @param correspondingMarketId  The BUY_FLOATING (corresponding) marketId — used to read base rate
 * @param tradeSize        Notional used for util-fee curve evaluation
 */
export const useAllInFixedRate = (
  market: MarketData | undefined,
  correspondingMarketId: string | undefined,
  tradeSize: bigint | undefined,
) => {
  const { targetNetwork } = useTargetNetwork();
  const { baseRate: baseRateRaw, isLoading: baseLoading } = useBaseSwapRate(correspondingMarketId);
  const baseRateWad = (baseRateRaw as unknown as bigint | undefined) ?? undefined;
  const { riskPremiumWad } = useRiskPremium(market?.riskPremiumOracle, targetNetwork?.id ?? 31337);
  const { availableLiquidity } = useAvailableLiquidity(
    correspondingMarketId ?? "",
    baseRateWad,
    market?.swapTerm,
    market?.leverageMultiplier,
  );

  const totalLiquidity =
    market && baseRateWad !== undefined
      ? calculateAvailableLiquidity(
          market.pool.totalCollateral,
          baseRateWad,
          market.swapTerm,
          market.leverageMultiplier,
        )
      : 0n;

  const utilFeeWad =
    tradeSize && availableLiquidity && market
      ? calculateUtilizationFee(
          tradeSize,
          availableLiquidity,
          totalLiquidity,
          market.utilFeeSlopeWad,
          market.kinkUtilization,
          market.maxKinkFeeWad,
        )
      : 0n;

  const allInWad = baseRateWad !== undefined ? baseRateWad + utilFeeWad + (riskPremiumWad ?? 0n) : undefined;

  const formatPct = (wad: bigint) =>
    new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(wad) / 1e18);

  return {
    allInWad,
    allInFormatted: allInWad !== undefined ? formatPct(allInWad) : null,
    baseRateWad,
    baseRateFormatted: baseRateWad !== undefined ? formatPct(baseRateWad) : null,
    utilFeeWad,
    utilFeeFormatted: utilFeeWad > 0n ? formatPct(utilFeeWad) : null,
    riskPremiumWad: riskPremiumWad ?? 0n,
    riskPremiumFormatted: riskPremiumWad && riskPremiumWad > 0n ? formatPct(riskPremiumWad) : null,
    isLoading: baseLoading,
  };
};

// Hook to get risk premium from oracle contract (uses same IKairosRateOracle interface)
export const useRiskPremium = (
  riskPremiumOracleAddress: string | undefined,
  chainId: number,
  // Opt-in heartbeat (the live rate chart); otherwise the read holds until invalidated.
  { refetchIntervalMs }: { refetchIntervalMs?: number } = {},
) => {
  const isZeroAddress =
    !riskPremiumOracleAddress || riskPremiumOracleAddress === "0x0000000000000000000000000000000000000000";

  const {
    data: getRateData,
    isLoading: dataLoading,
    error,
  } = useReadContract({
    address: riskPremiumOracleAddress as `0x${string}`,
    abi: ORACLE_GET_RATE_ABI,
    functionName: "getRate",
    args: undefined,
    chainId: chainId as any,
    query: {
      enabled: !isZeroAddress,
      staleTime: refetchIntervalMs ? Math.min(30_000, refetchIntervalMs) : 30_000,
      refetchInterval: refetchIntervalMs ? heartbeatWithBackoff(refetchIntervalMs) : false,
      refetchOnWindowFocus: false,
      retry: 2,
    },
  });

  // The contract normalizes getRate() by the oracle's own decimals() (Utils.getRiskPremiumOracleRate),
  // so assume nothing about 18 here — scale to WAD with the reported decimals.
  const { data: oracleDecimals, isLoading: decimalsLoading } = useReadContract({
    address: riskPremiumOracleAddress as `0x${string}`,
    abi: ORACLE_DECIMALS_ABI,
    functionName: "decimals",
    chainId: chainId as any,
    query: {
      enabled: !isZeroAddress,
      staleTime: Infinity, // immutable per oracle
      refetchOnWindowFocus: false,
      retry: 2,
    },
  });

  let riskPremiumWad: bigint = BigInt(0);
  // Buys on the market revert E605 while a configured oracle reports isValid=false —
  // exposed separately so callers can distinguish "no premium" from "market unbuyable".
  let oracleInvalid = false;

  if (!isZeroAddress && getRateData && Array.isArray(getRateData) && getRateData.length >= 2) {
    const rate = getRateData[0];
    const isValid = getRateData[1];
    if (!isValid) {
      oracleInvalid = true;
    } else if (rate && typeof rate === "bigint" && rate > 0n && oracleDecimals !== undefined) {
      const dec = Number(oracleDecimals);
      riskPremiumWad = dec <= 18 ? rate * 10n ** BigInt(18 - dec) : rate / 10n ** BigInt(dec - 18);
    }
  }

  return {
    riskPremiumWad,
    oracleInvalid,
    isLoading: isZeroAddress ? false : dataLoading || decimalsLoading,
    error: isZeroAddress ? null : error,
  };
};

// Generic ABI for oracle description — all oracles inherit from AbstractReferenceRate
export const ORACLE_DESCRIPTION_ABI = [
  {
    inputs: [],
    name: "description",
    outputs: [{ internalType: "string", name: "", type: "string" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

// Hook to get oracle description from oracle contract
export const useOracleDescription = (oracleAddress: string | undefined, chainId: number) => {
  const {
    data: description,
    isLoading: dataLoading,
    error,
  } = useReadContract({
    address: oracleAddress as `0x${string}`,
    abi: ORACLE_DESCRIPTION_ABI,
    functionName: "description",
    chainId: chainId as any,
    query: {
      enabled: !!oracleAddress,
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
      retry: 2,
    },
  });

  return {
    description,
    isLoading: dataLoading,
    error,
  };
};

/**
 * Batch form of useOracleDescription: one multicall for many oracles. Returns a map keyed by
 * lowercased oracle address; an oracle whose read failed is simply absent. `isLoading` is true
 * until every read has settled.
 */
export const useOracleDescriptions = (oracleAddresses: readonly string[], chainId: number) => {
  const unique = useMemo(
    () => Array.from(new Set(oracleAddresses.filter(Boolean).map(a => a.toLowerCase()))).sort(),
    [oracleAddresses],
  );
  const { data, isLoading } = useReadContracts({
    contracts: unique.map(address => ({
      address: address as `0x${string}`,
      abi: ORACLE_DESCRIPTION_ABI,
      functionName: "description" as const,
      chainId,
    })),
    query: {
      enabled: unique.length > 0,
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: 2,
    },
  });
  const descriptions = useMemo(() => {
    const out: Record<string, string> = {};
    data?.forEach((r, i) => {
      if (r.status === "success" && typeof r.result === "string") out[unique[i]] = r.result;
    });
    return out;
  }, [data, unique]);
  return { descriptions, isLoading: unique.length > 0 && isLoading };
};

// Hook to calculate max return for a market using real data
export const useMaxReturn = (
  marketId: string | undefined,
  market: MarketData | undefined,
  swapRate: bigint | undefined,
) => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [maxReturnValue, setMaxReturnValue] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const calculateMaxReturn = async () => {
      if (!marketId || !market || !swapRate || !publicClient || !targetNetwork) {
        setMaxReturnValue(null);
        setIsLoading(false);
        return;
      }

      // Fixed rate markets always return ∞
      if (market.rateType === 0) {
        setMaxReturnValue("∞");
        setIsLoading(false);
        return;
      }

      // Variable rate markets: calculate based on real market data
      if (market.rateType === 1) {
        setIsLoading(true);
        setError(null);

        try {
          const chainId = String(targetNetwork.id);
          const deployedContractsData = (contracts as any)[chainId];

          if (!deployedContractsData?.SwapCore?.address) {
            throw new Error("Required contracts not found");
          }

          const swapCoreAddress = deployedContractsData.SwapCore.address;

          // Step 1: Get market data to extract term and liquidation threshold
          const rawMarketData = await publicClient.readContract({
            address: swapCoreAddress,
            abi: deployedContractsData.SwapCore.abi,
            functionName: "markets",
            args: [marketId as `0x${string}`],
          });

          // Process market data using shared helper
          const marketData = processMarketData(rawMarketData);
          if (!marketData) {
            throw new Error("Invalid market data");
          }

          // Extract term and liquidation threshold from processed market data
          const term = marketData.swapTerm;
          const leverageMultiplier = marketData.leverageMultiplier;

          // Step 2: Calculate max leverage (local mirror of SwapFormulas.calculateMaxLeverage)
          const maxLeverage = calculateMaxLeverage(swapRate, term, leverageMultiplier);

          // Step 3: Calculate max return
          // Convert swap rate from WAD to decimal (1e18 = 100%)
          const rateAsDecimal = Number(swapRate) / 1e18;
          const rateAsPercentage = rateAsDecimal * 100;

          // Convert term from seconds to years
          const swapTermInYears = Number(term) / (365 * 24 * 60 * 60);

          // Calculate max return: rate * term * leverage
          const maxReturnRate = rateAsPercentage * swapTermInYears * (Number(maxLeverage) / 1e18);

          // Ensure we have a meaningful result
          if (maxReturnRate < 0.01) {
            setMaxReturnValue("0.01%");
          } else {
            setMaxReturnValue(`${maxReturnRate.toFixed(2)}%`);
          }
        } catch (err) {
          console.error("❌ Failed to calculate max return:", err);
          setError(err instanceof Error ? err.message : "Failed to calculate max return");
          setMaxReturnValue("--");
        } finally {
          setIsLoading(false);
        }
      }
    };

    calculateMaxReturn();
  }, [marketId, market, swapRate, publicClient, targetNetwork?.id]);

  return { maxReturnValue, isLoading, error };
};

// Legacy function for backward compatibility - now uses the hook internally
export const maxReturn = (market: MarketData): string => {
  if (market.rateType === 0) {
    // Fixed rate type: return ∞ (infinity symbol)
    return "∞";
  } else if (market.rateType === 1) {
    // Variable rate type: return placeholder until hook is used
    // This function is now deprecated in favor of useMaxReturn hook
    return "Calculating...";
  }
  return "-";
};

// Format token amounts with decimals
export const formatToken = (val: any, decimals: number | undefined) => {
  if (val === undefined || val === null || decimals === undefined) return "-";
  try {
    return `${Number(formatUnits(BigInt(val), decimals)).toLocaleString(undefined, { maximumFractionDigits: 6 })}`;
  } catch {
    return val.toString();
  }
};

// Format required collateral with token decimals
export const formatRequiredCollateral = (
  requiredCollateral: bigint | null,
  decimals: number | undefined,
  notionalAmount: string = "0",
) => {
  if (Number(notionalAmount) === 0) return "-";
  if (requiredCollateral === null || requiredCollateral === undefined || decimals === undefined) return "...";
  try {
    const formattedValue = Number(formatUnits(requiredCollateral, decimals));
    return formattedValue.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    });
  } catch {
    return requiredCollateral.toString();
  }
};

// Process raw market data into MarketData interface
// Matches Types.Market struct field order (indices 0-21)
// Note: cumulativeFloatingIndex and lastUpdate removed - now at oracle level
export const processMarketData = (rawData: any): MarketData | undefined => {
  if (!rawData || rawData.length < 22) return undefined;

  return {
    baseSwapRateOracle: rawData[0], // 0
    referenceRateOracle: rawData[1], // 1
    swapToken: rawData[2], // 2
    leverageMultiplier: BigInt(rawData[3] || 0), // 3
    swapTerm: BigInt(rawData[4] || 0), // 4
    rateType: rawData[5], // 5
    numBuckets: BigInt(rawData[6] || 0), // 6
    exists: rawData[7], // 7
    correspondingMarketId: rawData[8], // 8
    pool: {
      // 9 - pool data. viem decodes the nested Pool struct as a named-key object
      // ({totalShares, totalCollateral, lockedCollateral}), not an indexed tuple,
      // so numeric access returns undefined. Try named first, fall back to indexed
      // in case some caller passes a tuple-shaped value (e.g. from the indexer).
      totalShares: BigInt(rawData[9]?.totalShares ?? rawData[9]?.[0] ?? 0),
      totalCollateral: BigInt(rawData[9]?.totalCollateral ?? rawData[9]?.[1] ?? 0),
      lockedCollateral: BigInt(rawData[9]?.lockedCollateral ?? rawData[9]?.[2] ?? 0),
    },
    utilFeeSlopeWad: BigInt(rawData[10] || 0), // 10
    kinkUtilization: BigInt(rawData[11] || 0), // 11
    maxKinkFeeWad: BigInt(rawData[12] || 0), // 12
    earlyExitAllowed: rawData[13], // 13
    earlyExitFee: BigInt(rawData[14] || 0), // 14
    liquidationIncentive: BigInt(rawData[15] || 0), // 15
    terminated: rawData[16], // 16
    marketOwner: rawData[17], // 17
    bucketInterval: BigInt(rawData[18] || 0), // 18
    riskPremiumOracle: rawData[19] || "0x0000000000000000000000000000000000000000", // 19
    lpWhitelistEnabled: rawData[20] ?? false, // 20
    minCollateral: BigInt(rawData[21] || 0), // 21
  };
};

// Process raw swap position data into SwapPosition interface
// Note: swapId is not returned by the getter (removed from struct), callers must set it separately
// Length check stays at 13 for backward-compat with stale on-chain ABIs that omit liquidationBounty;
// liquidationBounty falls back to 0n until the ABI is regenerated.
export const processSwapMap = (rawData: any): SwapPosition | undefined => {
  if (!rawData || rawData.length < 13) return undefined;

  return {
    swapId: "", // Not in getter return; callers set this from the mapping key
    marketId: rawData[0],
    userAddress: rawData[1],
    settled: Boolean(rawData[2]),
    isEarlyExit: Boolean(rawData[3]),
    collateralBalance: BigInt(rawData[4] || 0),
    notionalAmount: BigInt(rawData[5] || 0),
    baseRate: BigInt(rawData[6] || 0),
    swapRate: BigInt(rawData[7] || 0),
    entryTimestamp: BigInt(rawData[8] || 0),
    entryFloatingIndex: BigInt(rawData[9] || 0),
    poolCollateralBacking: BigInt(rawData[10] || 0),
    utilFee: BigInt(rawData[11] || 0),
    riskPremium: BigInt(rawData[12] || 0),
    liquidationBounty: BigInt(rawData[13] || 0),
  };
};

// Create market summary for table display
export const createMarketSummary = (marketId: string, marketData: MarketData): MarketSummary => {
  return {
    marketId,
    swapToken: marketData.swapToken,
    rateType: formatValue("rateType", marketData.rateType),
    swapTerm: formatValue("swapTerm", marketData.swapTerm),
    poolLockedCollateral: formatPoolValue("lockedCollateral", marketData.pool.lockedCollateral),
    exists: marketData.exists,
  };
};

// Get contract addresses for a given chain
export const getContractAddresses = (chainId: string) => {
  const WETH = (externalContracts as any)[chainId]?.WETH;
  const swapCoreAddress = (contracts as any)[chainId]?.SwapCore?.address;

  return { WETH, swapCoreAddress };
};

// Helper functions for swap positions
export const formatSwapNotional = (val: any, decimals: number) => {
  if (val === undefined || decimals === undefined) return "-";
  try {
    return `${Number(formatUnits(BigInt(val), decimals)).toLocaleString(undefined, { maximumFractionDigits: 6 })}`;
  } catch {
    return val.toString();
  }
};

export const formatSwapCollateral = (val: any, decimals: number) => {
  if (val === undefined || decimals === undefined) return "-";
  try {
    return `${Number(formatUnits(BigInt(val), decimals)).toLocaleString(undefined, { maximumFractionDigits: 6 })}`;
  } catch {
    return val.toString();
  }
};

export const formatSwapRate = (val: any) => {
  if (val === undefined) return "-";
  try {
    // Debug: log the raw rate value to understand the format

    // Try different conversion methods to find the right one
    const rateAsNumber = Number(val);

    // If it's a very large number, it might be in wei or a different format
    if (rateAsNumber > 1000000) {
      // Try dividing by 1e18 (WAD format)
      const rateAsWad = rateAsNumber / 10 ** 18;

      // For now, use WAD format as it's most common for rates
      // If 1e18 = 1%, then we don't multiply by 100
      return `${rateAsWad.toFixed(2)}%`;
    } else {
      // If it's a reasonable number, treat as basis points
      const rateAsPercentage = rateAsNumber / 100;
      return `${rateAsPercentage.toFixed(2)}%`;
    }
  } catch {
    return val.toString();
  }
};

// Hook to get all market data for a list of market IDs
export const useAllMarketsData = (marketIds: string[]) => {
  const [marketsData, setMarketsData] = useState<MarketData[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });

  // Memoize the market IDs to prevent unnecessary re-renders
  const memoizedMarketIds = useMemo(() => marketIds, [JSON.stringify(marketIds)]);

  // Reset state when network changes
  useEffect(() => {
    setMarketsData([]);
    setError(null);
    setIsLoading(false);
  }, [targetNetwork?.id]);

  useEffect(() => {
    // Early return for empty market IDs
    if (!memoizedMarketIds?.length) {
      setMarketsData([]);
      setError(null);
      setIsLoading(false);
      return;
    }

    // Early return for missing dependencies
    if (!publicClient || !targetNetwork?.id) {
      setMarketsData([]);
      setError(null);
      setIsLoading(false);
      return;
    }

    // Only set loading if we're actually going to fetch
    setIsLoading(true);

    const fetchMarkets = async () => {
      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (contracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found");
        }

        const results = await Promise.all(
          memoizedMarketIds.map(async marketId => {
            try {
              const data = await publicClient.readContract({
                address: swapCore.address,
                abi: swapCore.abi,
                functionName: "markets",
                args: [marketId as `0x${string}`],
              });
              return data;
            } catch {
              // Market doesn't exist or failed to fetch - this is normal
              return null;
            }
          }),
        );

        const validMarkets = results
          .filter((data): data is any => data !== null)
          .map(processMarketData)
          .filter((market): market is MarketData => market !== undefined && market.exists);

        setMarketsData(validMarkets);
      } catch (err) {
        console.error("Error fetching markets:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch markets");
      } finally {
        setIsLoading(false);
      }
    };

    fetchMarkets();
  }, [memoizedMarketIds, publicClient, targetNetwork?.id]);

  return { marketsData, isLoading, error };
};

// Single-call markets fetch via Views.viewAllMarkets with pagination and active filter
export const useAllMarketsView = (offset: number = 0, limit: number = 100, onlyActive: boolean = true) => {
  const { targetNetwork } = useTargetNetwork();
  // Pin to targetNetwork's chain — a bare usePublicClient() follows the wallet's chain,
  // which would send the fallback viewAllMarkets read to the wrong RPC when the wallet
  // is connected to a different network than the app is targeting.
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [marketIds, setMarketIds] = useState<string[]>([]);
  const [marketsData, setMarketsData] = useState<MarketData[]>([]);
  // On-chain count of ALL markets matching the onlyActive filter — the page-limit-clamped
  // marketsData.length is not this, so "showing X of Y" summaries must use totalMarkets.
  const [totalMarkets, setTotalMarkets] = useState<number | undefined>(undefined);
  // Start true: the first effect pass always lands in a loading/fetching branch, and
  // starting false renders a one-frame "No Markets Available" flash on every mount.
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Get contract info to ensure ABI is loaded
  const { data: deployedContract, isLoading: contractLoading } = useDeployedContractInfo({
    contractName: "Views",
  });

  // Read via Scaffold-ETH hook to respect active network and contract registry
  const {
    data: viewAllResult,
    isLoading: viewLoading,
    isFetching: viewFetching,
    error: viewError,
  } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "viewAllMarkets" as any,
    args: [BigInt(offset), BigInt(limit), onlyActive] as any,
    query: {
      enabled: !!targetNetwork?.id && !!deployedContract?.address && !!deployedContract?.abi,
      staleTime: 30_000, // 30s — prevent refetch on every block
      // With block-watch off by default (useScaffoldReadContract) nothing else refreshes a
      // long-open markets tab. One slow heartbeat on this single aggregate read keeps the
      // table's rates moving at a fraction of the old per-block cost.
      refetchInterval: 60_000,
      refetchOnMount: true,
      refetchOnWindowFocus: false,
    },
  } as any);

  // Ref to track previous data fingerprint (prevents unnecessary re-renders on every block)
  const prevDataRef = useRef<string>("");

  // Reset state when network changes
  useEffect(() => {
    setMarketIds([]);
    setMarketsData([]);
    setTotalMarkets(undefined);
    setError(null);
    setIsLoading(false);
    // Clear the fingerprint too — it shadows the state arrays above. Leaving it
    // stale lets updateMarketsIfChanged suppress the re-delivery of identical
    // data after a reset, leaving the markets list permanently empty until a
    // remount (the away-and-back workaround).
    prevDataRef.current = "";
  }, [targetNetwork?.id]);

  // Only update state if data actually changed (avoids re-render cascade)
  const updateMarketsIfChanged = useCallback((newMarkets: MarketData[], newIds: string[]) => {
    // Build a lightweight fingerprint from IDs + key market fields
    const fingerprint =
      newIds.join(",") +
      "|" +
      newMarkets
        .map(m => `${m.baseSwapRateOracle}:${m.referenceRateOracle}:${String(m.swapTerm)}:${m.terminated}`)
        .join(",");
    if (fingerprint === prevDataRef.current) return; // unchanged — skip setState
    prevDataRef.current = fingerprint;
    setMarketsData(newMarkets);
    setMarketIds(newIds);
  }, []);

  useEffect(() => {
    // Prefer scaffold read results when available
    if (viewLoading || contractLoading) {
      setIsLoading(true);
      return;
    }
    // Data wins over error, and errors must not stick.
    //
    // react-query keeps the last error cached across client-side navigations. On a
    // remount (e.g. Link navigation back to /markets) the observer reports that stale
    // error immediately while refetchOnMount's refetch is still in flight. The old
    // order (error checked before data, error never cleared on success) latched that
    // one stale/transient error into local state permanently: even after the refetch
    // succeeded and markets data arrived, the page kept rendering "Error Loading
    // Markets" until a hard refresh remounted with a clean cache. So:
    //   1. process data first whenever we have any (fresh or cached),
    //   2. clear the error state when data lands,
    //   3. while an error is only the stale artifact of a refetch in flight, stay in
    //      the loading state instead of flashing the error screen.
    if (viewAllResult) {
      try {
        // Support both tuple and named outputs from viem
        const marketsRaw = (viewAllResult as any)?.markets ?? (viewAllResult as any)?.[0] ?? [];
        const idsRaw = ((viewAllResult as any)?.marketIds ?? (viewAllResult as any)?.[1] ?? []) as string[];
        const totalRaw = (viewAllResult as any)?.total ?? (viewAllResult as any)?.[2];
        setTotalMarkets(totalRaw !== undefined ? Number(totalRaw) : undefined);

        // Sanity check: markets and ids should have same length
        if (marketsRaw.length !== idsRaw.length) {
          console.error("[useAllMarketsView] Length mismatch:", {
            marketsLen: marketsRaw.length,
            idsLen: idsRaw.length,
            marketsRaw: marketsRaw,
            idsRaw: idsRaw,
          });
          throw new Error(`Markets and marketIds length mismatch: ${marketsRaw.length} vs ${idsRaw.length}`);
        }

        const alignedMarkets: MarketData[] = [];
        const alignedIds: string[] = [];
        const minLen = Math.min(marketsRaw.length, idsRaw.length);
        for (let i = 0; i < minLen; i++) {
          const item = marketsRaw[i];
          // Normalize named-object outputs into tuple shape expected by processMarketData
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
                item.minCollateral, // 21
              ];

          const m = processMarketData(tupleLike);
          if (m && m.exists) {
            alignedMarkets.push(m);
            alignedIds.push(idsRaw[i]);
          }
        }
        updateMarketsIfChanged(alignedMarkets, alignedIds);
        setError(null);
        setIsLoading(false);
        return;
      } catch (e) {
        // fall through to viem path if something goes wrong
        console.error("[useAllMarketsView] error in scaffold path:", e);
      }
    }
    if (viewError) {
      if (viewFetching) {
        // Stale cached error, refetch in flight — report loading, not failure.
        setIsLoading(true);
        return;
      }
      setError(viewError instanceof Error ? viewError.message : String(viewError));
      setIsLoading(false);
      return;
    }

    const fetchAll = async () => {
      if (!publicClient || !targetNetwork?.id) {
        setMarketIds([]);
        setMarketsData([]);
        setIsLoading(false);
        setError(null);
        return;
      }

      setIsLoading(true);
      setError(null);

      try {
        const deployed = contracts as any;
        const chainKey = String(targetNetwork.id);
        // Only the target chain's own Views. The old "any chain that has Views"
        // fallback picked Base's address on chains without a deployment (e.g.
        // mainnet, oracles only) and called it there — the read returned no data
        // and surfaced as "Error Loading Markets" instead of an empty list.
        const views = deployed[chainKey]?.Views ?? deployed[targetNetwork.id]?.Views;

        if (!views?.address || !views?.abi) {
          setMarketsData([]);
          setMarketIds([]);
          setIsLoading(false);
          return;
        }

        const callArgs = [BigInt(offset), BigInt(limit), onlyActive] as const;

        const result = (await publicClient.readContract({
          address: views.address,
          abi: views.abi,
          functionName: "viewAllMarkets",
          args: callArgs as any,
        })) as any;

        // result is tuple: [markets, marketIds, total]
        const marketsRaw = (result?.[0] || []) as any[];
        const idsRaw = (result?.[1] || []) as string[];
        const total = result?.[2];
        setTotalMarkets(total !== undefined ? Number(total) : undefined);

        // Preserve 1:1 alignment between markets and ids
        const alignedMarkets: MarketData[] = [];
        const alignedIds: string[] = [];
        const minLen = Math.min(marketsRaw.length, idsRaw.length);
        for (let i = 0; i < minLen; i++) {
          const m = processMarketData(marketsRaw[i]);
          if (m && m.exists) {
            alignedMarkets.push(m);
            alignedIds.push(idsRaw[i]);
          }
        }

        updateMarketsIfChanged(alignedMarkets, alignedIds);
      } catch (err) {
        console.error("Error fetching markets via Views:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch markets via Views");
        updateMarketsIfChanged([], []);
      } finally {
        setIsLoading(false);
      }
    };

    fetchAll();
  }, [
    publicClient,
    targetNetwork?.id,
    offset,
    limit,
    onlyActive,
    viewAllResult,
    viewLoading,
    viewFetching,
    viewError,
    contractLoading,
    updateMarketsIfChanged,
  ]);

  return { marketsData, marketIds, totalMarkets, isLoading, error };
};

// Shared utility functions for swap positions (used by both market and portfolio pages)
export const getSwapStatus = (
  swap: SwapPosition | null,
  currentBlockTimestamp: number | null,
  marketSwapTerm: bigint | undefined,
) => {
  if (!swap || !currentBlockTimestamp) return "...";

  const entryTimestamp = Number(swap.entryTimestamp);
  const swapTerm = Number(marketSwapTerm || 0);
  const expiryTimestamp = entryTimestamp + swapTerm;
  const isExpired = expiryTimestamp && currentBlockTimestamp > expiryTimestamp;
  const isLpCollateralReleased = swap.settled;

  if (isExpired) {
    return "Expired";
  } else if (isLpCollateralReleased) {
    return "Closed";
  } else {
    return "Open";
  }
};

export const getSwapType = (marketRateType: number | undefined) => {
  if (marketRateType === undefined) return "-";
  return marketRateType === 0 ? "FIXED" : "VARIABLE";
};

export const useTokenSymbol = (tokenAddress: string | undefined) => {
  const [symbol, setSymbol] = useState<string | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  // Pin to targetNetwork's chain — a bare usePublicClient() follows the wallet's chain, which sends
  // these symbol reads to the wallet's RPC (e.g. public mainnet.base.org → 429) instead of the fork.
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const tokenCache = useTokenSymbolCache();

  useEffect(() => {
    // Early return if no token address or public client
    if (!tokenAddress || !publicClient) {
      setSymbol(undefined);
      setIsLoading(false);
      setError(null);
      return;
    }

    // Early return if no target network
    if (!targetNetwork) {
      setSymbol(undefined);
      setIsLoading(false);
      setError(null);
      return;
    }

    const fetchSymbol = async () => {
      setIsLoading(true);
      setError(null);

      try {
        const cacheKey = `${targetNetwork.id}:${tokenAddress.toLowerCase()}`;
        // Check context cache first
        const cached = tokenCache?.getSymbol(cacheKey);
        if (cached) {
          setSymbol(cached);
          setIsLoading(false);
          return;
        }

        // Get the MockERC20 ABI from deployed contracts
        const chainId = String(targetNetwork.id);
        const mockERC20 = (contracts as any)[chainId]?.MockERC20;
        if (!mockERC20?.abi) {
          throw new Error("MockERC20 ABI not found");
        }

        const symbolData = await publicClient.readContract({
          address: tokenAddress as `0x${string}`,
          abi: mockERC20.abi,
          functionName: "symbol",
          args: [],
        });

        const resolved = symbolData as string;
        tokenCache?.setSymbol(cacheKey, resolved);
        setSymbol(resolved);
      } catch (err) {
        console.error("Error fetching token symbol:", err);
        setError(err instanceof Error ? err.message : "Unknown error");
        setSymbol(undefined);
      } finally {
        setIsLoading(false);
      }
    };

    fetchSymbol();
  }, [tokenAddress, publicClient, targetNetwork?.id]);

  return { symbol, error, isLoading };
};

// Hook to get user's total collateral for a specific swap token
// Note: Buyers no longer have a global balance - they supply collateral directly in buySwap
// and receive it back directly on settlement. This hook returns 0n for backwards compatibility.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export const useUserTotalCollateral = (userAddress: string | undefined, swapToken: string | undefined) => {
  // Buyers no longer have a global balance - return 0n for backwards compatibility
  const refetch = useCallback(async () => {
    // No-op - buyers don't have global balances anymore
  }, []);

  return { totalBuyerCollateral: 0n, isLoading: false, error: null, refetch };
};

// Hook to get all swap positions for a specific market
export const useMarketSwapPositions = (marketId: string) => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [marketSwapPositions, setMarketSwapPositions] = useState<Array<{ swapId: string; swap: SwapPosition | null }>>(
    [],
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchMarketSwapPositions = async () => {
      if (!marketId || !publicClient || !targetNetwork) {
        setMarketSwapPositions([]);
        return;
      }

      setIsLoading(true);
      setError(null);

      try {
        const chainId = String(targetNetwork.id);
        const swapCore = (contracts as any)[chainId]?.SwapCore;

        if (!swapCore?.address || !swapCore?.abi) {
          throw new Error("SwapCore contract not found");
        }

        // Get all swap IDs
        const allSwapIds = await publicClient.readContract({
          address: swapCore.address,
          abi: swapCore.abi,
          functionName: "getAllSwapIds",
          args: [],
        });

        if (!allSwapIds || !Array.isArray(allSwapIds)) {
          setMarketSwapPositions([]);
          return;
        }

        // Filter swaps by market and fetch position data
        const marketPositions: Array<{ swapId: string; swap: SwapPosition | null }> = [];

        for (const swapId of allSwapIds) {
          try {
            const rawSwapPosition = await publicClient.readContract({
              address: swapCore.address,
              abi: swapCore.abi,
              functionName: "swapPositions",
              args: [swapId],
            });

            const swapPosition = processSwapMap(rawSwapPosition);

            // Only include swaps from the specified market
            if (swapPosition && swapPosition.marketId === marketId) {
              swapPosition.swapId = swapId;
              marketPositions.push({
                swapId,
                swap: swapPosition,
              });
            }
          } catch {
            // Still add the swap ID even if we can't fetch the position
            marketPositions.push({
              swapId,
              swap: null,
            });
          }
        }

        setMarketSwapPositions(marketPositions);
      } catch (err) {
        console.error("Error fetching market swap positions:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch swap positions");
        setMarketSwapPositions([]);
      } finally {
        setIsLoading(false);
      }
    };

    fetchMarketSwapPositions();
  }, [marketId, publicClient, targetNetwork?.id]);

  return { marketSwapPositions, isLoading, error };
};

// Hook to calculate required buyer collateral using SwapFormulas contract
export const useRequiredBuyerCollateral = (
  marketId: string,
  notionalAmount: string,
  baseRate: bigint | undefined, // Base rate from oracle in WAD
  utilFee: bigint | undefined, // Utilization fee in WAD
  riskPremium: bigint | undefined, // Risk premium from oracle in WAD
  swapTerm: bigint | undefined, // Swap term in seconds
  leverageMultiplier: bigint | undefined, // Liquidation threshold in WAD
  tokenDecimals: number | undefined, // swapToken ERC20 decimals (was hardcoded to 6)
) => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [requiredCollateral, setRequiredCollateral] = useState<bigint | null>(null);
  // The `notionalAmount` `requiredCollateral` was actually computed for. `isLoading` alone cannot
  // establish freshness: the early return below leaves it untouched, and it is only set true once
  // this effect runs — so a render between a notional change and that effect sees the PREVIOUS
  // notional's collateral with isLoading false. A caller that divides by the quoted total (solving
  // a notional from a target spend) turns that mismatch into a badly wrong size, so expose the
  // notional the value belongs to and let callers assert it rather than infer it.
  const [solvedForNotional, setSolvedForNotional] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (
      !marketId ||
      !notionalAmount ||
      Number(notionalAmount) === 0 ||
      baseRate === undefined ||
      utilFee === undefined ||
      riskPremium === undefined ||
      !swapTerm ||
      !leverageMultiplier ||
      !publicClient ||
      !Number.isFinite(tokenDecimals) ||
      // Market creation is permissionless, so a swapToken can validly have 0 decimals. NaN (the
      // not-loaded sentinel) is already rejected above; only negatives are invalid here.
      (tokenDecimals as number) < 0
    ) {
      setRequiredCollateral(null);
      setSolvedForNotional(null);
      return;
    }

    // Reads are not ordered: a slower earlier request can land after a faster later one and leave
    // the state matched to the wrong notional with isLoading already false.
    let ignore = false;

    setIsLoading(true);
    setError(null);

    const calculateCollateral = async () => {
      try {
        const chainId = String(targetNetwork.id);
        const swapFormulas = (contracts as any)[chainId]?.SwapFormulas;

        if (!swapFormulas?.address || !swapFormulas?.abi) {
          throw new Error("SwapFormulas contract not found");
        }

        // Convert notional amount using the swapToken's decimals.
        const notionalAmountBigInt = parseUnits(notionalAmount, tokenDecimals as number);

        // Call the calculateBuyerCollateral function with all 6 parameters
        // function calculateBuyerCollateral(notional, baseRateWad, utilFeeWad, riskPremiumWad, term, leverageMultiplierWad)
        const result = await publicClient.readContract({
          address: swapFormulas.address,
          abi: swapFormulas.abi,
          functionName: "calculateBuyerCollateral",
          args: [notionalAmountBigInt, baseRate, utilFee, riskPremium, swapTerm, leverageMultiplier],
        });

        if (ignore) return;
        setRequiredCollateral(result as bigint);
        setSolvedForNotional(notionalAmount);
      } catch (err) {
        if (ignore) return;
        console.error("Error calculating required collateral:", err);
        setError(err instanceof Error ? err.message : "Unknown error");
        // Drop the value rather than leaving the previous notional's collateral standing behind an
        // error flag most callers don't read.
        setRequiredCollateral(null);
        setSolvedForNotional(null);
      } finally {
        if (!ignore) setIsLoading(false);
      }
    };

    calculateCollateral();
    return () => {
      ignore = true;
    };
  }, [
    marketId,
    notionalAmount,
    baseRate,
    utilFee,
    riskPremium,
    swapTerm,
    leverageMultiplier,
    tokenDecimals,
    publicClient,
    targetNetwork.id,
  ]);

  return { requiredCollateral, solvedForNotional, isLoading, error };
};

// Hook to calculate maximum leverage for a market
export const useLeverageCalculation = (
  marketId: string | undefined,
  notionalAmount: bigint | undefined,
  networkId: number,
  correspondingMarketId: string | undefined,
) => {
  const [leverage, setLeverage] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });

  useEffect(() => {
    const calculateLeverage = async () => {
      if (
        !marketId ||
        !notionalAmount ||
        !publicClient ||
        !targetNetwork ||
        targetNetwork.id !== networkId ||
        !correspondingMarketId
      ) {
        setLeverage(null);
        setIsLoading(false);
        setError(null);
        return;
      }

      setIsLoading(true);
      setError(null);

      try {
        const chainId = String(targetNetwork.id);
        const deployedContractsData = (contracts as any)[chainId];

        if (!deployedContractsData?.SwapCore?.address || !deployedContractsData?.Views?.address) {
          throw new Error("Required contracts not found");
        }

        const swapCoreAddress = deployedContractsData.SwapCore.address;
        const viewsAddress = deployedContractsData.Views.address;

        // Step 1: Get swap rate from Views contract
        const swapResult = await publicClient.readContract({
          address: viewsAddress,
          abi: deployedContractsData.Views.abi,
          functionName: "calculateSwapRate" as any,
          args: [marketId as `0x${string}`, notionalAmount],
        });

        // Safe destructuring
        const swapRate = swapResult as bigint | undefined;
        if (swapRate === undefined) {
          throw new Error("Invalid swap rate");
        }

        // Step 2: Get market data to extract term and liquidation threshold
        const rawMarketData = await publicClient.readContract({
          address: swapCoreAddress,
          abi: deployedContractsData.SwapCore.abi,
          functionName: "markets",
          args: [marketId as `0x${string}`],
        });

        // Process market data using shared helper
        const marketData = processMarketData(rawMarketData);
        if (!marketData) {
          throw new Error("Invalid market data");
        }

        // Extract term and liquidation threshold from processed market data
        const term = marketData.swapTerm;
        const leverageMultiplier = marketData.leverageMultiplier;

        // Step 3: Calculate max leverage (local mirror of SwapFormulas.calculateMaxLeverage)
        const maxLeverage = calculateMaxLeverage(swapRate, term, leverageMultiplier);

        const leverageDecimal = Number(maxLeverage) / 1e18;
        setLeverage(leverageDecimal);
      } catch (err) {
        // A decoded E-code is an on-chain state signal (E610 stale oracle, E605 invalid risk
        // premium, E702 trade exceeds liquidity, ...), not a bug: surface it through the error
        // state without logging a stack trace per market per render.
        const code = extractErrorCode(err);
        if (code) {
          setError(getFriendlyErrorMessage(err) ?? code);
        } else {
          console.error("Failed to calculate leverage:", err);
          setError(err instanceof Error ? err.message : "Failed to calculate leverage");
        }
        setLeverage(null);
      } finally {
        setIsLoading(false);
      }
    };

    calculateLeverage();
  }, [marketId, notionalAmount, networkId, publicClient, targetNetwork?.id, correspondingMarketId]);

  return { leverage, isLoading, error };
};

// Hook to calculate swap rate for a market with given notional amount
/**
 * Reads the seasoned utilization fee SwapCore.buySwap would actually charge, straight from the
 * contract (Views.previewUtilizationFee), instead of replicating the curve in TS. The on-chain value
 * prices liquidity against a 1h EMA and blends over-capacity trades at f(100%) — neither reproducible
 * off-chain — so this is the authoritative number. Returns a WAD fee (1e18 = 100%), or undefined while
 * the read is loading/erroring or before the view is deployed; callers treat undefined as "not ready"
 * (quoting and collateral stay disabled until it resolves) rather than substituting an estimate.
 */
export const usePreviewUtilizationFee = (marketId: string | undefined, notionalAmount: bigint | undefined) => {
  const { data, isLoading, error } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "previewUtilizationFee" as any,
    args: [
      (marketId || "0x0000000000000000000000000000000000000000000000000000000000000000") as `0x${string}`,
      notionalAmount ?? 0n,
    ] as any,
    // Quote input for a pending trade (only enabled while a notional is typed) — must not go stale.
    watch: true,
    query: {
      enabled: !!marketId && notionalAmount !== undefined && notionalAmount > 0n,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  } as any);

  // Honor the "undefined while erroring" contract: React Query keeps the last-successful `data`
  // after a failed refetch (e.g. the oracle trips mid-session, or an RPC blip past retry), so surface
  // undefined when `error` is set — otherwise callers would keep quoting on a stale fee instead of
  // disabling. A transient one-block error just shows not-ready until the next block's read succeeds.
  return { utilizationFee: error ? undefined : (data as bigint | undefined), isLoading, error };
};

// ─── Views v2 LP read surface ────────────────────────────────────────────────
// The frontend's sanctioned source for mint/burn-priced amounts and settlement-
// vesting state (Views lens, #1145) — never replicate this math client-side. All
// hooks follow the usePreviewUtilizationFee conventions: `undefined` while
// loading/erroring (callers disable, never estimate), and preview reverts are
// legitimate state signals surfaced via `errorCode` for the UI to branch on:
//   E400 zero/dust amount · E405 insufficient available collateral · E407 no
//   shares · E413 same-block deposit · E414 floor-priced pool (deposit would be
//   diluted) · E415 expired-unsettled swap at queue head (settle first) · E416
//   last LP must retain a share · E417 cap-active idle full exit · E419
//   settlement vesting still dripping (full exit blocked until dripEnd) ·
//   E728 stale/invalid rate index
// Until the Views redeploy reaches a chain these hit the old lens and error
// (→ undefined): the UI degrades to disabled states, never to wrong numbers.

const ZERO_MARKET_ID = "0x0000000000000000000000000000000000000000000000000000000000000000";

/** Sentinel accepted by previewWithdraw / withdrawCollateral meaning "full exit". */
export const FULL_EXIT_AMOUNT = maxUint256;

// Precise ABI-derived return types for the new lens functions. useScaffoldReadContract's own
// `data` typing degrades to an all-contracts union (its return cast drops TContractName), so
// each hook below re-asserts the exact type at its boundary — consumers get full typing.
type ViewsReturn<F extends ExtractAbiFunctionNames<ContractAbi<"Views">, "pure" | "view">> = AbiFunctionReturnType<
  ContractAbi<"Views">,
  F
>;
export type MarketPoolState = ViewsReturn<"viewMarketPoolState">;
export type LpDashboardEntry = ViewsReturn<"viewLPDashboard">[number];

/**
 * Exact (sharesOut, mintPrice) that SwapCore.supplyCollateral would produce for
 * `collateralAmount` (token decimals) this block — deposits price at the MINT price,
 * not the fair midpoint. Source of a real minSharesOut. Cross-block drift between
 * preview and execution is what the slippage tolerance is for.
 */
export const usePreviewSupply = (marketId: string | undefined, collateralAmount: bigint | undefined) => {
  const { data, isLoading, error, refetch } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "previewSupply",
    args: [(marketId || ZERO_MARKET_ID) as `0x${string}`, collateralAmount ?? 0n],
    // Sources minSharesOut for a pending deposit; submit only re-previews after a settle — keep it live.
    watch: true,
    query: {
      enabled: !!marketId && marketId !== ZERO_MARKET_ID && collateralAmount !== undefined && collateralAmount > 0n,
      staleTime: 12_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  });

  const result = error ? undefined : (data as ViewsReturn<"previewSupply"> | undefined);
  return {
    sharesOut: result?.[0],
    mintPrice: result?.[1],
    errorCode: extractErrorCode(error),
    isLoading,
    error,
    // For submit-time re-previews (e.g. after auto-settling an E415 queue head).
    refetch: refetch as unknown as () => Promise<{ data: ViewsReturn<"previewSupply"> | undefined }>,
  };
};

/**
 * Exact (sharesBurned, amountOut, capApplied, effectivePrice) that
 * SwapCore.withdrawCollateral would produce this block — withdrawals price at the
 * BURN price, clamped to entryPrice while the profit-vest cap is active
 * (capApplied). Pass FULL_EXIT_AMOUNT (or any amount ≥ full value) for a full
 * exit. Source of real maxSharesToRedeem / minCollateralOut values.
 */
export const usePreviewWithdraw = (
  marketId: string | undefined,
  lpAddress: string | undefined,
  amount: bigint | undefined,
) => {
  const { data, isLoading, error, refetch } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "previewWithdraw",
    args: [(marketId || ZERO_MARKET_ID) as `0x${string}`, lpAddress, amount ?? 0n],
    // Sources the withdraw slippage args; submit only re-previews after a settle — keep it live.
    watch: true,
    query: {
      enabled: !!marketId && marketId !== ZERO_MARKET_ID && !!lpAddress && amount !== undefined && amount > 0n,
      staleTime: 12_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  });

  const result = error ? undefined : (data as ViewsReturn<"previewWithdraw"> | undefined);
  return {
    sharesBurned: result?.[0],
    amountOut: result?.[1],
    capApplied: result?.[2],
    effectivePrice: result?.[3],
    errorCode: extractErrorCode(error),
    isLoading,
    error,
    // For submit-time re-previews (e.g. after auto-settling an E415 queue head).
    refetch: refetch as unknown as () => Promise<{ data: ViewsReturn<"previewWithdraw"> | undefined }>,
  };
};

/**
 * This LP's pro-rata claim (token decimals) on the market's still-withheld
 * settlement-vesting reserve — value that is theirs but not yet withdrawable at
 * the burn price. Decays to 0 by the drip end; a dripEnd countdown, if wanted,
 * comes from the indexer's vestingReserveEvent (dripEnd is not exposed on-chain).
 */
export const useLpVestingClaim = (marketId: string | undefined, lpAddress: string | undefined) => {
  const { data, isLoading, error, refetch } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "lpVestingClaim",
    args: [(marketId || ZERO_MARKET_ID) as `0x${string}`, lpAddress],
    query: {
      enabled: !!marketId && marketId !== ZERO_MARKET_ID && !!lpAddress,
      staleTime: 12_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  });

  return {
    vestingClaim: error ? undefined : (data as ViewsReturn<"lpVestingClaim"> | undefined),
    isLoading,
    error,
    refetch,
  };
};

/**
 * Single-call market-page pool payload: mint/burn/fair prices, vestingOutstanding,
 * pool metrics, availableCollateral, utilizationWad, capBinds, and lpOpsBlocked
 * (an expired-unsettled swap sits at the queue head — LP ops revert E415 until
 * someone settles it). Replaces stitching usePoolSharePrice + usePoolMetrics +
 * useMarketTotals on market surfaces.
 */
export const useMarketPoolState = (marketId: string | undefined) => {
  const { data, isLoading, error, refetch } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "viewMarketPoolState",
    args: [(marketId || ZERO_MARKET_ID) as `0x${string}`],
    query: {
      enabled: !!marketId && marketId !== ZERO_MARKET_ID,
      staleTime: 12_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  });

  return {
    poolState: error ? undefined : (data as MarketPoolState | undefined),
    errorCode: extractErrorCode(error),
    isLoading,
    error,
    refetch: refetch as unknown as () => Promise<{ data: MarketPoolState | undefined }>,
  };
};

/**
 * Batched per-market LP position payload (markets where the LP holds shares):
 * position, burnValue (burn-priced value of every share, cap-aware), fairValue (informational MtM),
 * all three prices, on-chain capActive, vestingClaim, pool vestingOutstanding,
 * market config, and oracle description. Replaces viewLPPositions + the client-side
 * deriveVestState replicas on portfolio surfaces.
 */
export const useLpDashboard = (lpAddress: string | undefined, marketIds: string[] | undefined) => {
  const { data, isLoading, error, refetch } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "viewLPDashboard",
    args: [lpAddress, (marketIds ?? []).map(id => id as `0x${string}`)],
    // User LP positions/values; nothing refetches this after a supply/withdraw — keep it live.
    watch: true,
    query: {
      enabled: !!lpAddress && (marketIds?.length ?? 0) > 0,
      staleTime: 12_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  });

  return {
    entries: error ? undefined : (data as readonly LpDashboardEntry[] | undefined),
    isLoading,
    error,
    refetch,
  };
};

/** Opt-in for reads that anchor a pending trade's slippage/collateral: refetch every block instead of
 *  going static while mounted. Display-only consumers (market tables) leave it off. */
export type LiveReadOptions = { watch?: boolean };

export const useSwapRate = (
  marketId: string | undefined,
  notionalAmount: bigint | undefined,
  { watch = false }: LiveReadOptions = {},
) => {
  const {
    data: swapResult,
    isLoading,
    error,
  } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "calculateSwapRate" as any,
    args: [
      (marketId || "0x0000000000000000000000000000000000000000000000000000000000000000") as `0x${string}`,
      notionalAmount || BigInt("1000000000000"),
    ] as any,
    watch,
    query: {
      enabled: !!marketId && !!notionalAmount,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
      // A decoded contract revert (E610 stale oracle, ...) is deterministic — retrying only
      // multiplies RPC load; keep retries for transport errors.
      retry: (failureCount: number, err: unknown) => !extractErrorCode(err) && failureCount < 2,
    },
  });

  const swapRate = swapResult as bigint | undefined;

  // Helper function to format the rate as a percentage
  const formatRateAsPercentage = () => {
    if (!swapRate) return null;
    try {
      // Rates are in WAD format (18 decimals) where 1e18 = 100%
      const rateAsDecimal = parseFloat(formatUnits(swapRate, 18));
      return new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(rateAsDecimal);
    } catch {
      return null;
    }
  };

  return {
    swapRate,
    formattedRate: formatRateAsPercentage(),
    isLoading,
    error,
  };
};

// Hook to get base swap rate for debugging
export const useBaseSwapRate = (
  correspondingMarketId: string | undefined,
  // refetchIntervalMs: an opt-in heartbeat (the live rate chart). Off by default — the read
  // otherwise holds until something invalidates it.
  { watch = false, refetchIntervalMs }: LiveReadOptions & { refetchIntervalMs?: number } = {},
) => {
  // Get the implied base rate using the new function
  // Note: tradeSize parameter kept for backwards compatibility but not used - contract only takes correspondingMarketId
  const {
    data: baseRate,
    isLoading,
    error,
  } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "getBaseRate" as any,
    args: [correspondingMarketId as `0x${string}`] as any,
    watch,
    query: {
      enabled: !!correspondingMarketId,
      staleTime: refetchIntervalMs ? Math.min(30_000, refetchIntervalMs) : 30_000, // 30s — fresh enough, prevents excessive refetching
      refetchInterval: refetchIntervalMs ? heartbeatWithBackoff(refetchIntervalMs) : false,
      refetchOnWindowFocus: false,
      retry: 2, // retry on transient RPC failures
    },
  });
  // Helper function to format the rate as a percentage
  const formatRateAsPercentage = () => {
    if (!baseRate) return null;
    try {
      // Rates are in WAD format (18 decimals) where 1e18 = 100%
      const rateAsDecimal = parseFloat(formatUnits(baseRate as unknown as bigint, 18));
      return new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(rateAsDecimal);
    } catch {
      return null;
    }
  };

  return {
    baseRate: baseRate, // Renamed for consistency with your pattern
    formattedRate: formatRateAsPercentage(),
    isLoading,
    error,
  };
};

export const useAvailableLiquidity = (
  marketId: string,
  baseRate: bigint | undefined, // Already in WAD format from contract
  swapTerm: bigint | undefined, // Term in seconds
  leverageMultiplier: bigint | undefined, // Already in WAD format from contract
  { watch = false }: LiveReadOptions = {},
) => {
  const { targetNetwork } = useTargetNetwork();
  // Pin the read to the target network — the pool's liquidity lives there regardless of which chain
  // the wallet is on (or whether it's connected). A bare usePublicClient() follows the wallet chain,
  // which returns wrong/zero liquidity (and a false E508 gate) when the wallet is elsewhere.
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const chainId = targetNetwork.id;

  const hasInputs =
    !!marketId &&
    !!baseRate &&
    baseRate !== 0n &&
    !!swapTerm &&
    swapTerm !== 0n &&
    !!leverageMultiplier &&
    leverageMultiplier !== 0n &&
    !!publicClient;

  // One react-query entry per (chain, market, inputs): the table mounts this hook several times per
  // row with identical inputs, and they all share this one fetch instead of each issuing two eth_calls.
  // BigInts are stringified — they are not serializable in query keys.
  const { data, isLoading, error } = useQuery({
    queryKey: [
      "availableLiquidity",
      chainId,
      marketId,
      baseRate?.toString(),
      swapTerm?.toString(),
      leverageMultiplier?.toString(),
    ],
    enabled: hasInputs,
    staleTime: 30_000,
    retry: 1,
    // Refetch on the block cadence only for trade widgets (E508 capacity gate); display rows stay
    // static while mounted and refresh on remount, like the rest of the shared market reads.
    refetchInterval: watch ? scaffoldConfig.pollingInterval : false,
    // Hold the last value while inputs (e.g. a refreshed base rate) re-key the query — the previous
    // implementation kept its state across re-runs, and callers gate leverage reads on a non-null value.
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<bigint> => {
      // enabled guards these; the throws only narrow types for the compiler.
      if (!publicClient || !baseRate || !swapTerm || !leverageMultiplier) throw new Error("Missing inputs");

      const deployedContractsData = contracts?.[chainId];
      const swapCore = deployedContractsData?.SwapCore;
      const swapFormulas = deployedContractsData?.SwapFormulas;
      if (!swapCore?.address || !swapFormulas?.address) {
        throw new Error("Required contracts not found");
      }

      // Get the totalLPAvailableCollateral from the public mapping (auto-generated getter)
      const totalLpCollateralAmount = (await publicClient.readContract({
        address: swapCore.address,
        abi: swapCore.abi,
        functionName: "totalLPAvailableCollateral",
        args: [marketId as `0x${string}`],
      })) as bigint;

      if (totalLpCollateralAmount === 0n) return 0n;

      // Sequential by necessity: the pool total is an argument to the formula call, so the two reads
      // cannot be folded into one multicall. All inputs are already in contract units
      // (token decimals for the pool total, WAD for baseRate/leverageMultiplier, seconds for swapTerm).
      const result = await publicClient.readContract({
        address: swapFormulas.address,
        abi: swapFormulas.abi,
        functionName: "calculateAvailableLiquidity",
        args: [totalLpCollateralAmount, baseRate, swapTerm, leverageMultiplier],
      });
      return result as bigint;
    },
  });

  return {
    availableLiquidity: hasInputs ? (data ?? null) : null,
    isLoading,
    error: error ? error.message : null,
  };
};

// Shared utility for calculating Pay/Receive rates and yield
export const usePayReceiveRates = (market: MarketData, marketId: string) => {
  const correspondingMarketId = market.correspondingMarketId;
  const isFixedMarket = market.rateType === 0;

  // Convention-agnostic current rate via Views (15min window for cumulative oracles).
  const { referenceRateWad, isLoading: rateLoading } = useCurrentReferenceRate(marketId);

  // Get implied base rate (fixed rate) like MarketMetadataWidget: always use correspondingMarketId
  const shouldCalculateFixedRate = !!correspondingMarketId;
  const { formattedRate: impliedBaseRate, isLoading: impliedRateLoading } = useBaseSwapRate(
    shouldCalculateFixedRate ? correspondingMarketId : undefined,
  );

  // For FIXED markets: Pay = fixed rate, Receive = variable rate
  // For VARIABLE markets: Pay = variable rate, Receive = fixed rate
  let payRate, receiveRate, payLoading, receiveLoading;

  const variableRateFormatted = referenceRateWad
    ? new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Number(referenceRateWad) / 10 ** 18)
    : null;

  if (isFixedMarket) {
    // FIXED market: Pay = fixed (implied), Receive = variable (oracle)
    payRate = impliedBaseRate;
    receiveRate = variableRateFormatted;
    payLoading = impliedRateLoading;
    receiveLoading = rateLoading;
  } else {
    // VARIABLE market: Pay = variable (oracle), Receive = fixed (implied)
    payRate = variableRateFormatted;
    receiveRate = impliedBaseRate;
    payLoading = rateLoading;
    receiveLoading = impliedRateLoading;
  }

  // Calculate spread (Receive - Pay)
  let spreadRate: string | null = null;
  let spreadValue: number | null = null;
  const spreadLoading: boolean = payLoading || receiveLoading;

  if (!spreadLoading && payRate && receiveRate) {
    try {
      // Extract numeric values from formatted strings (remove % and convert)
      const payValue = parseFloat(payRate.replace("%", ""));
      const receiveValue = parseFloat(receiveRate.replace("%", ""));

      if (!isNaN(payValue) && !isNaN(receiveValue)) {
        spreadValue = receiveValue - payValue;
        spreadRate = new Intl.NumberFormat("en-US", {
          style: "percent",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(spreadValue / 100);
      }
    } catch (error) {
      console.error("Error calculating spread:", error);
    }
  }

  return {
    payRate,
    receiveRate,
    spreadRate,
    spreadValue,
    payLoading,
    receiveLoading,
    spreadLoading,
    shouldCalculateFixedRate,
  };
};

// Hook to calculate profit scenarios at different rate movements
export const useProfitScenarios = (
  market: MarketData,
  marketId: string,
  targetNetworkId: number,
  collateralAmount: number,
  notionalAmount: bigint | undefined,
) => {
  // Convention-agnostic current rate via Views (15min window for cumulative oracles).
  const { referenceRateWad } = useCurrentReferenceRate(marketId);

  // Get available liquidity
  const { availableLiquidity } = useAvailableLiquidity(
    marketId,
    referenceRateWad,
    market.swapTerm,
    market.leverageMultiplier,
  );

  // Use the provided notional amount or fall back to dynamic calculation
  const dynamicTradeSize =
    notionalAmount !== undefined ? notionalAmount : availableLiquidity ? (availableLiquidity * 2n) / 100n : 0n;

  const shouldCalculateLeverage = dynamicTradeSize && dynamicTradeSize > 0n;

  // Get leverage
  const { leverage, isLoading: leverageLoading } = useLeverageCalculation(
    marketId,
    shouldCalculateLeverage ? dynamicTradeSize : undefined,
    targetNetworkId,
    market.correspondingMarketId,
  );

  // Calculate profits at -0.5%, -0.25%, 0.25%, 0.5% rate differences
  const profitNeg0_5Pct = calculateProfitAtRateDifference(collateralAmount, leverage, -0.5, market.swapTerm);
  const profitNeg0_25Pct = calculateProfitAtRateDifference(collateralAmount, leverage, -0.25, market.swapTerm);
  const profitPos0_25Pct = calculateProfitAtRateDifference(collateralAmount, leverage, 0.25, market.swapTerm);
  const profitPos0_5Pct = calculateProfitAtRateDifference(collateralAmount, leverage, 0.5, market.swapTerm);

  return {
    profitNeg0_5Pct,
    profitNeg0_25Pct,
    profitPos0_25Pct,
    profitPos0_5Pct,
    isLoading: leverageLoading,
  };
};

/**
 * Hook to get rate change over the swap term period for a market using historical API data
 */
export const useSwapTermRateChange = (
  marketId: string,
  targetNetworkId: number,
  swapTermSeconds: bigint | number | null,
) => {
  const [rateChange, setRateChange] = useState<{ changePercent: number; changeFormatted: string } | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const fetchRateChange = async () => {
      try {
        setIsLoading(true);

        if (!swapTermSeconds) {
          setIsLoading(false);
          return;
        }

        // Determine network (same logic as RateChartWidget)
        let apiNetwork = "base";
        if (targetNetworkId === 8453 || targetNetworkId === 84532) apiNetwork = "base";
        else if (targetNetworkId === 1) apiNetwork = "mainnet";
        else if (targetNetworkId === 42161) apiNetwork = "arbitrum";
        else if (targetNetworkId === 10) apiNetwork = "optimism";

        // Get data from swap term ago (convert to milliseconds)
        const swapTermMs =
          typeof swapTermSeconds === "bigint" ? Number(swapTermSeconds) * 1000 : swapTermSeconds * 1000;
        const beginstamp = historyBeginstamp(swapTermMs, "1h");

        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", marketId);
        url.searchParams.append("beginstamp", beginstamp);
        url.searchParams.append("network", apiNetwork);
        url.searchParams.append("timeframe", "1h");

        const response = await fetch(url.toString(), {
          method: "GET",
          headers: { "Content-Type": "application/json" },
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const apiData = await response.json();

        if (apiData.data && apiData.data.length >= 2) {
          // Get first and last data points
          const oldestRate = apiData.data[0].reference_rate * 100; // Convert to percentage
          const newestRate = apiData.data[apiData.data.length - 1].reference_rate * 100;

          // Calculate absolute change in percentage points (not relative percentage)
          const changePoints = newestRate - oldestRate;
          const changeFormatted = `${changePoints >= 0 ? "+" : ""}${changePoints.toFixed(2)}%`;
          setRateChange({ changePercent: changePoints, changeFormatted });
        }
      } catch (error) {
        console.error("Error fetching 24h rate change:", error);
        setRateChange(null);
      } finally {
        setIsLoading(false);
      }
    };

    if (marketId && swapTermSeconds) {
      fetchRateChange();
    }
  }, [marketId, targetNetworkId, swapTermSeconds]);

  return {
    changePercent: rateChange?.changePercent ?? null,
    changeFormatted: rateChange?.changeFormatted ?? null,
    isLoading,
  };
};

/**
 * Hook to calculate realized volatility of reference rate over a 7-day lookback period
 * Returns 7-day realized volatility as a percentage (uses available data if less than 7 days exists)
 */
export const useSwapTermRealizedVolatility = (
  marketId: string,
  targetNetworkId: number,
  swapTermSeconds: bigint | number | null,
) => {
  const [volatility, setVolatility] = useState<{ volatilityPercent: number; volatilityFormatted: string } | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const fetchAndCalculateVolatility = async () => {
      try {
        setIsLoading(true);

        if (!swapTermSeconds) {
          setIsLoading(false);
          return;
        }

        // Determine network
        let apiNetwork = "base";
        if (targetNetworkId === 8453 || targetNetworkId === 84532) apiNetwork = "base";
        else if (targetNetworkId === 1) apiNetwork = "mainnet";
        else if (targetNetworkId === 42161) apiNetwork = "arbitrum";
        else if (targetNetworkId === 10) apiNetwork = "optimism";

        // Use 5-minute data for more accurate volatility calculation
        const timeframe = "5m";

        // Always use a 7-day lookback for consistent comparison across markets
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
        const beginstamp = historyBeginstamp(sevenDaysMs, timeframe);

        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", marketId);
        url.searchParams.append("beginstamp", beginstamp);
        url.searchParams.append("network", apiNetwork);
        url.searchParams.append("timeframe", timeframe);

        const response = await fetch(url.toString(), {
          method: "GET",
          headers: { "Content-Type": "application/json" },
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const apiData = await response.json();

        if (apiData.data && apiData.data.length >= 2) {
          // Extract reference rates
          const rates = apiData.data.map((d: any) => d.reference_rate);

          // Calculate returns (log returns for better statistical properties)
          const returns: number[] = [];
          for (let i = 1; i < rates.length; i++) {
            if (rates[i] > 0 && rates[i - 1] > 0) {
              returns.push(Math.log(rates[i] / rates[i - 1]));
            }
          }

          if (returns.length >= 2) {
            // Calculate standard deviation of returns
            const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
            const squaredDiffs = returns.map(r => Math.pow(r - mean, 2));
            const variance = squaredDiffs.reduce((sum, sd) => sum + sd, 0) / returns.length;
            const stdDev = Math.sqrt(variance);

            // Scale the per-period volatility to 7-day volatility
            // For 5-minute data over 7 days, we have ~2016 periods
            // Volatility scales with sqrt(time), so we scale by sqrt(number of periods)
            const periodsIn7Days = 7 * 24 * 12; // 7 days * 24 hours * 12 five-minute periods per hour = 2016
            const scalingFactor = Math.sqrt(periodsIn7Days);
            const sevenDayVolatility = stdDev * scalingFactor * 100; // Convert to percentage

            const volatilityFormatted = `${sevenDayVolatility.toFixed(2)}%`;
            setVolatility({ volatilityPercent: sevenDayVolatility, volatilityFormatted });
          }
        }
      } catch (error) {
        console.error("Error calculating realized volatility:", error);
        setVolatility(null);
      } finally {
        setIsLoading(false);
      }
    };

    if (marketId && swapTermSeconds) {
      fetchAndCalculateVolatility();
    }
  }, [marketId, targetNetworkId, swapTermSeconds]);

  return {
    volatilityPercent: volatility?.volatilityPercent ?? null,
    volatilityFormatted: volatility?.volatilityFormatted ?? null,
    isLoading,
  };
};

/**
 * Hook to fetch 1-day average rate for a market from the API
 * Returns the average reference rate over the past 24 hours
 */
export const useOneDayAverageRate = (marketId: string, targetNetworkId: number) => {
  const [averageRate, setAverageRate] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const fetchAverageRate = async () => {
      try {
        setIsLoading(true);

        // Determine network
        let apiNetwork = "base";
        if (targetNetworkId === 8453 || targetNetworkId === 84532) apiNetwork = "base";
        else if (targetNetworkId === 1) apiNetwork = "mainnet";
        else if (targetNetworkId === 42161) apiNetwork = "arbitrum";
        else if (targetNetworkId === 10) apiNetwork = "optimism";

        // Get data from 1 day ago
        const oneDayMs = 24 * 60 * 60 * 1000;
        const beginstamp = historyBeginstamp(oneDayMs, "5m");

        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", marketId);
        url.searchParams.append("beginstamp", beginstamp);
        url.searchParams.append("network", apiNetwork);
        url.searchParams.append("timeframe", "5m");

        const response = await fetch(url.toString(), {
          method: "GET",
          headers: { "Content-Type": "application/json" },
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const apiData = await response.json();

        if (apiData.data && apiData.data.length >= 1) {
          // Calculate average of reference rates
          const rates = apiData.data.map((d: any) => d.reference_rate);
          const sum = rates.reduce((acc: number, rate: number) => acc + rate, 0);
          const avg = sum / rates.length;
          setAverageRate(avg);
        }
      } catch (error) {
        console.error("Error fetching 1-day average rate:", error);
        setAverageRate(null);
      } finally {
        setIsLoading(false);
      }
    };

    if (marketId) {
      fetchAverageRate();
    }
  }, [marketId, targetNetworkId]);

  return {
    averageRate,
    averageRateFormatted: averageRate
      ? new Intl.NumberFormat("en-US", {
          style: "percent",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(averageRate)
      : null,
    isLoading,
  };
};

/**
 * Hook to fetch historical rate data for a configurable number of days
 * @param marketId - The market ID to fetch rates for
 * @param targetNetworkId - The network ID
 * @param days - Number of days of historical data (e.g., 1, 7, 30)
 * @param timeframe - Data resolution: "5m" for 5-minute intervals, "1h" for hourly (optional, auto-selected based on days)
 * @returns rates array and loading state
 */
export const useHistoricalRates = (
  marketId: string,
  targetNetworkId: number,
  days: number,
  timeframe?: "5m" | "1h",
) => {
  const [rates, setRates] = useState<number[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const fetchHistoricalRates = async () => {
      try {
        setIsLoading(true);

        // Determine network
        let apiNetwork = "base";
        if (targetNetworkId === 8453 || targetNetworkId === 84532) apiNetwork = "base";
        else if (targetNetworkId === 1) apiNetwork = "mainnet";
        else if (targetNetworkId === 42161) apiNetwork = "arbitrum";
        else if (targetNetworkId === 10) apiNetwork = "optimism";

        // Auto-select timeframe if not provided: use 5m for <= 7 days, 1h for longer periods
        const selectedTimeframe = timeframe ?? (days <= 7 ? "5m" : "1h");

        // Calculate start time based on days parameter
        const daysMs = days * 24 * 60 * 60 * 1000;
        const beginstamp = historyBeginstamp(daysMs, selectedTimeframe);

        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", marketId);
        url.searchParams.append("beginstamp", beginstamp);
        url.searchParams.append("network", apiNetwork);
        url.searchParams.append("timeframe", selectedTimeframe);

        const response = await fetch(url.toString(), {
          method: "GET",
          headers: { "Content-Type": "application/json" },
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const apiData = await response.json();

        if (apiData.data && apiData.data.length >= 1) {
          const fetchedRates = apiData.data.map((d: any) => d.reference_rate);
          setRates(fetchedRates);
        } else {
          setRates([]);
        }
      } catch (error) {
        console.error(`Error fetching ${days}-day historical rates:`, error);
        setRates([]);
      } finally {
        setIsLoading(false);
      }
    };

    if (marketId) {
      fetchHistoricalRates();
    }
  }, [marketId, targetNetworkId, days, timeframe]);

  return {
    rates,
    isLoading,
  };
};
