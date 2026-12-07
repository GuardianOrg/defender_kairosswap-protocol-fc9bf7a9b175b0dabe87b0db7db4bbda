import type { Address, Hex } from "viem";
import type { SupportedChainId } from "../chains";

/**
 * Shapes returned by the Kairos indexer (a Ponder GraphQL service).
 *
 * Units: token amounts are bigints in the swap token's own decimals; rates, fees and share
 * prices are WAD bigints (1e18 = 100% APR / 1.0); floating indices are RAY; timestamps are
 * unix SECONDS as `number`; `*Usd` columns are floats priced by the indexer at event time.
 *
 * `null` always means "not known", never zero: closure fields are null until a swap closes,
 * and columns a deployed indexer predates come back null too. Rates are signed, so 0 is a
 * real value and is never used as a placeholder.
 */

// ─── Transport / errors ─────────────────────────────────────────────────────

/** Minimal GraphQL transport the query functions run on. `createIndexerClient` returns one. */
export interface IndexerTransport {
  /** GraphQL endpoint this transport POSTs to. */
  readonly url: string;
  /** POST `{ query, variables }` and return `data`. Throws `IndexerError` on any failure. */
  query<T>(query: string, variables?: Record<string, unknown>, options?: IndexerQueryOptions): Promise<T>;
}

export interface IndexerQueryOptions {
  /** Abort the request early (e.g. react-query's `signal`). Surfaces as `IndexerError` kind "aborted". */
  signal?: AbortSignal;
}

/**
 * - `http`: non-2xx response without a GraphQL error body (`status` set).
 * - `graphql`: the server answered with `errors` (`status` set; may be 200 or 4xx).
 * - `timeout` / `aborted`: the request was cut off by the client timeout / the caller's signal.
 * - `network`: fetch itself rejected (DNS, TLS, CORS, connection reset...).
 * - `invalid-response`: body was not JSON, had no `data`, or a required column was missing/malformed.
 * - `pagination-cap`: a cursor walk hit its page cap; thrown instead of returning a partial set.
 */
export type IndexerErrorKind = "http" | "graphql" | "timeout" | "aborted" | "network" | "invalid-response" | "pagination-cap";

export class IndexerError extends Error {
  override readonly name = "IndexerError";
  readonly kind: IndexerErrorKind;
  /** HTTP status, when a response was received. */
  readonly status: number | undefined;
  /** Every GraphQL error message the server returned (`kind === "graphql"`). */
  readonly graphqlErrors: readonly string[];

  constructor(
    message: string,
    opts: { kind: IndexerErrorKind; status?: number; graphqlErrors?: readonly string[]; cause?: unknown },
  ) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.kind = opts.kind;
    this.status = opts.status;
    this.graphqlErrors = opts.graphqlErrors ?? [];
  }
}

export interface PageInfo {
  hasNextPage: boolean;
  /** Opaque cursor; pass as `after` to fetch the next page. */
  endCursor: string | null;
}

// ─── Swaps ──────────────────────────────────────────────────────────────────

/** Indexer swap lifecycle state. "open" includes swaps that matured but have not been settled yet. */
export type SwapStatus = "open" | "expired" | "earlyExit" | "liquidated";
export const SWAP_STATUSES: readonly SwapStatus[] = ["open", "expired", "earlyExit", "liquidated"];

/** One row of the indexer's `swaps` table, parsed. Keyed by `swapId` (bytes32, lowercase). */
export interface IndexedSwap {
  /** Indexer primary key: `${chain}-${swapId}`. */
  id: string;
  swapId: Hex;
  chainId: SupportedChainId;
  /** Indexer chain name ("base", "mainnet", "sepolia"). */
  chain: string;
  marketId: Hex;
  /** Swap token. */
  token: Address;
  /**
   * CURRENT owner of the position. While a swap is wrapped as an NFT this is the
   * SwapPositionWrapper contract, not a user — see `getWrappedPositions`.
   */
  buyer: Address;
  /** Address that opened the position, immune to transfers. Falls back to `buyer` on indexers that predate the column. */
  originalBuyer: Address;
  /** msg.sender of buySwap (may differ from the buyer when bought on behalf). */
  caller: Address;
  notionalAmount: bigint;
  buyerCollateral: bigint;
  poolCollateralBacking: bigint;
  /** WAD, signed. */
  swapRate: bigint;
  /** WAD, signed. */
  baseRate: bigint;
  entryTimestamp: number;
  /** RAY. */
  entryFloatingIndex: bigint;
  /** WAD. */
  utilFee: bigint;
  /** WAD. */
  riskPremium: bigint;
  /** Seconds. */
  swapTerm: number;
  /** RateType: 0 = BUY_FIXED, 1 = BUY_FLOATING. */
  rateType: number;
  protocolFee: bigint;
  liquidationBounty: bigint;
  createdBlockNumber: bigint;
  createdTimestamp: number;
  /** Null on indexers that predate the column. */
  createdTxHash: Hex | null;
  status: SwapStatus;

  // Closure fields: null until SwapClosed is indexed. A real zero stays 0n.
  closureType: number | null;
  buyerCollateralReleased: bigint | null;
  lpCollateralReleased: bigint | null;
  amountSettled: bigint | null;
  totalPaymentsMade: bigint | null;
  /** NetRecipient: 0 = LP, 1 = buyer. */
  netRecipient: number | null;
  floatingPayment: bigint | null;
  fixedPayment: bigint | null;
  earlyExitFee: bigint | null;
  /** Realized floating rate over the swap's life, annualized WAD, signed. */
  floatingRate: bigint | null;
  /** Signed net settlement from the buyer's view: + pool→buyer, − buyer→pool. |netSettlement| == amountSettled. */
  netSettlement: bigint | null;
  /** Tokens paid to the liquidator (0n for non-liquidation closes). Null if open or the indexer predates the column. */
  liquidatorReward: bigint | null;
  closedBlockNumber: bigint | null;
  closedTimestamp: number | null;
  /** Pool share price (WAD) at close. Null if open or the indexer predates the column. */
  closeSharePrice: bigint | null;
}

/** A page of swaps, newest first. */
export interface SwapsPage {
  items: IndexedSwap[];
  /** Rows matching the filter across all pages. */
  totalCount: number;
  pageInfo: PageInfo;
}

// ─── LP events ──────────────────────────────────────────────────────────────

interface LpEventBase {
  id: string;
  chain: string;
  marketId: Hex;
  token: Address;
  /** LP account credited/debited. */
  onBehalfOf: Address;
  caller: Address;
  /** Collateral moved, token decimals. */
  amount: bigint;
  /** Pool share price at the event, WAD. */
  sharePrice: bigint;
  blockNumber: bigint;
  timestamp: number;
  /** Null on indexers that predate the column. */
  txHash: Hex | null;
}

export interface LpSupplyEvent extends LpEventBase {
  type: "supply";
  sharesMinted: bigint;
}

export interface LpWithdrawEvent extends LpEventBase {
  type: "withdraw";
  sharesRedeemed: bigint;
}

/** CollateralSupplied / CollateralTokenWithdrawn, merged. Discriminate on `type`. */
export type LpEvent = LpSupplyEvent | LpWithdrawEvent;

// ─── Liquidations ───────────────────────────────────────────────────────────

export interface Liquidation {
  id: string;
  chain: string;
  marketId: Hex;
  swapId: Hex;
  /** Swap token. Null on indexers that predate the column. */
  token: Address | null;
  /** The party whose collateral was seized (the buyer, or the pool side). */
  liquidatedParty: Address;
  buyerLiquidated: boolean;
  poolLiquidated: boolean;
  /** Token decimals. */
  collateralTransferred: bigint;
  liquidator: Address;
  blockNumber: bigint;
  timestamp: number;
  /** Pool share price right after the liquidation, WAD. Null when unreadable or the indexer predates the column. */
  sharePrice: bigint | null;
}

// ─── Market daily metrics ───────────────────────────────────────────────────

/**
 * One UTC day of a market (`marketMetricsDaily`). Flow columns sum the day's events;
 * snapshot columns (sharePrice … utilization) hold the day's last observation.
 * Columns marked "nullable" are null when unobserved that day or when the indexer predates them.
 */
export interface MarketDailyMetrics {
  id: string;
  chain: string;
  marketId: Hex;
  /** UTC midnight, unix seconds. */
  dayTimestamp: number;
  swapsOpened: number;
  /** Raw notional opened, token decimals. */
  volumeOpened: bigint;
  volumeOpenedUsd: number;
  /** Notional × swapTerm / year (nullable). */
  weightedVolumeOpened: bigint | null;
  weightedVolumeOpenedUsd: number;
  earlyExitsCount: number;
  liquidationsCount: number;
  liquidationVolume: bigint | null;
  liquidationVolumeUsd: number;
  /** Nullable. */
  settlementsCount: number | null;
  /** Nullable. */
  uniqueBuyers: number | null;
  /** Settlement return drivers, token decimals (nullable). `ratePnlAccrued` is signed. */
  utilFeeAccrued: bigint | null;
  riskPremiumAccrued: bigint | null;
  ratePnlAccrued: bigint | null;
  earlyExitFeeAccrued: bigint | null;
  utilFeeAccruedUsd: number | null;
  riskPremiumAccruedUsd: number | null;
  ratePnlAccruedUsd: number | null;
  earlyExitFeeAccruedUsd: number | null;
  /** Swap token decimals (nullable). */
  decimals: number | null;
  lastUpdatedTimestamp: number | null;
  /** Informational fair share price, WAD (nullable — e.g. a day with only swap opens). */
  sharePrice: bigint | null;
  /** Price supplyCollateral mints at, WAD (nullable). */
  mintPrice: bigint | null;
  /** Price withdrawCollateral burns at, WAD (nullable). */
  burnPrice: bigint | null;
  /** Settlement value still vesting, token decimals. 0n is a real observation; null = unreadable. */
  vestingOutstanding: bigint | null;
  /** pool.totalCollateral, token decimals (nullable). */
  poolTotalCollateral: bigint | null;
  poolTotalCollateralUsd: number | null;
  /** lockedCollateral / totalCollateral as a 0..1 float (nullable). */
  utilization: number | null;
}

// ─── Token prices ───────────────────────────────────────────────────────────

export interface TokenPrice {
  /**
   * DeFiLlama USD price. Null when the indexer could not price the token — it stores 0 for
   * that case, which the SDK does not pass through as a real price.
   */
  priceUsd: number | null;
  /** When the snapshot was taken (unix seconds). Refreshed only on swap events, so it can be stale. */
  timestamp: number;
}

/** Latest price per token, keyed by LOWERCASE token address. */
export type TokenPrices = Record<string, TokenPrice>;

// ─── Wrapped positions (SwapPositionWrapper NFTs) ───────────────────────────

/** "active": wrapped and held; "unwrapped": swap returned to the holder; "redeemed": NFT burned after settlement. */
export type WrapStatus = "active" | "unwrapped" | "redeemed";
export const WRAP_STATUSES: readonly WrapStatus[] = ["active", "unwrapped", "redeemed"];

export interface WrappedPosition {
  id: string;
  chain: string;
  /** ERC-721 token id. Monotonic, never reused. */
  tokenId: bigint;
  swapId: Hex;
  /**
   * Beneficial owner (NFT holder). Burn transfers are not indexed, so for "unwrapped" and
   * "redeemed" tokens this is the last holder.
   */
  currentOwner: Address;
  status: WrapStatus;
  /** PositionSettled fired: expiry proceeds credited and claimable via redeem(). */
  settled: boolean;
  /** Proceeds credited at settlement, token decimals. Null until settled. */
  settledAmount: bigint | null;
  wrappedAt: number;
  closedAt: number | null;
  /** Last state-change block / time. */
  blockNumber: bigint;
  timestamp: number;
}

// ─── Raw rows (as the GraphQL API returns them) ─────────────────────────────

/** bigint columns arrive as decimal strings; integers and floats as numbers. Optional columns may be absent. */
export type RawRow = Record<string, string | number | boolean | null | undefined>;
