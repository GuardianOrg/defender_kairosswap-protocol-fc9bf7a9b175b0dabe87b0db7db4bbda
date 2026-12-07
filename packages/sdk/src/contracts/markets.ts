import type { Client, Hex } from "viem";
import { readContract } from "viem/actions";
import { RateType } from "../constants";
import { listedMarketIds, retiredMarketIds } from "../generated/whitelist";
import type { Market, MarketPoolState } from "../types";
import { getKairosContracts, rateOracleAbi, resolveChainId, toBytes32, ZERO_BYTES32 } from "./shared";

interface ChainOption {
  /** Defaults to the client's chain. */
  chainId?: number;
}

/** Market ids listed in the Kairos app for a chain (lowercase). Empty for a chain with none. */
export function getListedMarketIds(chainId: number): readonly Hex[] {
  return ((listedMarketIds as Record<string, readonly string[]>)[String(chainId)] ?? []) as readonly Hex[];
}

/** True when the Kairos app lists `marketId` on `chainId`. */
export function isListedMarket(chainId: number, marketId: string): boolean {
  return getListedMarketIds(chainId).includes(marketId.toLowerCase() as Hex);
}

/** Market ids the Kairos app has retired: positions can still close, but they aren't offered. */
export function getRetiredMarketIds(chainId: number): readonly Hex[] {
  return ((retiredMarketIds as Record<string, readonly string[]>)[String(chainId)] ?? []) as readonly Hex[];
}

/** True when the Kairos app has retired `marketId`. */
export function isRetiredMarket(chainId: number, marketId: string): boolean {
  return getRetiredMarketIds(chainId).includes(marketId.toLowerCase() as Hex);
}

/** Every market id on SwapCore, listed or not. */
export async function getAllMarketIds(client: Client, opts: ChainOption = {}): Promise<readonly Hex[]> {
  const { swapCore } = getKairosContracts(resolveChainId(client, opts.chainId));
  const ids = await readContract(client, { ...swapCore, functionName: "getAllMarketIds" });
  return ids.map(id => id.toLowerCase() as Hex);
}

export interface GetMarketsOptions extends ChainOption {
  /** Specific ids to read. Defaults to the listed markets (see `includeUnlisted`). */
  marketIds?: readonly string[];
  /**
   * Read every market on SwapCore instead of only those the Kairos app lists. Unlisted markets
   * include test, retired and third-party-created markets: treat them as unvetted. Ignored when
   * `marketIds` is passed. Default false.
   */
  includeUnlisted?: boolean;
  /** Drop terminated markets. Default true. */
  activeOnly?: boolean;
}

/**
 * Read markets in one call (Views.viewMarkets). By default only the markets the Kairos app
 * lists are returned; on a chain with no listed markets that is an empty array.
 */
export async function getMarkets(client: Client, opts: GetMarketsOptions = {}): Promise<Market[]> {
  const chainId = resolveChainId(client, opts.chainId);
  const ids = opts.marketIds
    ? opts.marketIds.map(id => toBytes32(id, "marketId"))
    : opts.includeUnlisted
      ? await getAllMarketIds(client, { chainId })
      : getListedMarketIds(chainId);
  if (ids.length === 0) return [];
  const { views } = getKairosContracts(chainId);
  const structs = await readContract(client, { ...views, functionName: "viewMarkets", args: [[...ids]] });
  const markets = structs.map((m, i) => ({ ...m, id: ids[i]! }));
  return markets.filter(m => m.exists && (opts.activeOnly === false || !m.terminated));
}

/** Read one market. Throws if it doesn't exist. */
export async function getMarket(client: Client, opts: ChainOption & { marketId: string }): Promise<Market> {
  const [market] = await getMarkets(client, { chainId: opts.chainId, marketIds: [opts.marketId], activeOnly: false });
  if (!market) throw new Error(`Market ${opts.marketId} does not exist`);
  return market;
}

/** The two sides of a market pair. Either side can be missing (unpaired or filtered out). */
export interface MarketPair {
  /** BUY_FIXED: the buyer pays fixed and receives floating. */
  payFixed?: Market;
  /** BUY_FLOATING: the buyer receives fixed and pays floating. */
  receiveFixed?: Market;
}

/**
 * Group markets into pairs via `correspondingMarketId`. Each pair appears once, ordered by
 * first appearance in the input.
 */
export function pairMarkets(markets: readonly Market[]): MarketPair[] {
  const byId = new Map(markets.map(m => [m.id.toLowerCase(), m]));
  const seen = new Set<string>();
  const pairs: MarketPair[] = [];
  for (const m of markets) {
    const id = m.id.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    const twinId = m.correspondingMarketId.toLowerCase();
    const twin = twinId !== ZERO_BYTES32 ? byId.get(twinId) : undefined;
    if (twin) seen.add(twinId);
    const sides = [m, twin].filter((x): x is Market => !!x);
    pairs.push({
      payFixed: sides.find(s => s.rateType === RateType.BUY_FIXED),
      receiveFixed: sides.find(s => s.rateType === RateType.BUY_FLOATING),
    });
  }
  return pairs;
}

/** LP pool pricing and utilization (Views.viewMarketPoolState). */
export async function getPoolState(client: Client, opts: ChainOption & { marketId: string }): Promise<MarketPoolState> {
  const { views } = getKairosContracts(resolveChainId(client, opts.chainId));
  return readContract(client, {
    ...views,
    functionName: "viewMarketPoolState",
    args: [toBytes32(opts.marketId, "marketId")],
  });
}

/** Annual protocol fee rate (WAD) charged upfront on notional by buySwap. */
export async function getProtocolFeeRate(client: Client, opts: ChainOption = {}): Promise<bigint> {
  const { admin } = getKairosContracts(resolveChainId(client, opts.chainId));
  return readContract(client, { ...admin, functionName: "getProtocolFeeRate" });
}

/**
 * Current floating (reference) rate of a market, averaged over `windowSeconds`
 * (Views.viewCurrentReferenceRate). `null` when the oracle reports the reading invalid: a
 * rate can legitimately be 0 or negative, so there is no numeric sentinel.
 */
export async function getReferenceRate(
  client: Client,
  opts: ChainOption & { marketId: string; windowSeconds?: number },
): Promise<bigint | null> {
  const { views } = getKairosContracts(resolveChainId(client, opts.chainId));
  const [rate, isValid] = await readContract(client, {
    ...views,
    functionName: "viewCurrentReferenceRate",
    args: [toBytes32(opts.marketId, "marketId"), BigInt(opts.windowSeconds ?? 15 * 60)],
  });
  return isValid ? rate : null;
}

/** The base-rate (fixed-leg) quote for a market, WAD (Views.getBaseRate). */
export async function getBaseRate(client: Client, opts: ChainOption & { marketId: string }): Promise<bigint> {
  const { views } = getKairosContracts(resolveChainId(client, opts.chainId));
  return readContract(client, { ...views, functionName: "getBaseRate", args: [toBytes32(opts.marketId, "marketId")] });
}

/** An oracle's human-readable description, e.g. "Aave V3 USDC variable borrow". */
export async function getOracleDescription(client: Client, opts: { oracle: Hex }): Promise<string> {
  return readContract(client, { address: opts.oracle, abi: rateOracleAbi, functionName: "description" });
}
