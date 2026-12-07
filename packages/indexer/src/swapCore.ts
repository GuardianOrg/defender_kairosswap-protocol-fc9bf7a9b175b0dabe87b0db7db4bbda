import schema from "ponder:schema";
import type { ContractFunctionParameters } from "viem";
import { safeOn } from "./lib/safeOn";
import { slackLogger } from "./lib/slackLogger";
import { fetchTokenPrice, toUsd } from "./lib/defiLlama";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const CLOSURE_STATUS: Record<number, string> = {
  0: "expired",
  1: "earlyExit",
  2: "liquidated",
};

function makeSwapId(chain: string, swapId: string): string {
  return `${chain}-${swapId}`;
}

/** Normalize an address to lowercase for consistent querying. */
function addr(address: string): string {
  return address.toLowerCase();
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Canonical WETH per chain, for pricing native-ETH amounts via DeFiLlama.
 *  Sepolia prices map to mainnet (see CHAIN_TO_LLAMA), so it uses mainnet WETH. */
const WETH_BY_CHAIN: Record<string, string> = {
  mainnet: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  sepolia: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  base: "0x4200000000000000000000000000000000000006",
};

/** Wrap a Ponder handler with Slack error logging. Re-throws so Ponder handles retries. */
function withErrorLogging<T extends (...args: any[]) => Promise<void>>(
  handlerName: string,
  fn: T,
): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (error) {
      slackLogger.error(error, handlerName);
      throw error;
    }
  }) as T;
}

// ─── ERC20 ABI fragment for decimals() ─────────────────────────────────────

const ERC20_DECIMALS_ABI = [
  { type: "function", name: "decimals", inputs: [], outputs: [{ type: "uint8" }], stateMutability: "view" },
] as const;

// ERC20 decimals are immutable, so one successful read per (chain, token) is
// enough for the life of the process. Ponder's RPC cache already dedupes by
// block, but a cache hit there is still a DB round trip on the single indexing
// thread; this Map makes repeat reads free. Failures are NOT cached — a
// transient RPC error must not pin the 18-decimals fallback forever.
const tokenDecimalsCache = new Map<string, number>();

/** Read decimals from an ERC20 contract on-chain. Falls back to 18 on error (non-standard tokens). */
async function readTokenDecimals(context: any, tokenAddress: string): Promise<number> {
  const cacheKey = `${context.chain.id}-${tokenAddress.toLowerCase()}`;
  const cached = tokenDecimalsCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const result = await context.client.readContract({
      abi: ERC20_DECIMALS_ABI,
      address: tokenAddress as `0x${string}`,
      functionName: "decimals",
    });
    const decimals = Number(result);
    tokenDecimalsCache.set(cacheKey, decimals);
    return decimals;
  } catch {
    return 18;
  }
}

/** Per-call outcome, shaped like viem's `multicall({ allowFailure: true })` items. */
type ReadOutcome = { status: "success"; result: unknown } | { status: "failure"; error: unknown };

/**
 * Run several view reads in ONE RPC round trip via Multicall3, tolerating
 * per-call reverts (a call for a function absent on a legacy deployment comes
 * back as `failure`, not a throw). Ponder's cached client intercepts the
 * aggregate3 eth_call, serves cached sub-calls from its store and only sends
 * the misses on-chain, so this composes with its prefetch/profiling too.
 *
 * Chains without a Multicall3 in their viem definition (a plain, non-forked
 * hardhat node) fall back to firing the same reads in parallel — same outcome
 * shape, just N requests instead of one.
 */
async function readManyTolerant(context: any, contracts: readonly ContractFunctionParameters[]): Promise<ReadOutcome[]> {
  if (context.client.chain?.contracts?.multicall3) {
    return context.client.multicall({ contracts, allowFailure: true });
  }
  const settled = await Promise.allSettled(contracts.map(c => context.client.readContract(c)));
  return settled.map(s =>
    s.status === "fulfilled" ? { status: "success", result: s.value } : { status: "failure", error: s.reason },
  );
}

// ─── SwapCore pool-state ABI fragments ────────────────────────────────────

const SWAPCORE_SHARE_PRICE_ABI = [
  {
    type: "function",
    name: "getPoolSharePrice",
    inputs: [{ type: "bytes32" }],
    outputs: [{ type: "uint256" }],
    stateMutability: "view",
  },
] as const;

// getPoolMetrics returns three flat uint256 outputs — (totalShares,
// totalCollateral, lockedCollateral) — on BOTH deployed SwapCores (base +
// sepolia artifacts agree). This fragment previously declared `uint256[]`,
// which can never decode the flat tuple: viem read the first word as an array
// offset and threw for every non-empty pool, so readPoolSnapshot silently
// returned all-zeros ("no observation") since #770.
const SWAPCORE_POOL_METRICS_ABI = [
  {
    type: "function",
    name: "getPoolMetrics",
    inputs: [{ type: "bytes32" }],
    outputs: [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
    stateMutability: "view",
  },
] as const;

const SWAPCORE_MINT_BURN_PRICE_ABI = [
  {
    type: "function",
    name: "getPoolMintAndBurnPrice",
    inputs: [{ type: "bytes32" }],
    outputs: [{ type: "uint256" }, { type: "uint256" }],
    stateMutability: "view",
  },
] as const;

const SWAPCORE_VESTING_OUTSTANDING_ABI = [
  {
    type: "function",
    name: "vestingOutstanding",
    inputs: [{ type: "bytes32" }],
    outputs: [{ type: "uint256" }],
    stateMutability: "view",
  },
] as const;

export interface PoolSnapshot {
  sharePrice: bigint;
  totalCollateral: bigint;
  lockedCollateral: bigint;
  // Transactable prices (supply mints at mintPrice, withdrawals burn at burnPrice
  // pre per-LP cap). 0n = no observation — the deployed SwapCore may predate
  // getPoolMintAndBurnPrice (legacy Base), so these read tolerantly.
  mintPrice: bigint;
  burnPrice: bigint;
  // Still-withheld settlement vesting (token decimals). 0n is a REAL observation
  // (no reserve draining); null = the read failed / function not deployed.
  vestingOutstanding: bigint | null;
}

/**
 * Read pool share price + raw collateral state for a market at the current
 * block. `getPoolSharePrice` for the WAD-scaled share price, `getPoolMetrics`
 * for the collateral fields behind utilization and TVL, plus tolerant reads of
 * `getPoolMintAndBurnPrice` and `vestingOutstanding` (missing on legacy
 * deployments — each degrades independently to "no observation"). Returns all
 * zeros if the core reads fail (e.g. paused market).
 *
 * All four reads go out as ONE multicall: this runs on every user-facing event
 * (open/close/supply/withdraw/liquidate) on Ponder's single indexing thread, so
 * in realtime four serial round trips were four blocks of pure RPC latency.
 */
async function readPoolSnapshot(
  context: any,
  swapCoreAddress: string,
  marketId: string,
): Promise<PoolSnapshot> {
  const empty: PoolSnapshot = {
    sharePrice: 0n,
    totalCollateral: 0n,
    lockedCollateral: 0n,
    mintPrice: 0n,
    burnPrice: 0n,
    vestingOutstanding: null,
  };
  try {
    const address = swapCoreAddress as `0x${string}`;
    const args = [marketId as `0x${string}`] as const;
    const [sharePriceRes, metricsRes, pricesRes, vestingRes] = await readManyTolerant(context, [
      { abi: SWAPCORE_SHARE_PRICE_ABI, address, functionName: "getPoolSharePrice", args },
      { abi: SWAPCORE_POOL_METRICS_ABI, address, functionName: "getPoolMetrics", args },
      { abi: SWAPCORE_MINT_BURN_PRICE_ABI, address, functionName: "getPoolMintAndBurnPrice", args },
      { abi: SWAPCORE_VESTING_OUTSTANDING_ABI, address, functionName: "vestingOutstanding", args },
    ]);

    // The two core reads are required: either failing means "no observation"
    // for the whole snapshot (e.g. paused market), exactly as before.
    if (sharePriceRes?.status !== "success" || metricsRes?.status !== "success") return empty;
    const sharePriceRaw = sharePriceRes.result as bigint | string | number;
    const metricsRaw = metricsRes.result as readonly (bigint | string | number)[];
    if (!metricsRaw || metricsRaw.length < 2) return empty;

    // Function absent on this deployment — leave 0n ("no observation").
    let mintPrice = 0n;
    let burnPrice = 0n;
    if (pricesRes?.status === "success") {
      const prices = pricesRes.result as readonly [bigint, bigint];
      mintPrice = BigInt(prices[0]);
      burnPrice = BigInt(prices[1]);
    }

    // Function absent on this deployment — leave null.
    let vestingOutstanding: bigint | null = null;
    if (vestingRes?.status === "success") {
      vestingOutstanding = BigInt(vestingRes.result as bigint);
    }

    // (totalShares, totalCollateral, lockedCollateral) — viem returns the
    // multi-output result as an array.
    return {
      sharePrice: BigInt(sharePriceRaw),
      totalCollateral: BigInt(metricsRaw[1]!),
      lockedCollateral: BigInt(metricsRaw[metricsRaw.length - 1]!),
      mintPrice,
      burnPrice,
      vestingOutstanding,
    };
  } catch {
    return empty;
  }
}

// ─── Metrics helpers ────────────────────────────────────────────────────────

const ZERO_PROTOCOL_METRICS = {
  totalSwaps: 0n,
  activeSwaps: 0n,
  marketsCount: 0n,
  totalLiquidations: 0n,
  earlyExitCount: 0n,
};

const ZERO_USD_METRICS = {
  openInterestUsd: 0,
  totalVolumeUsd: 0,
  weightedVolumeUsd: 0,
  totalSettlementVolumeUsd: 0,
  totalProtocolFeesUsd: 0,
  totalCreatorFeesUsd: 0,
  totalCreationFeesUsd: 0,
  totalLpDepositedUsd: 0,
  totalLpWithdrawnUsd: 0,
  liquidationVolumeUsd: 0,
};

const ZERO_TOKEN_METRICS = {
  totalVolume: 0n,
  openInterest: 0n,
  totalProtocolFees: 0n,
  totalCreatorFees: 0n,
  totalLpDeposited: 0n,
  totalLpWithdrawn: 0n,
  totalEarlyExitFees: 0n,
  totalSettlementVolume: 0n,
  liquidationVolume: 0n,
  lockedCollateral: 0n,
  weightedVolume: 0n,
};

/** Fetch and cache the USD price for a token, storing a snapshot in the DB.
 *  Uses a 5-minute freshness window to avoid redundant DeFiLlama calls. */
async function getTokenPriceUsd(
  context: any,
  chain: string,
  token: string,
  timestamp: number,
): Promise<number> {
  const id = `${chain}-${token}`;
  const existing = await context.db.find(schema.tokenPriceSnapshot, { id });

  // Fresh enough — reuse cached price
  if (existing && timestamp - existing.timestamp < 300) {
    return existing.priceUsd;
  }

  const price = await fetchTokenPrice(chain, token, timestamp);

  await context.db
    .insert(schema.tokenPriceSnapshot)
    .values({ id, chain, token, priceUsd: price, timestamp })
    .onConflictDoUpdate({ priceUsd: price, timestamp });

  return price;
}

/** Upsert protocol-level counts (token-agnostic, per-chain singleton). */
async function upsertProtocolMetrics(
  context: any,
  chain: string,
  timestamp: number,
  updates: Partial<Record<keyof typeof ZERO_PROTOCOL_METRICS, bigint>>,
  usdUpdates?: Partial<Record<keyof typeof ZERO_USD_METRICS, number>>,
) {
  const usd = usdUpdates ?? {};
  await context.db
    .insert(schema.protocolMetrics)
    .values({ id: chain, ...ZERO_PROTOCOL_METRICS, ...updates, ...ZERO_USD_METRICS, ...usd, lastUpdatedTimestamp: timestamp })
    .onConflictDoUpdate((row: any) => {
      const result: any = { lastUpdatedTimestamp: timestamp };
      for (const [key, delta] of Object.entries(updates)) {
        result[key] = row[key] + delta;
      }
      for (const [key, delta] of Object.entries(usd)) {
        result[key] = (row[key] ?? 0) + (delta as number);
      }
      return result;
    });
}

/** Upsert per-token amount metrics (per-chain-per-token). */
async function upsertTokenMetrics(
  context: any,
  chain: string,
  token: string,
  timestamp: number,
  updates: Partial<Record<keyof typeof ZERO_TOKEN_METRICS, bigint>>,
  decimals?: number,
) {
  const id = `${chain}-${token}`;
  const dec = decimals ?? await readTokenDecimals(context, token);
  await context.db
    .insert(schema.tokenMetrics)
    .values({ id, chain, token, ...ZERO_TOKEN_METRICS, ...updates, decimals: dec, lastUpdatedTimestamp: timestamp })
    .onConflictDoUpdate((row: any) => {
      const result: any = { lastUpdatedTimestamp: timestamp };
      for (const [key, delta] of Object.entries(updates)) {
        result[key] = row[key] + delta;
      }
      return result;
    });
}

/** Try to insert a unique user; no-op if already seen. */
async function trackUniqueUser(
  context: any,
  chain: string,
  userType: "buyer" | "lp",
  address: string,
  timestamp: number,
) {
  await context.db
    .insert(schema.uniqueUser)
    .values({
      id: `${chain}-${userType}-${address}`,
      chain,
      userType,
      address,
      firstSeenTimestamp: timestamp,
    })
    .onConflictDoNothing();
}

/** Look up a market's collateral token from the marketToken table. */
async function getMarketToken(context: any, chain: string, marketId: string): Promise<string> {
  const record = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
  return record?.token ?? "";
}

/** Look up a market's collateral token decimals from the marketToken table.
 *  Falls back to on-chain read if not found (e.g., events before MarketCreated was indexed). */
async function getMarketTokenDecimals(context: any, chain: string, marketId: string): Promise<number> {
  const record = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
  if (record?.decimals != null) return record.decimals;
  // Fallback: read token address and decimals on-chain
  const token = record?.token;
  if (token) return readTokenDecimals(context, token);
  return 18;
}

/**
 * Look up the immutable market params we need during settlement attribution.
 * Returns nulls if MarketCreated hasn't been indexed yet — caller should bail
 * on the daily-aggregate write in that case (rare; only matters for very early
 * events on a fresh deploy).
 */
async function getMarketParams(
  context: any,
  chain: string,
  marketId: string,
): Promise<{ leverageMultiplier: bigint | null; swapTerm: number | null; rateType: number | null }> {
  const record = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
  return {
    leverageMultiplier: record?.leverageMultiplier ? BigInt(record.leverageMultiplier) : null,
    swapTerm: record?.swapTerm ?? null,
    rateType: record?.rateType ?? null,
  };
}

// ─── Settlement attribution helpers ────────────────────────────────────────

const SECONDS_PER_YEAR = 365n * 86400n;

/**
 * Compute the contractual per-component accrual for a swap that just settled.
 * Mirrors SwapFormulas.calculateBuyerCollateral semantics — each component
 * applies `rate × term / YEAR × notional / leverage`. Numbers are in token
 * decimals (same scale as `amountSettled`).
 *
 * Sign convention: util fee and risk premium are always positive (buyer pays
 * pool); rate P&L is signed and represents pool gain. For BUY_FLOATING the
 * sign of (baseRate − floatingRate) is flipped because the floating leg is on
 * the buyer side.
 *
 * Caveat: these are theoretical accruals from the locked rates × notional.
 * Real cashflow can be less when buyer collateral is exhausted
 * (`collateralZeroed` in the contract). Compare against `amountSettled` per
 * swap if the distinction matters.
 */
function decomposeSettlement(args: {
  notional: bigint;
  swapTerm: number;
  leverageMultiplier: bigint;
  baseRate: bigint; // signed WAD stored on the swap row
  floatingRate: bigint; // signed WAD from SwapClosed
  utilFee: bigint;
  riskPremium: bigint;
  rateType: number; // 0 = BUY_FIXED, 1 = BUY_FLOATING
}): { utilFeeAccrued: bigint; riskPremiumAccrued: bigint; ratePnlAccrued: bigint } {
  const { notional, swapTerm, leverageMultiplier, baseRate, floatingRate, utilFee, riskPremium, rateType } = args;
  if (leverageMultiplier === 0n || swapTerm === 0 || notional === 0n) {
    return { utilFeeAccrued: 0n, riskPremiumAccrued: 0n, ratePnlAccrued: 0n };
  }
  const termBn = BigInt(swapTerm);
  // amount = rate × notional × term / (leverage × YEAR). rate and leverage are both WAD,
  // so the WAD scale cancels naturally — result is in token decimals.
  const scale = (rateWad: bigint): bigint => (rateWad * notional * termBn) / (leverageMultiplier * SECONDS_PER_YEAR);

  const utilFeeAccrued = scale(utilFee);
  const riskPremiumAccrued = scale(riskPremium);
  // For BUY_FIXED, pool receives (baseRate − floatingRate); for BUY_FLOATING the sign flips.
  const rateDelta = rateType === 0 ? baseRate - floatingRate : floatingRate - baseRate;
  const ratePnlAccrued = scale(rateDelta);

  return { utilFeeAccrued, riskPremiumAccrued, ratePnlAccrued };
}

/**
 * Upsert the per-market-per-day attribution row, incrementing each component.
 * USD conversion uses the same cached DeFiLlama price as the rest of the
 * indexer (`getTokenPriceUsd`). `ratePnlAccrued` is signed; `toUsd` handles
 * negatives because `toUsd` itself is sign-preserving via BigInt arithmetic.
 *
 * `sharePrice` (optional) overwrites the day's share-price field on every
 * call. Combined with chronological event processing, this gives a
 * "last-write-wins = day close" semantic.
 */
async function upsertMarketMetricsDaily(
  context: any,
  chain: string,
  marketId: string,
  timestamp: number,
  decimals: number,
  priceUsd: number,
  components: {
    utilFeeAccrued: bigint;
    riskPremiumAccrued: bigint;
    ratePnlAccrued: bigint;
    earlyExitFeeAccrued: bigint;
  },
  sharePrice?: bigint,
) {
  const day = toDayBucket(timestamp);
  const id = `${chain}-${marketId}-${day}`;

  const utilUsd = toUsd(components.utilFeeAccrued, decimals, priceUsd);
  const riskUsd = toUsd(components.riskPremiumAccrued, decimals, priceUsd);
  // toUsd preserves sign through bigint arithmetic + `Number(negativeBigint)`,
  // so passing the signed `ratePnlAccrued` directly is correct.
  const pnlUsd = toUsd(components.ratePnlAccrued, decimals, priceUsd);
  const exitUsd = toUsd(components.earlyExitFeeAccrued, decimals, priceUsd);
  const sharePriceStr = sharePrice && sharePrice > 0n ? sharePrice.toString() : null;

  await context.db
    .insert(schema.marketMetricsDaily)
    .values({
      id,
      chain,
      marketId,
      dayTimestamp: day,
      swapsOpened: 0,
      volumeOpened: 0n,
      volumeOpenedUsd: 0,
      weightedVolumeOpened: 0n,
      weightedVolumeOpenedUsd: 0,
      utilFeeAccrued: components.utilFeeAccrued,
      riskPremiumAccrued: components.riskPremiumAccrued,
      ratePnlAccrued: components.ratePnlAccrued,
      earlyExitFeeAccrued: components.earlyExitFeeAccrued,
      utilFeeAccruedUsd: utilUsd,
      riskPremiumAccruedUsd: riskUsd,
      ratePnlAccruedUsd: pnlUsd,
      earlyExitFeeAccruedUsd: exitUsd,
      settlementsCount: 1,
      earlyExitsCount: 0,
      uniqueBuyers: 0,
      liquidationsCount: 0,
      liquidationVolume: 0n,
      liquidationVolumeUsd: 0,
      decimals,
      lastUpdatedTimestamp: timestamp,
      sharePrice: sharePriceStr,
      poolTotalCollateral: null,
      poolTotalCollateralUsd: null,
      utilization: null,
    })
    .onConflictDoUpdate((row: any) => ({
      utilFeeAccrued: row.utilFeeAccrued + components.utilFeeAccrued,
      riskPremiumAccrued: row.riskPremiumAccrued + components.riskPremiumAccrued,
      ratePnlAccrued: row.ratePnlAccrued + components.ratePnlAccrued,
      earlyExitFeeAccrued: row.earlyExitFeeAccrued + components.earlyExitFeeAccrued,
      utilFeeAccruedUsd: row.utilFeeAccruedUsd + utilUsd,
      riskPremiumAccruedUsd: row.riskPremiumAccruedUsd + riskUsd,
      ratePnlAccruedUsd: row.ratePnlAccruedUsd + pnlUsd,
      earlyExitFeeAccruedUsd: row.earlyExitFeeAccruedUsd + exitUsd,
      settlementsCount: row.settlementsCount + 1,
      lastUpdatedTimestamp: timestamp,
      // Last write wins on share price; keep prior value if this call didn't carry one.
      sharePrice: sharePriceStr ?? row.sharePrice,
    }));
}

/**
 * Increment the day's liquidation counters. Called from the SwapLiquidated
 * handler; `volume` is `collateralTransferred` in token decimals.
 */
async function incrementDailyLiquidations(
  context: any,
  chain: string,
  marketId: string,
  timestamp: number,
  decimals: number,
  volume: bigint,
  volumeUsd: number,
) {
  const day = toDayBucket(timestamp);
  const id = `${chain}-${marketId}-${day}`;

  await context.db
    .insert(schema.marketMetricsDaily)
    .values({
      id,
      chain,
      marketId,
      dayTimestamp: day,
      swapsOpened: 0,
      volumeOpened: 0n,
      volumeOpenedUsd: 0,
      weightedVolumeOpened: 0n,
      weightedVolumeOpenedUsd: 0,
      utilFeeAccrued: 0n,
      riskPremiumAccrued: 0n,
      ratePnlAccrued: 0n,
      earlyExitFeeAccrued: 0n,
      utilFeeAccruedUsd: 0,
      riskPremiumAccruedUsd: 0,
      ratePnlAccruedUsd: 0,
      earlyExitFeeAccruedUsd: 0,
      settlementsCount: 0,
      earlyExitsCount: 0,
      uniqueBuyers: 0,
      liquidationsCount: 1,
      liquidationVolume: volume,
      liquidationVolumeUsd: volumeUsd,
      decimals,
      lastUpdatedTimestamp: timestamp,
      sharePrice: null,
      poolTotalCollateral: null,
      poolTotalCollateralUsd: null,
      utilization: null,
    })
    .onConflictDoUpdate((row: any) => ({
      liquidationsCount: row.liquidationsCount + 1,
      liquidationVolume: row.liquidationVolume + volume,
      liquidationVolumeUsd: row.liquidationVolumeUsd + volumeUsd,
      lastUpdatedTimestamp: timestamp,
    }));
}

/** Increment the day's earlyExitsCount (called from SwapClosed when closureType===1). */
async function incrementDailyEarlyExits(
  context: any,
  chain: string,
  marketId: string,
  timestamp: number,
  decimals: number,
) {
  const day = toDayBucket(timestamp);
  const id = `${chain}-${marketId}-${day}`;

  await context.db
    .insert(schema.marketMetricsDaily)
    .values({
      id,
      chain,
      marketId,
      dayTimestamp: day,
      swapsOpened: 0,
      volumeOpened: 0n,
      volumeOpenedUsd: 0,
      weightedVolumeOpened: 0n,
      weightedVolumeOpenedUsd: 0,
      utilFeeAccrued: 0n,
      riskPremiumAccrued: 0n,
      ratePnlAccrued: 0n,
      earlyExitFeeAccrued: 0n,
      utilFeeAccruedUsd: 0,
      riskPremiumAccruedUsd: 0,
      ratePnlAccruedUsd: 0,
      earlyExitFeeAccruedUsd: 0,
      settlementsCount: 0,
      earlyExitsCount: 1,
      uniqueBuyers: 0,
      liquidationsCount: 0,
      liquidationVolume: 0n,
      liquidationVolumeUsd: 0,
      decimals,
      lastUpdatedTimestamp: timestamp,
      sharePrice: null,
      poolTotalCollateral: null,
      poolTotalCollateralUsd: null,
      utilization: null,
    })
    .onConflictDoUpdate((row: any) => ({
      earlyExitsCount: row.earlyExitsCount + 1,
      lastUpdatedTimestamp: timestamp,
    }));
}

/**
 * Increment the day's swap-open counters from a SwapCreated event.
 * Initializes accrual / settlement / sharePrice fields to defaults on first
 * write of the day.
 */
async function incrementDailySwapOpens(
  context: any,
  chain: string,
  marketId: string,
  timestamp: number,
  decimals: number,
  notional: bigint,
  weightedNotional: bigint,
  notionalUsd: number,
  weightedNotionalUsd: number,
) {
  const day = toDayBucket(timestamp);
  const id = `${chain}-${marketId}-${day}`;

  await context.db
    .insert(schema.marketMetricsDaily)
    .values({
      id,
      chain,
      marketId,
      dayTimestamp: day,
      swapsOpened: 1,
      volumeOpened: notional,
      volumeOpenedUsd: notionalUsd,
      weightedVolumeOpened: weightedNotional,
      weightedVolumeOpenedUsd: weightedNotionalUsd,
      utilFeeAccrued: 0n,
      riskPremiumAccrued: 0n,
      ratePnlAccrued: 0n,
      earlyExitFeeAccrued: 0n,
      utilFeeAccruedUsd: 0,
      riskPremiumAccruedUsd: 0,
      ratePnlAccruedUsd: 0,
      earlyExitFeeAccruedUsd: 0,
      settlementsCount: 0,
      earlyExitsCount: 0,
      uniqueBuyers: 0,
      liquidationsCount: 0,
      liquidationVolume: 0n,
      liquidationVolumeUsd: 0,
      decimals,
      lastUpdatedTimestamp: timestamp,
      sharePrice: null,
      poolTotalCollateral: null,
      poolTotalCollateralUsd: null,
      utilization: null,
    })
    .onConflictDoUpdate((row: any) => ({
      swapsOpened: row.swapsOpened + 1,
      volumeOpened: row.volumeOpened + notional,
      volumeOpenedUsd: row.volumeOpenedUsd + notionalUsd,
      weightedVolumeOpened: row.weightedVolumeOpened + weightedNotional,
      weightedVolumeOpenedUsd: row.weightedVolumeOpenedUsd + weightedNotionalUsd,
      lastUpdatedTimestamp: timestamp,
    }));
}

/**
 * Record the day's latest pool snapshot — share price, total collateral
 * (token + USD), and utilization — into `marketMetricsDaily`. Used by every
 * value-moving handler so the daily row always reflects the most recent
 * observation. Initializes counts/accruals to 0 if no row exists yet.
 *
 * Zero `sharePrice` (or zero totals) is treated as "no observation" and the
 * field is left unset on that call — protects against transient revert states
 * (e.g. paused market) clobbering a previously-good observation.
 */
async function recordDailyPoolSnapshot(
  context: any,
  chain: string,
  marketId: string,
  timestamp: number,
  decimals: number,
  priceUsd: number,
  snapshot: PoolSnapshot,
) {
  const day = toDayBucket(timestamp);
  const id = `${chain}-${marketId}-${day}`;

  // Each snapshot field is written only if the underlying read produced a
  // non-zero value. On RPC failure (everything zero) we leave the day's
  // prior observation intact instead of clobbering it.
  const sharePriceStr = snapshot.sharePrice > 0n ? snapshot.sharePrice.toString() : null;
  const mintPriceStr = snapshot.mintPrice > 0n ? snapshot.mintPrice.toString() : null;
  const burnPriceStr = snapshot.burnPrice > 0n ? snapshot.burnPrice.toString() : null;
  // vestingOutstanding: 0n is a real observation (no reserve); null = unreadable.
  const vestingValue = snapshot.vestingOutstanding;
  const haveTotals = snapshot.totalCollateral > 0n;
  const totalCollateralValue = haveTotals ? snapshot.totalCollateral : null;
  const totalCollateralUsd = haveTotals ? toUsd(snapshot.totalCollateral, decimals, priceUsd) : null;
  const utilizationValue = haveTotals
    ? clamp01(Number(snapshot.lockedCollateral) / Number(snapshot.totalCollateral))
    : null;

  // Nothing observed at all → don't write a row.
  if (sharePriceStr === null && !haveTotals) return;

  await context.db
    .insert(schema.marketMetricsDaily)
    .values({
      id,
      chain,
      marketId,
      dayTimestamp: day,
      swapsOpened: 0,
      volumeOpened: 0n,
      volumeOpenedUsd: 0,
      weightedVolumeOpened: 0n,
      weightedVolumeOpenedUsd: 0,
      utilFeeAccrued: 0n,
      riskPremiumAccrued: 0n,
      ratePnlAccrued: 0n,
      earlyExitFeeAccrued: 0n,
      utilFeeAccruedUsd: 0,
      riskPremiumAccruedUsd: 0,
      ratePnlAccruedUsd: 0,
      earlyExitFeeAccruedUsd: 0,
      settlementsCount: 0,
      earlyExitsCount: 0,
      uniqueBuyers: 0,
      liquidationsCount: 0,
      liquidationVolume: 0n,
      liquidationVolumeUsd: 0,
      decimals,
      lastUpdatedTimestamp: timestamp,
      sharePrice: sharePriceStr,
      mintPrice: mintPriceStr,
      burnPrice: burnPriceStr,
      vestingOutstanding: vestingValue,
      poolTotalCollateral: totalCollateralValue,
      poolTotalCollateralUsd: totalCollateralUsd,
      utilization: utilizationValue,
    })
    .onConflictDoUpdate((row: any) => ({
      // Per-field preservation: missing observation keeps the prior value
      // intact instead of clobbering with null/zero.
      sharePrice: sharePriceStr ?? row.sharePrice,
      mintPrice: mintPriceStr ?? row.mintPrice,
      burnPrice: burnPriceStr ?? row.burnPrice,
      vestingOutstanding: vestingValue ?? row.vestingOutstanding,
      poolTotalCollateral: totalCollateralValue ?? row.poolTotalCollateral,
      poolTotalCollateralUsd: totalCollateralUsd ?? row.poolTotalCollateralUsd,
      utilization: utilizationValue ?? row.utilization,
      lastUpdatedTimestamp: timestamp,
    }));
}

/** Clamp a float to [0, 1]. Defends against float-precision overshoot on the
 *  bigint→Number divide used for utilization. */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Per-market dedup of unique buyers each UTC day. Mirrors the protocol-level
 * `trackUniqueUserDaily` pattern but scoped to a single market.
 */
async function trackUniqueMarketBuyerDaily(
  context: any,
  chain: string,
  marketId: string,
  buyer: string,
  timestamp: number,
) {
  const day = toDayBucket(timestamp);
  const dedupId = `${chain}-${marketId}-${buyer}-${day}`;

  const existing = await context.db.find(schema.uniqueMarketUserDaily, { id: dedupId });
  if (existing) return;

  await context.db
    .insert(schema.uniqueMarketUserDaily)
    .values({ id: dedupId, chain, marketId, address: buyer, dayTimestamp: day })
    .onConflictDoNothing();

  const dailyId = `${chain}-${marketId}-${day}`;
  const dailyRow = await context.db.find(schema.marketMetricsDaily, { id: dailyId });
  if (dailyRow) {
    await context.db
      .update(schema.marketMetricsDaily, { id: dailyId })
      .set({ uniqueBuyers: dailyRow.uniqueBuyers + 1, lastUpdatedTimestamp: timestamp });
  }
}

// ─── Daily snapshot helpers ────────────────────────────────────────────────

/** Floor a unix timestamp (seconds) to the start of its UTC day. */
function toDayBucket(timestamp: number): number {
  return timestamp - (timestamp % 86400);
}

/** Snapshot the current protocol metrics singleton into the daily table.
 *  uniqueBuyers/uniqueLps are managed separately by trackUniqueUserDaily. */
async function snapshotProtocolMetricsDaily(
  context: any,
  chain: string,
  timestamp: number,
) {
  const current = await context.db.find(schema.protocolMetrics, { id: chain });
  if (!current) return;

  const day = toDayBucket(timestamp);
  const id = `${chain}-${day}`;
  await context.db
    .insert(schema.protocolMetricsDaily)
    .values({
      id,
      chain,
      dayTimestamp: day,
      totalSwaps: current.totalSwaps,
      activeSwaps: current.activeSwaps,
      marketsCount: current.marketsCount,
      totalLiquidations: current.totalLiquidations,
      earlyExitCount: current.earlyExitCount,
      uniqueBuyers: 0n,
      uniqueLps: 0n,
      openInterestUsd: current.openInterestUsd,
      totalVolumeUsd: current.totalVolumeUsd,
      weightedVolumeUsd: current.weightedVolumeUsd,
      totalSettlementVolumeUsd: current.totalSettlementVolumeUsd,
      totalProtocolFeesUsd: current.totalProtocolFeesUsd,
      totalCreatorFeesUsd: current.totalCreatorFeesUsd,
      totalCreationFeesUsd: current.totalCreationFeesUsd,
      totalLpDepositedUsd: current.totalLpDepositedUsd,
      totalLpWithdrawnUsd: current.totalLpWithdrawnUsd,
      liquidationVolumeUsd: current.liquidationVolumeUsd,
      lastUpdatedTimestamp: timestamp,
    })
    .onConflictDoUpdate((row: any) => ({
      totalSwaps: current.totalSwaps,
      activeSwaps: current.activeSwaps,
      marketsCount: current.marketsCount,
      totalLiquidations: current.totalLiquidations,
      earlyExitCount: current.earlyExitCount,
      uniqueBuyers: row.uniqueBuyers, // preserved — managed by trackUniqueUserDaily
      uniqueLps: row.uniqueLps,       // preserved — managed by trackUniqueUserDaily
      openInterestUsd: current.openInterestUsd,
      totalVolumeUsd: current.totalVolumeUsd,
      weightedVolumeUsd: current.weightedVolumeUsd,
      totalSettlementVolumeUsd: current.totalSettlementVolumeUsd,
      totalProtocolFeesUsd: current.totalProtocolFeesUsd,
      totalCreatorFeesUsd: current.totalCreatorFeesUsd,
      totalCreationFeesUsd: current.totalCreationFeesUsd,
      totalLpDepositedUsd: current.totalLpDepositedUsd,
      totalLpWithdrawnUsd: current.totalLpWithdrawnUsd,
      liquidationVolumeUsd: current.liquidationVolumeUsd,
      lastUpdatedTimestamp: timestamp,
    }));
}

/** Snapshot the current token metrics singleton into the daily table. */
async function snapshotTokenMetricsDaily(
  context: any,
  chain: string,
  token: string,
  timestamp: number,
) {
  const id = `${chain}-${token}`;
  const current = await context.db.find(schema.tokenMetrics, { id });
  if (!current) return;

  const day = toDayBucket(timestamp);
  const dailyId = `${chain}-${token}-${day}`;
  await context.db
    .insert(schema.tokenMetricsDaily)
    .values({
      id: dailyId,
      chain,
      token,
      dayTimestamp: day,
      totalVolume: current.totalVolume,
      openInterest: current.openInterest,
      totalProtocolFees: current.totalProtocolFees,
      totalCreatorFees: current.totalCreatorFees,
      totalLpDeposited: current.totalLpDeposited,
      totalLpWithdrawn: current.totalLpWithdrawn,
      totalEarlyExitFees: current.totalEarlyExitFees,
      totalSettlementVolume: current.totalSettlementVolume,
      liquidationVolume: current.liquidationVolume,
      lockedCollateral: current.lockedCollateral,
      weightedVolume: current.weightedVolume,
      decimals: current.decimals,
      lastUpdatedTimestamp: timestamp,
    })
    .onConflictDoUpdate(() => ({
      totalVolume: current.totalVolume,
      openInterest: current.openInterest,
      totalProtocolFees: current.totalProtocolFees,
      totalCreatorFees: current.totalCreatorFees,
      totalLpDeposited: current.totalLpDeposited,
      totalLpWithdrawn: current.totalLpWithdrawn,
      totalEarlyExitFees: current.totalEarlyExitFees,
      totalSettlementVolume: current.totalSettlementVolume,
      liquidationVolume: current.liquidationVolume,
      lockedCollateral: current.lockedCollateral,
      weightedVolume: current.weightedVolume,
      decimals: current.decimals,
      lastUpdatedTimestamp: timestamp,
    }));
}

/** Track a unique user for daily dedup and increment the daily unique count.
 *  Safe under Ponder's sequential-per-chain event processing — no concurrent handlers
 *  for the same chain, so the find-then-insert pattern has no TOCTOU race. */
async function trackUniqueUserDaily(
  context: any,
  chain: string,
  userType: "buyer" | "lp",
  address: string,
  timestamp: number,
) {
  const day = toDayBucket(timestamp);
  const id = `${chain}-${userType}-${address}-${day}`;

  // Already tracked this user today — skip
  const existing = await context.db.find(schema.uniqueUserDaily, { id });
  if (existing) return;

  // First appearance today — insert dedup row
  await context.db
    .insert(schema.uniqueUserDaily)
    .values({ id, chain, userType, address, dayTimestamp: day })
    .onConflictDoNothing();

  // Increment the unique count on the daily protocol metrics row
  const counterField = userType === "buyer" ? "uniqueBuyers" : "uniqueLps";
  const dailyId = `${chain}-${day}`;
  const dailyRow = await context.db.find(schema.protocolMetricsDaily, { id: dailyId });
  if (dailyRow) {
    await context.db.update(schema.protocolMetricsDaily, { id: dailyId }).set({
      [counterField]: dailyRow[counterField] + 1n,
      lastUpdatedTimestamp: timestamp,
    });
  }
}

// ─── Multi-chain SwapCore handlers ─────────────────────────────────────────
// Single source of truth for all SwapCore variants. Each chain's contract
// is registered separately in ponder.config.ts (SwapCore / SwapCoreSepolia /
// SwapCoreMainnet / SwapCoreHardhat), but the event-handling logic is identical — only the
// event-name prefix and the `chain` literal differ.
function registerSwapCoreHandlers(
  contractName: "SwapCore" | "SwapCoreSepolia" | "SwapCoreMainnet" | "SwapCoreHardhat",
  chain: "base" | "sepolia" | "mainnet" | "hardhat",
) {
  const evt = (name: string) => `${contractName}:${name}`;


  safeOn(evt("SwapCreated"), withErrorLogging(evt("SwapCreated"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    const notional = event.args.notionalAmount;
    const buyer = addr(event.args.onBehalfOf);
    const token = await getMarketToken(context, chain, event.args.marketId);

    await context.db.insert(schema.swaps).values({
      id: makeSwapId(chain, event.args.swapId),
      swapId: event.args.swapId,
      chain,
      marketId: event.args.marketId,
      token,
      buyer,
      originalBuyer: buyer,
      caller: addr(event.args.caller),
      notionalAmount: notional.toString(),
      buyerCollateral: event.args.buyerCollateral.toString(),
      poolCollateralBacking: event.args.poolCollateralBacking.toString(),
      swapRate: event.args.swapRate.toString(),
      baseRate: event.args.baseRate.toString(),
      entryTimestamp: Number(event.args.entryTimestamp),
      entryFloatingIndex: event.args.entryFloatingIndex.toString(),
      utilFee: event.args.utilFee.toString(),
      riskPremium: event.args.riskPremium.toString(),
      swapTerm: Number(event.args.swapTerm),
      rateType: Number(event.args.rateType),
      protocolFee: event.args.protocolFee.toString(),
      liquidationBounty: event.args.liquidationBounty.toString(),
      createdBlockNumber: event.block.number.toString(),
      createdTimestamp: timestamp,
      createdTxHash: event.transaction.hash,
      status: "open",
    });

    const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
    const weightedVol = (notional * BigInt(event.args.swapTerm)) / SECONDS_PER_YEAR;
    const price = await getTokenPriceUsd(context, chain, token, timestamp);
    const notionalUsd = toUsd(notional, decimals, price);
    const weightedVolUsd = toUsd(weightedVol, decimals, price);
    await upsertProtocolMetrics(context, chain, timestamp, { totalSwaps: 1n, activeSwaps: 1n }, {
      openInterestUsd: notionalUsd,
      totalVolumeUsd: notionalUsd,
      weightedVolumeUsd: weightedVolUsd,
    });
    await upsertTokenMetrics(context, chain, token, timestamp, { totalVolume: notional, openInterest: notional, lockedCollateral: event.args.poolCollateralBacking, weightedVolume: weightedVol });
    await trackUniqueUser(context, chain, "buyer", buyer, timestamp);
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
    await snapshotTokenMetricsDaily(context, chain, token, timestamp);
    await trackUniqueUserDaily(context, chain, "buyer", buyer, timestamp);
    // Per-market-per-day opens — single canonical row alongside settlement attribution.
    await incrementDailySwapOpens(
      context,
      chain,
      event.args.marketId,
      timestamp,
      decimals,
      notional,
      weightedVol,
      notionalUsd,
      weightedVolUsd,
    );
    // Dedup-counted unique buyers per market per day.
    await trackUniqueMarketBuyerDaily(context, chain, event.args.marketId, buyer, timestamp);
    // Pool snapshot (TVL + utilization + sharePrice). After incrementDailySwapOpens
    // a row already exists, so this just overwrites the snapshot fields.
    const createdSnapshot = await readPoolSnapshot(context, event.log.address, event.args.marketId);
    await recordDailyPoolSnapshot(context, chain, event.args.marketId, timestamp, decimals, price, createdSnapshot);
  }));

  safeOn(evt("SwapClosed"), withErrorLogging(evt("SwapClosed"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    const id = makeSwapId(chain, event.args.swapId);
    const closureType = Number(event.args.closureType);

    // Snapshot full pool state immediately after the close. `event.log.address`
    // is the SwapCore contract that emitted the event, so we don't need a
    // chain-specific address constant. Falls through to all-zeros on failure.
    const poolSnapshot = await readPoolSnapshot(context, event.log.address, event.args.marketId);
    const sharePrice = poolSnapshot.sharePrice;

    await context.db.update(schema.swaps, { id }).set({
      status: CLOSURE_STATUS[closureType] ?? "expired",
      closureType,
      buyerCollateralReleased: event.args.buyerCollateralReleased.toString(),
      lpCollateralReleased: event.args.lpCollateralReleased.toString(),
      amountSettled: event.args.amountSettled.toString(),
      totalPaymentsMade: event.args.totalPaymentsMade.toString(),
      netRecipient: Number(event.args.netRecipient),
      floatingPayment: event.args.floatingPayment.toString(),
      fixedPayment: event.args.fixedPayment.toString(),
      earlyExitFee: event.args.earlyExitFee.toString(),
      floatingRate: event.args.floatingRate.toString(),
      netSettlement: event.args.netSettlement.toString(),
      // Nullish-guarded: tolerates a backfill window indexed against a pre-liquidatorReward
      // SwapCore deployment whose SwapClosed lacks the field.
      liquidatorReward: (event.args.liquidatorReward ?? 0n).toString(),
      closedBlockNumber: event.block.number.toString(),
      closedTimestamp: timestamp,
      closeSharePrice: sharePrice > 0n ? sharePrice.toString() : null,
    });

    // Look up original notional from the swap record for OI decrement
    const swap = await context.db.find(schema.swaps, { id });
    const notional = BigInt(swap?.notionalAmount ?? "0");
    const token = await getMarketToken(context, chain, event.args.marketId);
    const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
    const price = await getTokenPriceUsd(context, chain, token, timestamp);

    const protocolUpdates: any = { activeSwaps: -1n };
    const notionalUsd = toUsd(notional, decimals, price);
    const usdUpdates: any = {
      openInterestUsd: -notionalUsd,
      totalSettlementVolumeUsd: toUsd(event.args.amountSettled, decimals, price),
    };
    const tokenUpdates: any = { openInterest: -notional, totalSettlementVolume: event.args.amountSettled, lockedCollateral: -BigInt(event.args.lpCollateralReleased) };

    if (closureType === 1) { // earlyExit
      protocolUpdates.earlyExitCount = 1n;
      tokenUpdates.totalEarlyExitFees = event.args.earlyExitFee;
    }

    await upsertProtocolMetrics(context, chain, timestamp, protocolUpdates, usdUpdates);
    await upsertTokenMetrics(context, chain, token, timestamp, tokenUpdates);
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
    await snapshotTokenMetricsDaily(context, chain, token, timestamp);

    // Per-market-per-day attribution. Skip if the market params weren't indexed
    // (very-early-event scenario) — we'd have no leverage/term to scale with.
    const params = await getMarketParams(context, chain, event.args.marketId);
    if (params.leverageMultiplier !== null && params.swapTerm !== null && params.rateType !== null && swap) {
      const components = decomposeSettlement({
        notional,
        swapTerm: params.swapTerm,
        leverageMultiplier: params.leverageMultiplier,
        baseRate: BigInt(swap.baseRate),
        floatingRate: BigInt(event.args.floatingRate),
        utilFee: BigInt(swap.utilFee),
        riskPremium: BigInt(swap.riskPremium),
        rateType: params.rateType,
      });
      // earlyExitFee is contractually 0 unless closureType === 1, but gate
      // defensively in case a future contract change emits a stale non-zero.
      const earlyExitFeeAccrued = closureType === 1 ? BigInt(event.args.earlyExitFee) : 0n;
      await upsertMarketMetricsDaily(
        context,
        chain,
        event.args.marketId,
        timestamp,
        decimals,
        price,
        { ...components, earlyExitFeeAccrued },
        sharePrice,
      );
    }

    if (closureType === 1) {
      await incrementDailyEarlyExits(context, chain, event.args.marketId, timestamp, decimals);
    }

    // Snapshot pool state on the day's row so TVL / utilization track close-of-day.
    await recordDailyPoolSnapshot(context, chain, event.args.marketId, timestamp, decimals, price, poolSnapshot);
  }));

  safeOn(evt("SwapTransferred"), withErrorLogging(evt("SwapTransferred"), async ({ event, context }: any) => {
    // Log the transfer event
    await context.db.insert(schema.swapTransferred).values({
      id: event.id,
      chain,
      swapId: event.args.swapId,
      previousOwner: addr(event.args.previousOwner),
      newOwner: addr(event.args.newOwner),
      caller: addr(event.args.caller),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });

    // Move current ownership. `originalBuyer` is deliberately left alone so the
    // purchase stays attributable after a wrap or a resale.
    const id = makeSwapId(chain, event.args.swapId);
    await context.db.update(schema.swaps, { id }).set({
      buyer: addr(event.args.newOwner),
    });
  }));

  safeOn(evt("CollateralSupplied"), withErrorLogging(evt("CollateralSupplied"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    const token = await getMarketToken(context, chain, event.args.marketId);
    const lp = addr(event.args.onBehalfOf);

    await context.db.insert(schema.collateralSupplied).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      token,
      onBehalfOf: lp,
      caller: addr(event.args.caller),
      amount: event.args.amount.toString(),
      sharesMinted: event.args.sharesMinted.toString(),
      sharePrice: event.args.sharePrice.toString(),
      entryPrice: event.args.entryPrice.toString(),
      vestEndTimestamp: Number(event.args.vestEndTimestamp),
      blockNumber: event.block.number.toString(),
      timestamp,
      txHash: event.transaction.hash,
    });

    const price = await getTokenPriceUsd(context, chain, token, timestamp);
    const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
    await upsertProtocolMetrics(context, chain, timestamp, {}, { totalLpDepositedUsd: toUsd(event.args.amount, decimals, price) });
    await upsertTokenMetrics(context, chain, token, timestamp, { totalLpDeposited: event.args.amount });
    await trackUniqueUser(context, chain, "lp", lp, timestamp);
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
    await snapshotTokenMetricsDaily(context, chain, token, timestamp);
    await trackUniqueUserDaily(context, chain, "lp", lp, timestamp);
    // Full pool snapshot for the day's row — gives us TVL + utilization
    // plus the sharePrice that's already on the event row.
    const supplySnapshot = await readPoolSnapshot(context, event.log.address, event.args.marketId);
    if (supplySnapshot.sharePrice === 0n) supplySnapshot.sharePrice = BigInt(event.args.sharePrice);
    await recordDailyPoolSnapshot(context, chain, event.args.marketId, timestamp, decimals, price, supplySnapshot);
  }));

  safeOn(
    evt("CollateralTokenWithdrawn"),
    withErrorLogging(evt("CollateralTokenWithdrawn"), async ({ event, context }: any) => {
      const timestamp = Number(event.block.timestamp);
      const token = await getMarketToken(context, chain, event.args.marketId);

      await context.db.insert(schema.collateralTokenWithdrawn).values({
        id: event.id,
        chain,
        marketId: event.args.marketId,
        token,
        onBehalfOf: addr(event.args.onBehalfOf),
        caller: addr(event.args.caller),
        receiver: addr(event.args.receiver),
        amount: event.args.amount.toString(),
        sharesRedeemed: event.args.sharesRedeemed.toString(),
        sharePrice: event.args.sharePrice.toString(),
        capApplied: Boolean(event.args.capApplied),
        blockNumber: event.block.number.toString(),
        timestamp,
        txHash: event.transaction.hash,
      });

      const price = await getTokenPriceUsd(context, chain, token, timestamp);
      const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
      await upsertProtocolMetrics(context, chain, timestamp, {}, { totalLpWithdrawnUsd: toUsd(event.args.amount, decimals, price) });
      await upsertTokenMetrics(context, chain, token, timestamp, { totalLpWithdrawn: event.args.amount });
      await snapshotProtocolMetricsDaily(context, chain, timestamp);
      await snapshotTokenMetricsDaily(context, chain, token, timestamp);
      const withdrawSnapshot = await readPoolSnapshot(context, event.log.address, event.args.marketId);
      if (withdrawSnapshot.sharePrice === 0n) withdrawSnapshot.sharePrice = BigInt(event.args.sharePrice);
      await recordDailyPoolSnapshot(context, chain, event.args.marketId, timestamp, decimals, price, withdrawSnapshot);
    }),
  );

  // ── Settlement-vesting reserve bookings ──────────────────────────────────
  // Insert-only: these always fire in the same transaction as a SwapClosed or
  // SwapLiquidated, whose handlers refresh the daily pool snapshot (which now
  // carries vestingOutstanding), so no snapshot read is repeated here. safeOn
  // skips registration on deployments whose ABI lacks the events (legacy Base).

  const vestedHandler = (kind: "earlyExit" | "liquidation", eventName: string) =>
    safeOn(evt(eventName), withErrorLogging(evt(eventName), async ({ event, context }: any) => {
      await context.db.insert(schema.vestingReserveEvent).values({
        id: event.id,
        chain,
        marketId: event.args.marketId,
        swapId: event.args.swapId,
        kind,
        amount: event.args.amount.toString(),
        dripEnd: Number(event.args.dripEnd),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }));

  vestedHandler("earlyExit", "EarlyExitValueVested");
  vestedHandler("liquidation", "LiquidationValueVested");

  safeOn(
    evt("SettlementVestingClipped"),
    withErrorLogging(evt("SettlementVestingClipped"), async ({ event, context }: any) => {
      await context.db.insert(schema.vestingReserveEvent).values({
        id: event.id,
        chain,
        marketId: event.args.marketId,
        swapId: event.args.swapId,
        kind: "clipped",
        amount: event.args.booked.toString(),
        clipped: event.args.clipped.toString(),
        isLiquidation: Boolean(event.args.isLiquidation),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );

  safeOn(evt("SwapLiquidated"), withErrorLogging(evt("SwapLiquidated"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    const token = await getMarketToken(context, chain, event.args.marketId);

    // Capture full pool state right after the liquidation so the value drop
    // is visible on the daily chart even if no LP supply/withdraw follows.
    const liqSnapshot = await readPoolSnapshot(context, event.log.address, event.args.marketId);

    await context.db.insert(schema.swapLiquidated).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      swapId: event.args.swapId,
      token,
      liquidatedParty: addr(event.args.liquidatedParty),
      buyerLiquidated: event.args.buyerLiquidated,
      poolLiquidated: event.args.poolLiquidated,
      collateralTransferred: event.args.collateralTransferred.toString(),
      liquidator: addr(event.args.liquidator),
      blockNumber: event.block.number.toString(),
      timestamp,
      sharePrice: liqSnapshot.sharePrice > 0n ? liqSnapshot.sharePrice.toString() : null,
    });

    const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
    const price = await getTokenPriceUsd(context, chain, token, timestamp);
    const liqVolumeUsd = toUsd(event.args.collateralTransferred, decimals, price);
    await upsertProtocolMetrics(context, chain, timestamp, { totalLiquidations: 1n }, {
      liquidationVolumeUsd: liqVolumeUsd,
    });
    // lockedCollateral is NOT decremented here: the SwapClosed handler owns that delta
    // (lpCollateralReleased = the gross unlock for every closure type, liquidations included).
    // collateralTransferred is the liquidated party's collateral — for buyer liquidations it was
    // never part of pool.lockedCollateral, so subtracting it here would double-count.
    await upsertTokenMetrics(context, chain, token, timestamp, { liquidationVolume: event.args.collateralTransferred });
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
    await snapshotTokenMetricsDaily(context, chain, token, timestamp);
    // Per-market daily liquidation counter + volume, plus pool snapshot.
    await incrementDailyLiquidations(
      context,
      chain,
      event.args.marketId,
      timestamp,
      decimals,
      BigInt(event.args.collateralTransferred),
      liqVolumeUsd,
    );
    await recordDailyPoolSnapshot(context, chain, event.args.marketId, timestamp, decimals, price, liqSnapshot);
  }));

  safeOn(
    evt("ProtocolFeeCollected"),
    withErrorLogging(evt("ProtocolFeeCollected"), async ({ event, context }: any) => {
      const timestamp = Number(event.block.timestamp);

      await context.db.insert(schema.protocolFeeCollected).values({
        id: event.id,
        chain,
        marketId: event.args.marketId,
        buyer: addr(event.args.buyer),
        feeAmount: event.args.feeAmount.toString(),
        blockNumber: event.block.number.toString(),
        timestamp,
      });

      const token = await getMarketToken(context, chain, event.args.marketId);
      const price = await getTokenPriceUsd(context, chain, token, timestamp);
      const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
      await upsertProtocolMetrics(context, chain, timestamp, {}, { totalProtocolFeesUsd: toUsd(event.args.feeAmount, decimals, price) });
      await upsertTokenMetrics(context, chain, token, timestamp, { totalProtocolFees: event.args.feeAmount });
      await snapshotProtocolMetricsDaily(context, chain, timestamp);
      await snapshotTokenMetricsDaily(context, chain, token, timestamp);
    }),
  );

  safeOn(
    evt("IndexClamped"),
    withErrorLogging(evt("IndexClamped"), async ({ event, context }: any) => {
      await context.db.insert(schema.indexClamped).values({
        id: event.id,
        chain,
        oracle: addr(event.args.oracle),
        reported: event.args.reported.toString(),
        floor: event.args.floor.toString(),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );

  safeOn(
    evt("ProtocolFeeForegone"),
    withErrorLogging(evt("ProtocolFeeForegone"), async ({ event, context }: any) => {
      await context.db.insert(schema.protocolFeeForegone).values({
        id: event.id,
        chain,
        marketId: event.args.marketId,
        payer: addr(event.args.payer),
        amount: event.args.amount.toString(),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );

  safeOn(evt("MarketCreated"), withErrorLogging(evt("MarketCreated"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    const token = addr(event.args.swapToken);

    await context.db.insert(schema.marketCreated).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      creator: addr(event.args.creator),
      referenceRateOracle: addr(event.args.referenceRateOracle),
      baseSwapRateOracle: addr(event.args.baseSwapRateOracle),
      swapToken: token,
      leverageMultiplier: event.args.leverageMultiplier.toString(),
      swapTerm: Number(event.args.swapTerm),
      rateType: Number(event.args.rateType),
      correspondingMarketId: event.args.correspondingMarketId,
      blockNumber: event.block.number.toString(),
      timestamp,
    });

    // Populate market → token lookup. Also stashes leverageMultiplier / swapTerm /
    // rateType so the SwapClosed handler can decompose settlement accruals without
    // a slow scan of marketCreated event-log rows.
    //
    // Uses onConflictDoUpdate (not DoNothing) so that pre-PR rows missing the
    // three new fields get populated on re-index. The four immutable identifiers
    // (token, decimals, leverage, term, rateType) are stable per marketId, so
    // overwriting with identical values is a no-op.
    await context.db.insert(schema.marketToken).values({
      id: `${chain}-${event.args.marketId}`,
      token,
      decimals: await readTokenDecimals(context, token),
      leverageMultiplier: event.args.leverageMultiplier.toString(),
      swapTerm: Number(event.args.swapTerm),
      rateType: Number(event.args.rateType),
    }).onConflictDoUpdate(() => ({
      leverageMultiplier: event.args.leverageMultiplier.toString(),
      swapTerm: Number(event.args.swapTerm),
      rateType: Number(event.args.rateType),
    }));

    await upsertProtocolMetrics(context, chain, timestamp, { marketsCount: 1n });
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
  }));

  safeOn(evt("MarketConfigured"), withErrorLogging(evt("MarketConfigured"), async ({ event, context }: any) => {
    await context.db.insert(schema.marketConfigured).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      numBuckets: event.args.numBuckets.toString(),
      bucketInterval: event.args.bucketInterval.toString(),
      utilFeeSlopeWad: event.args.utilFeeSlopeWad.toString(),
      kinkUtilization: event.args.kinkUtilization.toString(),
      maxKinkFeeWad: event.args.maxKinkFeeWad.toString(),
      earlyExitFee: event.args.earlyExitFee.toString(),
      liquidationIncentive: event.args.liquidationIncentive.toString(),
      riskPremiumOracle: addr(event.args.riskPremiumOracle),
      lpWhitelistEnabled: event.args.lpWhitelistEnabled,
      marketOwner: addr(event.args.marketOwner),
      minCollateral: event.args.minCollateral.toString(),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));


  safeOn(evt("CreatorFeeCollected"), withErrorLogging(evt("CreatorFeeCollected"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);

    await context.db.insert(schema.creatorFeeCollected).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      creator: addr(event.args.creator),
      feeAmount: event.args.feeAmount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp,
    });

    const token = await getMarketToken(context, chain, event.args.marketId);
    const price = await getTokenPriceUsd(context, chain, token, timestamp);
    const decimals = await getMarketTokenDecimals(context, chain, event.args.marketId);
    await upsertProtocolMetrics(context, chain, timestamp, {}, { totalCreatorFeesUsd: toUsd(event.args.feeAmount, decimals, price) });
    await upsertTokenMetrics(context, chain, token, timestamp, { totalCreatorFees: event.args.feeAmount });
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
    await snapshotTokenMetricsDaily(context, chain, token, timestamp);
  }));

  safeOn(evt("MarketCreationFeeCollected"), withErrorLogging(evt("MarketCreationFeeCollected"), async ({ event, context }: any) => {
    const timestamp = Number(event.block.timestamp);
    const feeToken = addr(event.args.feeToken);
    await context.db.insert(schema.marketCreationFeeCollected).values({
      id: event.id,
      chain,
      fixedMarketId: event.args.fixedMarketId,
      floatingMarketId: event.args.floatingMarketId,
      creator: addr(event.args.creator),
      feeToken,
      feeAmount: event.args.feeAmount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp,
    });

    // Creation fees can be paid in native ETH (feeToken == address(0)), which has
    // no DeFiLlama entry — price those via the chain's canonical WETH at 18 decimals.
    const isNative = feeToken === ZERO_ADDRESS;
    const priceToken = isNative ? (WETH_BY_CHAIN[chain] ?? feeToken) : feeToken;
    const decimals = isNative ? 18 : await readTokenDecimals(context, feeToken);
    const price = await getTokenPriceUsd(context, chain, priceToken, timestamp);
    await upsertProtocolMetrics(context, chain, timestamp, {}, {
      totalCreationFeesUsd: toUsd(event.args.feeAmount, decimals, price),
    });
    await snapshotProtocolMetricsDaily(context, chain, timestamp);
  }));

  safeOn(
    evt("MarketCreationFeeForegone"),
    withErrorLogging(evt("MarketCreationFeeForegone"), async ({ event, context }: any) => {
      await context.db.insert(schema.marketCreationFeeForegone).values({
        id: event.id,
        chain,
        fixedMarketId: event.args.fixedMarketId,
        floatingMarketId: event.args.floatingMarketId,
        creator: addr(event.args.creator),
        feeToken: addr(event.args.feeToken),
        feeAmount: event.args.feeAmount.toString(),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );

  // A swap settled on an extrapolated index after the grace period — the
  // reference oracle is dead and the market was terminated on-chain as a side
  // effect. marketId comes from the swap record (not on the event).
  safeOn(
    evt("ExpiryIndexExtrapolated"),
    withErrorLogging(evt("ExpiryIndexExtrapolated"), async ({ event, context }: any) => {
      const swap = await context.db.find(schema.swaps, { id: makeSwapId(chain, event.args.swapId) });
      await context.db.insert(schema.expiryIndexExtrapolated).values({
        id: event.id,
        chain,
        swapId: event.args.swapId,
        marketId: swap?.marketId ?? null,
        oracle: addr(event.args.oracle),
        expiryTime: Number(event.args.expiryTime),
        lastUpdate: Number(event.args.lastUpdate),
        expiryIndex: event.args.expiryIndex.toString(),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );

  safeOn(evt("AuthorizationSet"), withErrorLogging(evt("AuthorizationSet"), async ({ event, context }: any) => {
    await context.db.insert(schema.authorizationSet).values({
      id: event.id,
      chain,
      authorizer: addr(event.args.authorizer),
      authorized: addr(event.args.authorized),
      isAuthorized: event.args.isAuthorized,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("MarketAdminChange"), withErrorLogging(evt("MarketAdminChange"), async ({ event, context }: any) => {
    await context.db.insert(schema.marketAdminChange).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      controlType: event.args.controlType,
      isPaused: event.args.isPaused,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  // Protocol-wide pause/unpause — legacy Base SwapCore only (current contracts
  // dropped the global admin surface); safeOn skips ABIs without it.
  safeOn(evt("GlobalAdminChange"), withErrorLogging(evt("GlobalAdminChange"), async ({ event, context }: any) => {
    await context.db.insert(schema.globalAdminChange).values({
      id: event.id,
      chain,
      controlType: event.args.controlType,
      isPaused: event.args.isPaused,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("MarketOwnerChanged"), withErrorLogging(evt("MarketOwnerChanged"), async ({ event, context }: any) => {
    await context.db.insert(schema.marketOwnerChanged).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      newOwner: addr(event.args.newOwner),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("MarketOwnershipTransferStarted"), withErrorLogging(evt("MarketOwnershipTransferStarted"), async ({ event, context }: any) => {
    await context.db.insert(schema.marketOwnershipTransferStarted).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      currentOwner: addr(event.args.currentOwner),
      newOwner: addr(event.args.newOwner),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("MarketLpWhitelistUpdated"), withErrorLogging(evt("MarketLpWhitelistUpdated"), async ({ event, context }: any) => {
    await context.db.insert(schema.marketLpWhitelistUpdated).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      lp: addr(event.args.lp),
      isWhitelisted: event.args.isWhitelisted,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));


  safeOn(evt("BuyerTransferFailed"), withErrorLogging(evt("BuyerTransferFailed"), async ({ event, context }: any) => {
    await context.db.insert(schema.buyerTransferFailed).values({
      id: event.id,
      chain,
      swapId: event.args.swapId,
      recipient: addr(event.args.recipient),
      amount: event.args.amount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("EscrowClaimed"), withErrorLogging(evt("EscrowClaimed"), async ({ event, context }: any) => {
    const swap = await context.db.find(schema.swaps, { id: makeSwapId(chain, event.args.swapId) });
    const token = swap ? await getMarketToken(context, chain, swap.marketId) : "";
    await context.db.insert(schema.escrowClaimed).values({
      id: event.id,
      chain,
      swapId: event.args.swapId,
      token,
      recipient: addr(event.args.recipient),
      caller: addr(event.args.caller),
      amount: event.args.amount.toString(),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("PoolCollateralZeroed"), withErrorLogging(evt("PoolCollateralZeroed"), async ({ event, context }: any) => {
    await context.db.insert(schema.poolCollateralZeroed).values({
      id: event.id,
      chain,
      marketId: event.args.marketId,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));


  safeOn(evt("OwnershipTransferStarted"), withErrorLogging(evt("OwnershipTransferStarted"), async ({ event, context }: any) => {
    await context.db.insert(schema.ownershipTransferStarted).values({
      id: event.id,
      chain,
      contract: "SwapCore",
      contractAddress: addr(event.log.address),
      previousOwner: addr(event.args.previousOwner),
      newOwner: addr(event.args.newOwner),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(evt("OwnershipTransferred"), withErrorLogging(evt("OwnershipTransferred"), async ({ event, context }: any) => {
    await context.db.insert(schema.ownershipTransferred).values({
      id: event.id,
      chain,
      contract: "SwapCore",
      contractAddress: addr(event.log.address),
      previousOwner: addr(event.args.previousOwner),
      newOwner: addr(event.args.newOwner),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

}

registerSwapCoreHandlers("SwapCore", "base");
registerSwapCoreHandlers("SwapCoreSepolia", "sepolia");
registerSwapCoreHandlers("SwapCoreMainnet", "mainnet");
registerSwapCoreHandlers("SwapCoreHardhat", "hardhat");
