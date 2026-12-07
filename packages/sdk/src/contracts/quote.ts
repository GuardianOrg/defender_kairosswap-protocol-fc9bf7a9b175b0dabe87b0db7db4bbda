import type { Address, Client, Hex } from "viem";
import { getBlockNumber, readContract } from "viem/actions";
import { DEFAULT_SLIPPAGE, NO_MAX_TOTAL_IN, NO_RATE_BOUND, RateConvention, RateType, WAD } from "../constants";
import {
  abs,
  calculateAvailableLiquidity,
  calculateBuyerCollateral,
  calculateLiquidationBounty,
  calculateLpCollateral,
  calculateProtocolFee,
} from "../math/formulas";
import { bpsToWad, calculateMinNotional } from "../math/order";
import { normalizeToWad } from "../math/rates";
import type { BuySwapArgs, Market, SlippageBps, SwapQuote } from "../types";
import { getMarkets } from "./markets";
import { getKairosContracts, rateOracleAbi, resolveChainId, toBytes32, ZERO_ADDRESS, ZERO_BYTES32 } from "./shared";

const tenorOracleAbi = [
  {
    type: "function",
    name: "getRateByTenor",
    stateMutability: "view",
    inputs: [{ name: "tenorSeconds", type: "uint256" }],
    outputs: [
      { name: "rate", type: "int256" },
      { name: "isValid", type: "bool" },
    ],
  },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

/** A market can't be bought right now; `code` is the revert buySwap would raise. */
export class KairosQuoteError extends Error {
  constructor(
    readonly code: "E304" | "E512" | "E605" | "E611" | "E612",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "KairosQuoteError";
  }
}

export interface GetSwapQuoteOptions {
  chainId?: number;
  marketId: string;
  /** Notional in swap-token base units (e.g. 10_000e6 for 10k USDC). */
  notional: bigint;
  /** Pin the read to a block. Defaults to the latest block, read once so every input agrees. */
  blockNumber?: bigint;
}

/**
 * Price a buySwap exactly as SwapCore.buySwap would at `blockNumber`:
 * - prices the swap, gates capacity and sizes LP backing off this market's own base rate;
 * - sizes buyer collateral off the larger-magnitude base rate of the pair;
 * - reads the seasoned utilization fee from Views.previewUtilizationFee (it depends on an EMA
 *   that can't be reproduced off-chain);
 * - adds the liquidation bounty and the upfront protocol fee.
 *
 * buySwap refreshes the rate index before reading, and blocks pass between quote and
 * inclusion, so pass the result through `buildBuySwapArgs` to add slippage bounds rather than
 * submitting exact amounts.
 *
 * Throws KairosQuoteError when buySwap would revert regardless of size: terminated market (E304),
 * negative base rate on a Cumulative market (E512), stale twin base-rate oracle (E611), invalid or
 * negative risk premium (E605 / E612). A read that itself reverts (e.g. this market's own base
 * oracle stale, E611) surfaces as the viem error; decode it with `parseKairosError`.
 */
export async function getSwapQuote(client: Client, opts: GetSwapQuoteOptions): Promise<SwapQuote> {
  const chainId = resolveChainId(client, opts.chainId);
  const marketId = toBytes32(opts.marketId, "marketId");
  if (opts.notional <= 0n) throw new RangeError("notional must be > 0");
  const blockNumber = opts.blockNumber ?? (await getBlockNumber(client));
  const { swapCore, views, admin } = getKairosContracts(chainId);

  const [market, twin] = await readPair(client, chainId, marketId, blockNumber);
  if (market.terminated) throw new KairosQuoteError("E304", "market is terminated");

  const at = { blockNumber } as const;
  const [baseRate, twinBaseRate, utilFee, availableCollateral, protocolFeeRate, riskPremium, oracleIndex] =
    await Promise.all([
      readContract(client, { ...views, functionName: "getBaseRate", args: [marketId], ...at }),
      twin ? readTwinBaseRate(client, market, twin, blockNumber) : Promise.resolve(undefined),
      readContract(client, { ...views, functionName: "previewUtilizationFee", args: [marketId, opts.notional], ...at }),
      readContract(client, { ...swapCore, functionName: "totalLPAvailableCollateral", args: [marketId], ...at }),
      readContract(client, { ...admin, functionName: "getProtocolFeeRate", ...at }),
      readRiskPremium(client, market.riskPremiumOracle, blockNumber),
      readContract(client, { ...swapCore, functionName: "getOracleIndexData", args: [market.referenceRateOracle], ...at }),
    ]);
  // Utils.requireNonNegativeCumulativeRate: a Cumulative market's fixed leg can't be negative.
  if (oracleIndex[2] === RateConvention.Cumulative && baseRate < 0n) {
    throw new KairosQuoteError("E512", "negative base rate on a Cumulative market; buys are paused until it recovers");
  }

  return computeSwapQuote({
    market,
    notional: opts.notional,
    baseRate,
    twinBaseRate,
    utilFee,
    riskPremium,
    availableCollateral,
    protocolFeeRate,
    blockNumber,
  });
}

/** Inputs to `computeSwapQuote`: the on-chain reads buySwap makes. */
export interface SwapQuoteInputs {
  market: Market;
  notional: bigint;
  baseRate: bigint;
  /** The twin market's base rate at this market's term; undefined for an unpaired market. */
  twinBaseRate: bigint | undefined;
  utilFee: bigint;
  riskPremium: bigint;
  availableCollateral: bigint;
  protocolFeeRate: bigint;
  blockNumber: bigint;
}

/** Pure half of `getSwapQuote`: buySwap's math over already-read inputs. */
export function computeSwapQuote(i: SwapQuoteInputs): SwapQuote {
  const { market, notional } = i;
  const term = BigInt(market.swapTerm);
  const leverage = BigInt(market.leverageMultiplier);

  const collateralBaseRate =
    i.twinBaseRate !== undefined && abs(i.twinBaseRate) > abs(i.baseRate) ? i.twinBaseRate : i.baseRate;
  const buyerCollateral = calculateBuyerCollateral(notional, collateralBaseRate, i.utilFee, i.riskPremium, term, leverage);
  const liquidationBounty = calculateLiquidationBounty(buyerCollateral, market.liquidationIncentive);
  const protocolFee = calculateProtocolFee(notional, i.protocolFeeRate, term);
  const lpCollateral = calculateLpCollateral(notional, i.baseRate, term, leverage);
  const availableLiquidity = calculateAvailableLiquidity(i.availableCollateral, i.baseRate, term, leverage);
  const minCollateral = BigInt(market.minCollateral);
  const belowMinimum = minCollateral > 0n && (buyerCollateral < minCollateral || lpCollateral < minCollateral);
  // buySwap's two capacity gates: notional vs liquidity (E508), and the double-ceiled LP backing vs
  // the collateral actually free (E404). At notional = availableLiquidity the second often binds.
  const exceedsLiquidity = notional > availableLiquidity || lpCollateral > i.availableCollateral;
  const isBuyFixed = market.rateType === RateType.BUY_FIXED;

  return {
    marketId: market.id,
    rateType: market.rateType,
    swapToken: market.swapToken,
    notional,
    baseRate: i.baseRate,
    collateralBaseRate,
    utilFee: i.utilFee,
    riskPremium: i.riskPremium,
    fixedRate: isBuyFixed ? i.baseRate + i.utilFee + i.riskPremium : i.baseRate,
    protocolFeeRate: i.protocolFeeRate,
    buyerCollateral,
    liquidationBounty,
    protocolFee,
    totalRequired: buyerCollateral + liquidationBounty + protocolFee,
    lpCollateral,
    availableLiquidity,
    exceedsLiquidity,
    belowMinimum,
    minNotional: belowMinimum ? calculateMinNotional(minCollateral, i.baseRate, term, leverage) : null,
    blockNumber: i.blockNumber,
  };
}

export interface BuildBuySwapArgsOptions {
  /** Owner of the new position. */
  onBehalfOf: Address;
  /** Tolerances in bps; omitted fields use DEFAULT_SLIPPAGE, `null` disables that check. */
  slippage?: SlippageBps;
}

/**
 * buySwap arguments with slippage bounds derived from a quote, matching the Kairos app:
 * - rateBound: BUY_FIXED caps the swap rate (`fixedRate`) at quote + tolerance; BUY_FLOATING floors this
 *   market's base rate (the fixed rate received) at quote − tolerance.
 * - maxMarkup: BUY_FLOATING only, caps utilFee + riskPremium at quote + tolerance (0 = off).
 * - maxTotalIn: caps tokens pulled at quoted total + tolerance. Needed even with rateBound,
 *   since collateral scales with abs(baseRate).
 *
 * Also returns `approvalAmount`, the SwapCore allowance the caller needs.
 */
export function buildBuySwapArgs(
  quote: SwapQuote,
  opts: BuildBuySwapArgsOptions,
): BuySwapArgs & { approvalAmount: bigint } {
  if (quote.exceedsLiquidity) throw new RangeError("notional exceeds available liquidity (buySwap reverts E508 / E404)");
  if (quote.belowMinimum) throw new RangeError("collateral is below the market minimum (buySwap reverts E503)");
  const tol = (bps: number | null | undefined, fallback: number): bigint | null =>
    bps === null ? null : bpsToWad(bps ?? fallback);
  const rateTol = tol(opts.slippage?.rateBps, DEFAULT_SLIPPAGE.rateBps);
  const markupTol = tol(opts.slippage?.markupBps, DEFAULT_SLIPPAGE.markupBps);
  const totalTol = tol(opts.slippage?.totalInBps, DEFAULT_SLIPPAGE.totalInBps);
  const isBuyFixed = quote.rateType === RateType.BUY_FIXED;

  const rateBound =
    rateTol === null ? NO_RATE_BOUND : isBuyFixed ? quote.fixedRate + rateTol : quote.baseRate - rateTol;
  // 0 is the contract's "off" sentinel, so a zero-tolerance bound on a zero markup becomes 1 wei.
  const markup = quote.utilFee + quote.riskPremium + (markupTol ?? 0n);
  const maxMarkup = isBuyFixed || markupTol === null ? 0n : markup === 0n ? 1n : markup;
  const maxTotalIn = totalTol === null ? NO_MAX_TOTAL_IN : (quote.totalRequired * (WAD + totalTol)) / WAD;

  return {
    marketId: quote.marketId,
    notional: quote.notional,
    onBehalfOf: opts.onBehalfOf,
    rateBound,
    maxMarkup,
    maxTotalIn,
    approvalAmount: maxTotalIn === NO_MAX_TOTAL_IN ? quote.totalRequired : maxTotalIn,
  };
}

async function readPair(
  client: Client,
  chainId: number,
  marketId: Hex,
  blockNumber: bigint,
): Promise<[Market, Market | undefined]> {
  const [market] = await getMarketsAt(client, chainId, [marketId], blockNumber);
  if (!market) throw new Error(`Market ${marketId} does not exist`);
  const twinId = market.correspondingMarketId.toLowerCase() as Hex;
  if (twinId === ZERO_BYTES32) return [market, undefined];
  const [twin] = await getMarketsAt(client, chainId, [twinId], blockNumber);
  return [market, twin];
}

async function getMarketsAt(client: Client, chainId: number, ids: Hex[], blockNumber: bigint): Promise<Market[]> {
  const { views } = getKairosContracts(chainId);
  const structs = await readContract(client, { ...views, functionName: "viewMarkets", args: [ids], blockNumber });
  return structs.map((m, i) => ({ ...m, id: ids[i]! })).filter(m => m.exists);
}

/**
 * The twin's base rate as buySwap reads it: the twin's base oracle at THIS market's term
 * (Utils.getBaseRateOracle(markets[twin].baseSwapRateOracle, swapTerm)).
 */
async function readTwinBaseRate(client: Client, market: Market, twin: Market, blockNumber: bigint): Promise<bigint> {
  const oracle = twin.baseSwapRateOracle;
  const [[rate, isValid], decimals] = await Promise.all([
    readContract(client, {
      address: oracle,
      abi: tenorOracleAbi,
      functionName: "getRateByTenor",
      args: [BigInt(market.swapTerm)],
      blockNumber,
    }),
    readContract(client, { address: oracle, abi: tenorOracleAbi, functionName: "decimals", blockNumber }),
  ]);
  if (!isValid) throw new KairosQuoteError("E611", "the paired market's base-rate oracle is stale");
  return normalizeToWad(rate, decimals);
}

/** Utils.getRiskPremiumOracleRate: 0 with no oracle; reverts on a negative or invalid reading. */
async function readRiskPremium(client: Client, oracle: Address, blockNumber: bigint): Promise<bigint> {
  if (oracle.toLowerCase() === ZERO_ADDRESS) return 0n;
  const [[rate, isValid], decimals] = await Promise.all([
    readContract(client, { address: oracle, abi: rateOracleAbi, functionName: "getRate", blockNumber }),
    readContract(client, { address: oracle, abi: rateOracleAbi, functionName: "decimals", blockNumber }),
  ]);
  if (rate < 0n) throw new KairosQuoteError("E612", "risk premium oracle returned a negative rate");
  if (!isValid) throw new KairosQuoteError("E605", "risk premium oracle reading is invalid; the market can't be bought now");
  return normalizeToWad(rate, decimals);
}
