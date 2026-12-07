/**
 * Data layer for the "Fix your variable-rate loan" flow.
 *
 * This is a BUY_FIXED-only wrapper over the same SwapCore.buySwap path the OrderWidget
 * uses: a borrower paying a variable rate buys a BUY_FIXED swap on the same index, so the
 * swap pays them the variable leg (offsetting their loan interest) and they pay fixed —
 * net effective borrow cost ≈ the fixed rate.
 *
 * The quote/submit math here follows OrderWidget's inline BUY_FIXED logic
 * (components/OrderWidget.tsx), with one deliberate divergence: base rates are read
 * per-side to match SwapCore.buySwap exactly (own quote for pricing/capacity, the pair's
 * larger-magnitude quote for buyer collateral — see useFixRateQuote), where OrderWidget
 * still quotes everything off the twin's rate and compensates by defaulting its slippage
 * protection off. OrderWidget is left untouched; a later refactor can converge it onto
 * these hooks.
 */
import { useMemo } from "react";
import { erc20Abi, parseUnits } from "viem";
import { useReadContract, useReadContracts } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldReadContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { marketLabel } from "~~/utils/analytics";
import { RATE_SOURCE_VENUES } from "~~/utils/marketProtocol";
import { useMarketWhitelist } from "~~/utils/marketWhitelist";
import { SECONDS_IN_YEAR, calculateLpCollateral, calculateMinNotional } from "~~/utils/orderCalculations";
import {
  MarketData,
  useAllMarketsView,
  useAllowanceGate,
  useAvailableLiquidity,
  useBaseSwapRate,
  useBuySwap,
  useCurrentReferenceRate,
  usePreviewUtilizationFee,
  useRequiredBuyerCollateral,
  useRiskPremium,
  useSwapRate,
} from "~~/utils/swapMarkets";
import { rateKindFromDescription } from "~~/utils/walletPositions/match";

const WAD = 10n ** 18n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// Default slippage params lifted from OrderWidget (10 bps rate, 50 bps total-cost cap).
// 1 bps = 0.01% = 1e14 in WAD.
export const DEFAULT_RATE_SLIPPAGE_BPS = 10;
export const DEFAULT_TOTAL_IN_SLIPPAGE_BPS = 50;

const bpsToWad = (bps: number): bigint => BigInt(Math.round(bps * 1e14));

// All oracles inherit description() from AbstractReferenceRate.
const ORACLE_DESCRIPTION_ABI = [
  {
    inputs: [],
    name: "description",
    outputs: [{ internalType: "string", name: "", type: "string" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

/**
 * Batched description() reads for many oracles at once (single useReadContracts /
 * multicall). useOracleDescription in swapMarkets is single-address and can't be called
 * in a loop, so we need this for grouping markets by their rate source.
 *
 * @returns Map<lowercased oracle address, description string>
 */
export const useOracleDescriptions = (oracleAddresses: (string | undefined)[], chainId: number) => {
  const unique = useMemo(() => {
    const set = new Set<string>();
    for (const a of oracleAddresses) {
      if (a && a !== ZERO_ADDRESS) set.add(a.toLowerCase());
    }
    return Array.from(set);
  }, [oracleAddresses]);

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
      refetchOnMount: false,
    },
  });

  const descriptions = useMemo(() => {
    const map = new Map<string, string>();
    if (!data) return map;
    unique.forEach((addr, i) => {
      const entry = data[i];
      if (entry?.status === "success" && typeof entry.result === "string") {
        map.set(addr, entry.result);
      }
    });
    return map;
  }, [data, unique]);

  return { descriptions, isLoading };
};

const ERC20_SYMBOL_ABI = [
  {
    inputs: [],
    name: "symbol",
    outputs: [{ internalType: "string", name: "", type: "string" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

/**
 * Batched ERC20 symbol() reads on a specific chain. Unlike useSwapTokenSymbols (which reads
 * via the wallet's current publicClient), this reads via useReadContracts with an explicit
 * chainId, so it resolves correctly against the app's targetNetwork even when the wallet is
 * on a different chain or not connected.
 *
 * @returns Record<lowercased token address, symbol string>
 */
export const useAssetSymbols = (addresses: (string | undefined)[], chainId: number) => {
  const unique = useMemo(() => {
    const set = new Set<string>();
    for (const a of addresses) {
      if (a && a !== ZERO_ADDRESS) set.add(a.toLowerCase());
    }
    return Array.from(set);
  }, [addresses]);

  const { data } = useReadContracts({
    contracts: unique.map(address => ({
      address: address as `0x${string}`,
      abi: ERC20_SYMBOL_ABI,
      functionName: "symbol" as const,
      chainId,
    })),
    query: {
      enabled: unique.length > 0,
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
    },
  });

  return useMemo(() => {
    const map: Record<string, string> = {};
    if (!data) return map;
    unique.forEach((addr, i) => {
      const entry = data[i];
      if (entry?.status === "success" && typeof entry.result === "string") {
        map[addr] = entry.result;
      }
    });
    return map;
  }, [data, unique]);
};

/** A borrow-rate market option grouped by rate source (oracle description + token). */
export interface FixRateMarketOption {
  market: MarketData;
  marketId: string;
  correspondingMarketId: string;
  swapTermSeconds: number;
}

export interface FixRateMarketGroup {
  /** Stable key: lowercased referenceRateOracle + swapToken. */
  key: string;
  swapToken: string;
  /** The reference-rate (variable index) oracle this group is keyed by — i.e. the index the borrower's loan tracks. */
  referenceRateOracle: string;
  /** Raw description() string from the reference-rate oracle, if available. */
  description?: string;
  /** 0 = BUY_FIXED (every group this hook returns today), 1 = BUY_FLOATING. Drives position matching. */
  rateType: number;
  /** One entry per available tenor, sorted shortest → longest. */
  options: FixRateMarketOption[];
}

/**
 * True when a reference-oracle description names a real lending venue (Aave, Compound, Morpho,
 * Spark) — i.e. the market tracks a borrow rate read on-chain from that venue, not a keeper-fed
 * or test oracle.
 */
export const isLendingVenueRate = (description: string | undefined): boolean =>
  !!description && RATE_SOURCE_VENUES.some(v => v.match.test(description));

/**
 * Turn a reference-oracle description + token symbol into a human label such as
 * "USDC borrow rate on Aave V3". Falls back to the raw description, then a generic label.
 */
export const formatRateSourceLabel = (description: string | undefined, tokenSymbol: string | undefined): string => {
  const sym = tokenSymbol || "";
  const venue = description ? RATE_SOURCE_VENUES.find(v => v.match.test(description)) : undefined;
  if (venue && sym) return `${sym} ${rateKindFromDescription(description)} rate on ${venue.venue}`;
  if (description) return description;
  if (sym) return `${sym} rate`;
  return "Rate source";
};

/**
 * Discover the BUY_FIXED markets a borrower can use to fix a loan, grouped by rate source.
 * Each group exposes its available tenors so the UI can render a rate-source dropdown +
 * tenor chips.
 */
export const useFixRateMarketGroups = () => {
  const { targetNetwork } = useTargetNetwork();
  const { marketsData, marketIds, isLoading: marketsLoading } = useAllMarketsView(0, 100, true);
  // The fix-rate picker is a discovery surface: only allowlisted markets may be offered
  // when the allowlist is enforced (prod builds / dev "Prod Only" toggle).
  const { isWhitelisted } = useMarketWhitelist();

  // BUY_FIXED only (rateType === 0) — that's the leg a borrower buys to pay fixed.
  const fixedMarkets = useMemo(() => {
    const out: { market: MarketData; marketId: string }[] = [];
    if (!marketsData || !marketIds) return out;
    marketsData.forEach((m, i) => {
      const marketId = marketIds[i];
      if (!marketId || !isWhitelisted(marketId)) return;
      if (m && m.rateType === 0 && m.exists && !m.terminated && Number(m.swapTerm) > 0) {
        out.push({ market: m, marketId });
      }
    });
    return out;
  }, [marketsData, marketIds, isWhitelisted]);

  // Keyed by the reference-rate (variable index) oracle — that's the index the borrower's
  // loan tracks, so it's what "your borrow rate" should select on.
  const { descriptions, isLoading: descLoading } = useOracleDescriptions(
    fixedMarkets.map(f => f.market.referenceRateOracle),
    targetNetwork.id,
  );

  const groups = useMemo(() => {
    const byKey = new Map<string, FixRateMarketGroup>();
    for (const { market, marketId } of fixedMarkets) {
      const oracle = market.referenceRateOracle.toLowerCase();
      const token = market.swapToken.toLowerCase();
      const key = `${oracle}-${token}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          swapToken: market.swapToken,
          referenceRateOracle: market.referenceRateOracle,
          description: descriptions.get(oracle),
          rateType: market.rateType,
          options: [],
        });
      }
      byKey.get(key)!.options.push({
        market,
        marketId,
        correspondingMarketId: market.correspondingMarketId,
        swapTermSeconds: Number(market.swapTerm),
      });
    }
    // Sort tenors within each group, and groups by description for stable display.
    const arr = Array.from(byKey.values());
    arr.forEach(g => g.options.sort((a, b) => a.swapTermSeconds - b.swapTermSeconds));
    arr.sort((a, b) => (a.description || a.key).localeCompare(b.description || b.key));
    return arr;
  }, [fixedMarkets, descriptions]);

  return { groups, isLoading: marketsLoading || descLoading };
};

export interface FixRateQuote {
  /** All-in fixed rate the borrower will pay (baseRate + utilFee + riskPremium), WAD. */
  allInRateWad: bigint | undefined;
  baseRateWad: bigint | undefined;
  /** Utilization fee (WAD). undefined while the liquidity/pool reads are still resolving. */
  utilFeeWad: bigint | undefined;
  /** Risk premium (WAD). undefined while a configured oracle's read is still resolving. */
  riskPremiumWad: bigint | undefined;
  /** Live swap rate from Views.calculateSwapRate — used as the slippage anchor. */
  liveSwapRateWad: bigint | undefined;
  /** Buyer collateral required (token base units). */
  requiredCollateral: bigint | null;
  /** The notional (whole-unit string) `requiredCollateral` was computed for — assert it before solving on it. */
  quotedNotionalWhole: string | null;
  /** Prefunded liquidation bounty (token base units). */
  liquidationBounty: bigint;
  /** Upfront protocol fee (token base units). undefined until the fee-rate read resolves. */
  protocolFee: bigint | undefined;
  /** Total tokens pulled from the buyer = collateral + bounty + protocol fee. */
  totalBuyerRequired: bigint | null;
  availableLiquidity: bigint | null;
  /** True when the requested notional exceeds availableLiquidity — buySwap would revert E508. */
  exceedsLiquidity: boolean;
  /** True when either side's collateral would land below market.minCollateral — buySwap would revert E503. */
  belowMinimum: boolean;
  /** Approximate smallest notional (token base units) that clears the minimum, for error copy. */
  minNotionalRequired: bigint | null;
  isLoading: boolean;
}

/**
 * BUY_FIXED quote for a given market + notional, matching SwapCore.buySwap's math so the
 * displayed rate and collateral match the actual buySwap deduction (see the base-rate
 * comment below for where this deliberately diverges from OrderWidget).
 *
 * @param notionalWhole  Loan balance in whole token units (e.g. "10000"), already debounced.
 */
export const useFixRateQuote = (
  market: MarketData | undefined,
  marketId: string | undefined,
  correspondingMarketId: string | undefined,
  notionalWhole: string,
  decimals: number | undefined,
): FixRateQuote => {
  const { targetNetwork } = useTargetNetwork();

  // Paired markets do NOT share one base-rate quote: on a Cumulative pair the BUY_FIXED side's
  // baseSwapRateOracle serves the compounded-equivalent (bumped) quote and the BUY_FLOATING side's
  // the raw quote (enforced at creation, E613/E614; bumped >= raw at every block). SwapCore.buySwap
  // prices the swap, gates capacity (E508), and sizes LP backing off THIS market's own quote, but
  // sizes buyer collateral off the larger-magnitude of the two (see the collateralBaseRate block in
  // buySwap). Read both and mirror that split — quoting everything off the twin's raw quote
  // understates the rate, the collateral, and the maxTotalIn cap, which turns into a deterministic
  // E513 revert once the tolerance is tighter than the bumped-vs-raw spread.
  // watch: these anchor the tx's slippage bounds and collateral — a static quote on a long-open page
  // would turn into spurious E513 reverts at submit.
  const { baseRate: ownBaseRateRaw } = useBaseSwapRate(marketId, { watch: true });
  const ownBaseRateWad = (Array.isArray(ownBaseRateRaw) ? ownBaseRateRaw[0] : ownBaseRateRaw) as bigint | undefined;
  const { baseRate: twinBaseRateRaw } = useBaseSwapRate(correspondingMarketId, { watch: true });
  const twinBaseRateWad = (Array.isArray(twinBaseRateRaw) ? twinBaseRateRaw[0] : twinBaseRateRaw) as bigint | undefined;

  // Larger-magnitude quote of the pair, matching buySwap's collateralBaseRate. Fail closed: while a
  // paired market's twin quote is still resolving, collateral stays unknown rather than understated.
  const collateralBaseRateWad = useMemo<bigint | undefined>(() => {
    if (ownBaseRateWad === undefined) return undefined;
    if (!correspondingMarketId) return ownBaseRateWad;
    if (twinBaseRateWad === undefined) return undefined;
    const absOwn = ownBaseRateWad < 0n ? -ownBaseRateWad : ownBaseRateWad;
    const absTwin = twinBaseRateWad < 0n ? -twinBaseRateWad : twinBaseRateWad;
    return absTwin > absOwn ? twinBaseRateWad : ownBaseRateWad;
  }, [ownBaseRateWad, twinBaseRateWad, correspondingMarketId]);

  // Capacity gate parity: buySwap computes availableLiquidity from this market's own base rate.
  const { availableLiquidity } = useAvailableLiquidity(
    marketId ?? "",
    ownBaseRateWad,
    market?.swapTerm,
    market?.leverageMultiplier,
    { watch: true }, // E508 gate for a pending trade — keep the capacity number live.
  );

  // NaN is the "not loaded yet" sentinel (decimalsRaw ?? NaN), so isFinite alone gates readiness;
  // a genuinely-loaded 0-decimal token is valid and must be allowed through.
  const decimalsReady = Number.isFinite(decimals) && (decimals as number) >= 0;
  const notionalForCalc = useMemo(() => {
    if (!decimalsReady || !notionalWhole || Number(notionalWhole) <= 0) return 0n;
    try {
      return parseUnits(notionalWhole, decimals as number);
    } catch {
      return 0n;
    }
  }, [notionalWhole, decimals, decimalsReady]);

  // Authoritative seasoned util fee straight from the contract (matches buySwap — prices liquidity
  // against the 1h EMA and blends over-capacity trades, neither reproducible off-chain). undefined
  // while the read loads; downstream already treats undefined as "not ready" and blocks quoting.
  const { utilizationFee: utilFeeWad } = usePreviewUtilizationFee(
    marketId,
    notionalForCalc > 0n ? notionalForCalc : undefined,
  );

  // Treat the premium as undefined while a configured oracle is still loading — defaulting to 0n would
  // understate the all-in rate, collateral, and maxTotalIn cap. useRiskPremium reports isLoading=false
  // when there's no oracle (premium genuinely 0n), so a no-premium market stays ready.
  const { riskPremiumWad: riskPremiumRaw, isLoading: riskPremiumLoading } = useRiskPremium(
    market?.riskPremiumOracle,
    targetNetwork.id,
  );
  const riskPremiumWad = riskPremiumLoading ? undefined : riskPremiumRaw;

  const { requiredCollateral, solvedForNotional } = useRequiredBuyerCollateral(
    marketId ?? "",
    notionalWhole,
    collateralBaseRateWad,
    utilFeeWad,
    riskPremiumWad,
    market?.swapTerm,
    market?.leverageMultiplier,
    decimals,
  );

  // Live all-in swapRate quote — used as the BUY_FIXED slippage anchor.
  const { swapRate: liveSwapRateWad } = useSwapRate(marketId, notionalForCalc > 0n ? notionalForCalc : undefined, {
    watch: true,
  });

  // Protocol fee rate (annualized, set by Admin).
  const { data: protocolFeeRateRaw } = useScaffoldReadContract({
    contractName: "Admin",
    functionName: "PROTOCOL_FEE_RATE" as any,
    query: { staleTime: 30_000 },
  } as any);
  // Leave undefined until the read resolves — defaulting to 0n would drop the protocol fee from the
  // collateral total and the maxTotalIn/approval cap, risking an under-approved tx that reverts.
  const protocolFeeRateWad = protocolFeeRateRaw as unknown as bigint | undefined;

  const requiredCollateralBN = (requiredCollateral as bigint | null | undefined) ?? null;

  const liquidationBounty = useMemo(() => {
    if (requiredCollateralBN === null || !market?.liquidationIncentive) return 0n;
    return (requiredCollateralBN * market.liquidationIncentive) / WAD;
  }, [requiredCollateralBN, market?.liquidationIncentive]);

  const protocolFee = useMemo<bigint | undefined>(() => {
    if (notionalForCalc <= 0n) return 0n;
    if (protocolFeeRateWad === undefined || !market?.swapTerm) return undefined;
    if (protocolFeeRateWad === 0n) return 0n;
    return (notionalForCalc * protocolFeeRateWad * market.swapTerm) / (SECONDS_IN_YEAR * WAD);
  }, [notionalForCalc, protocolFeeRateWad, market?.swapTerm]);

  const totalBuyerRequired =
    requiredCollateralBN !== null && protocolFee !== undefined
      ? requiredCollateralBN + liquidationBounty + protocolFee
      : null;

  // The rate the buyer actually pays: buySwap's swapRate = own baseRate + utilFee + riskPremium.
  const allInRateWad =
    ownBaseRateWad !== undefined && utilFeeWad !== undefined && riskPremiumWad !== undefined
      ? ownBaseRateWad + utilFeeWad + riskPremiumWad
      : undefined;

  // buySwap reverts E508 if availableLiquidity < notional. availableLiquidity is 0n (not null) for a
  // drained pool, so this also catches the zero-liquidity case the util-fee path masks (it returns
  // 0n when availableLiquidity is 0n). Null = still resolving; don't flag a false positive.
  const exceedsLiquidity = notionalForCalc > 0n && availableLiquidity !== null && notionalForCalc > availableLiquidity;

  // Dust gate parity: buySwap reverts E503 when either side's collateral lands below
  // market.minCollateral. The LP side is the binding one (see calculateMinNotional).
  const lpCollateralRequired = useMemo<bigint | null>(() => {
    if (notionalForCalc <= 0n || ownBaseRateWad === undefined || !market?.swapTerm || !market?.leverageMultiplier) {
      return null;
    }
    return calculateLpCollateral(notionalForCalc, ownBaseRateWad, market.swapTerm, market.leverageMultiplier);
  }, [notionalForCalc, ownBaseRateWad, market?.swapTerm, market?.leverageMultiplier]);

  const minCollateral = market?.minCollateral ?? 0n;
  const belowMinimum =
    notionalForCalc > 0n &&
    minCollateral > 0n &&
    ((requiredCollateralBN !== null && requiredCollateralBN < minCollateral) ||
      (lpCollateralRequired !== null && lpCollateralRequired < minCollateral));

  // Smallest notional that clears the binding (LP-side) minimum — an estimate for the error copy,
  // not a guarantee (the live rate moves).
  const minNotionalRequired = useMemo<bigint | null>(() => {
    if (!belowMinimum || ownBaseRateWad === undefined || !market?.swapTerm || !market?.leverageMultiplier) return null;
    return calculateMinNotional(minCollateral, ownBaseRateWad, market.swapTerm, market.leverageMultiplier);
  }, [belowMinimum, ownBaseRateWad, market?.swapTerm, market?.leverageMultiplier, minCollateral]);

  return {
    allInRateWad,
    baseRateWad: ownBaseRateWad,
    utilFeeWad,
    riskPremiumWad,
    liveSwapRateWad,
    requiredCollateral: requiredCollateralBN,
    quotedNotionalWhole: solvedForNotional ?? null,
    liquidationBounty,
    protocolFee,
    totalBuyerRequired,
    availableLiquidity: availableLiquidity ?? null,
    exceedsLiquidity,
    belowMinimum,
    minNotionalRequired,
    isLoading: notionalForCalc > 0n && (allInRateWad === undefined || totalBuyerRequired === null),
  };
};

/**
 * The current variable rate of the loan index (for the "lock X% vs ~Y% floating today"
 * comparison). Reads the BUY_FIXED market's reference oracle.
 */
export const useCurrentVariableRate = (marketId: string | undefined) => {
  const { referenceRateWad, isLoading } = useCurrentReferenceRate(marketId);
  return { variableRateWad: referenceRateWad, isLoading };
};

export interface BuyFixedSubmit {
  requiresApproval: boolean;
  approve: () => Promise<void>;
  isApproving: boolean;
  /** Submit the buySwap. Returns the tx hash, or undefined if it couldn't be sent. */
  submit: () => Promise<`0x${string}` | undefined>;
  isSubmitting: boolean;
  /** False while a needed quote input is still resolving — gate the submit button on this. */
  isReady: boolean;
  /** True when the wallet's swap-token balance can't cover the collateral pull. */
  insufficientBalance: boolean;
}

/**
 * Approval + buySwap for a BUY_FIXED position. Mirrors OrderWidget's arg-building
 * (rateBound = liveSwapRate + slippage; maxMarkup = 0 for BUY_FIXED; maxTotalIn caps the
 * total pulled) and the 6-arg buySwap call.
 */
export const useBuyFixedSubmit = (params: {
  market: MarketData | undefined;
  marketId: string | undefined;
  /** The swap token's symbol; only labels the lock's analytics events. */
  tokenSymbol?: string;
  notionalWhole: string;
  decimals: number | undefined;
  quote: FixRateQuote;
  onBehalfOf: string | undefined;
  rateSlippageBps?: number;
  totalInSlippageBps?: number;
}): BuyFixedSubmit => {
  const {
    market,
    marketId,
    tokenSymbol,
    notionalWhole,
    decimals,
    quote,
    onBehalfOf,
    rateSlippageBps = DEFAULT_RATE_SLIPPAGE_BPS,
    totalInSlippageBps = DEFAULT_TOTAL_IN_SLIPPAGE_BPS,
  } = params;

  const { targetNetwork } = useTargetNetwork();
  const { writeContractAsync: buySwapAsync, isMining: isSubmitting } = useBuySwap();

  const chainId = String(targetNetwork.id);
  const swapCoreAddress = (deployedContracts as any)[chainId]?.SwapCore?.address as `0x${string}` | undefined;

  const rateSlippageWad = bpsToWad(rateSlippageBps);
  const totalInSlippageWad = bpsToWad(totalInSlippageBps);

  // BUY_FIXED: rateBound caps swapRate above the live quote.
  const rateBoundArg = quote.liveSwapRateWad !== undefined ? quote.liveSwapRateWad + rateSlippageWad : undefined;
  // BUY_FIXED never uses maxMarkup (the rateBound on swapRate bounds fees end-to-end).
  const maxMarkupArg = 0n;
  // maxTotalIn caps tokens pulled (collateral + protocol fee + bounty), padded by tolerance.
  const maxTotalInArg =
    quote.totalBuyerRequired !== null ? (quote.totalBuyerRequired * (WAD + totalInSlippageWad)) / WAD : undefined;

  // Approve up to the padded cap so a tx within tolerance never fails on allowance.
  const approvalAmount = maxTotalInArg ?? quote.totalBuyerRequired ?? undefined;
  const { requiresApproval, approveMax, isApproving } = useAllowanceGate(
    market?.swapToken,
    onBehalfOf,
    swapCoreAddress,
    targetNetwork.id,
    approvalAmount,
    { product: "fixed_rates", market: marketLabel(tokenSymbol, market?.swapTerm, market?.rateType) },
  );

  // Wallet balance gate — a rate-lock buyer is a borrower and may hold none of the swap token, so
  // without this the submit dies in transferFrom with no useful reason. Plain wagmi read with the
  // generic ERC20 ABI (same idiom as useTokenAllowance — must not depend on a per-chain
  // externalContracts entry). Gate on the padded cap: E513 guarantees the pull never exceeds it.
  const { data: walletBalance } = useReadContract({
    abi: erc20Abi,
    functionName: "balanceOf",
    address: market?.swapToken ? (market.swapToken as `0x${string}`) : undefined,
    args: [onBehalfOf as `0x${string}`],
    chainId: targetNetwork.id,
    query: {
      enabled: !!market?.swapToken && !!onBehalfOf,
      refetchInterval: 15_000,
    },
  });
  const insufficientBalance =
    walletBalance !== undefined && maxTotalInArg !== undefined && (walletBalance as bigint) < maxTotalInArg;

  const isReady =
    !!market &&
    !!marketId &&
    !!onBehalfOf &&
    Number.isFinite(decimals) &&
    (decimals as number) >= 0 &&
    !!notionalWhole &&
    Number(notionalWhole) > 0 &&
    rateBoundArg !== undefined &&
    maxTotalInArg !== undefined &&
    // Don't let the buyer submit a notional the pool can't back — buySwap reverts E508.
    !quote.exceedsLiquidity &&
    // ... or one so small either side's collateral is dust — buySwap reverts E503.
    !quote.belowMinimum &&
    // ... or a collateral pull the wallet can't fund — transferFrom would revert. Fail closed
    // while the balance read is still resolving.
    walletBalance !== undefined &&
    !insufficientBalance;

  const approve = async () => {
    if (!market?.swapToken || !swapCoreAddress) return;
    await approveMax();
  };

  const submit = async () => {
    if (!isReady || !marketId || !onBehalfOf || rateBoundArg === undefined || maxTotalInArg === undefined) {
      return undefined;
    }
    const notional = parseUnits(notionalWhole, decimals as number);
    return (await buySwapAsync(
      {
        functionName: "buySwap",
        args: [
          marketId as `0x${string}`,
          notional,
          onBehalfOf as `0x${string}`,
          rateBoundArg,
          maxMarkupArg,
          maxTotalInArg,
        ] as any,
      },
      {
        analytics: {
          product: "fixed_rates",
          action: "lock_rate",
          market: marketLabel(tokenSymbol, market?.swapTerm, market?.rateType),
        },
      },
    )) as `0x${string}` | undefined;
  };

  return {
    requiresApproval: requiresApproval && maxTotalInArg !== undefined,
    approve,
    isApproving,
    submit,
    isSubmitting,
    isReady,
    insufficientBalance,
  };
};
