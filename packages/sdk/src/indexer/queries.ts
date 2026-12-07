import type { Address, Hex } from "viem";
import { indexerChainName, isSupportedChainId } from "../chains";
import type { SupportedChainId } from "../chains";
import { IndexerError, SWAP_STATUSES, WRAP_STATUSES } from "./types";
import type {
  IndexedSwap,
  IndexerTransport,
  Liquidation,
  LpEvent,
  MarketDailyMetrics,
  PageInfo,
  RawRow,
  SwapStatus,
  SwapsPage,
  TokenPrices,
  WrapStatus,
  WrappedPosition,
} from "./types";

/*
 * Query construction
 * ------------------
 * Filter values are written as GraphQL literals, not variables: Ponder generates the input
 * type names (`swapsFilter`, ...) and they could not be confirmed against a live schema, so
 * a variable declaration could silently mismatch. Safety comes instead from (1) validating
 * every hex/enum/number input before use and (2) serialising every string with
 * JSON.stringify — a JSON string is a valid GraphQL string literal, so no input can break out
 * of its quotes. Field names and entity names are constants, never caller input.
 *
 * The indexer stores addresses and ids as lowercase text and filters by exact match, so every
 * address / marketId / swapId input is lowercased: a checksummed address would match nothing.
 */

/** Ponder's maximum page size. */
export const INDEXER_PAGE_SIZE = 1000;
/** Default page cap for cursor walks (100 × 1000 rows). Hitting it throws `IndexerError` "pagination-cap". */
export const DEFAULT_MAX_PAGES = 100;

// ─── Literal serialisation ──────────────────────────────────────────────────

type GqlInput = string | number | boolean | readonly GqlInput[] | { readonly [key: string]: GqlInput | undefined };

const GQL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Serialise a value as a GraphQL input literal. Strings go through JSON.stringify; object keys must be plain names. */
export function gqlLiteral(value: GqlInput): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`Cannot serialise non-finite number ${value}`);
    return String(value);
  }
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${(value as readonly GqlInput[]).map(gqlLiteral).join(", ")}]`;
  const parts: string[] = [];
  for (const [key, v] of Object.entries(value as { readonly [key: string]: GqlInput | undefined })) {
    if (v === undefined) continue;
    if (!GQL_NAME.test(key)) throw new TypeError(`Invalid GraphQL field name: ${key}`);
    parts.push(`${key}: ${gqlLiteral(v)}`);
  }
  return `{ ${parts.join(", ")} }`;
}

interface ConnectionArgs {
  where: Record<string, GqlInput | undefined>;
  orderBy?: string;
  orderDirection?: "asc" | "desc";
  limit?: number;
  after?: string | null;
}

/** `{ entity(args) { items { fields } pageInfo { … } totalCount } }` with every argument serialised as a literal. */
function connectionQuery(entity: string, args: ConnectionArgs, fields: readonly string[]): string {
  const parts = [`where: ${gqlLiteral(args.where)}`];
  if (args.orderBy) parts.push(`orderBy: ${gqlLiteral(args.orderBy)}`);
  if (args.orderDirection) parts.push(`orderDirection: ${gqlLiteral(args.orderDirection)}`);
  if (args.limit !== undefined) parts.push(`limit: ${gqlLiteral(args.limit)}`);
  if (args.after) parts.push(`after: ${gqlLiteral(args.after)}`);
  return `query { ${entity}(${parts.join(", ")}) { items { ${fields.join(" ")} } pageInfo { hasNextPage endCursor } totalCount } }`;
}

interface Connection {
  items: RawRow[];
  pageInfo: PageInfo;
  totalCount: number;
}

async function runConnection(
  transport: IndexerTransport,
  entity: string,
  args: ConnectionArgs,
  fields: readonly string[],
): Promise<Connection> {
  const data = await transport.query<Record<string, Connection | null | undefined>>(connectionQuery(entity, args, fields));
  const conn = data[entity];
  if (!conn || !Array.isArray(conn.items)) {
    throw new IndexerError(`Indexer response is missing ${entity}.items`, { kind: "invalid-response" });
  }
  return conn;
}

// ─── Input validation ───────────────────────────────────────────────────────

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

function chainOf(chainId: SupportedChainId): string {
  if (!isSupportedChainId(chainId)) throw new TypeError(`Unsupported chainId ${String(chainId)}`);
  return indexerChainName(chainId);
}

function address(value: string, name: string): Address {
  if (!ADDRESS_RE.test(value)) throw new TypeError(`${name} must be a 20-byte hex address, got ${JSON.stringify(value)}`);
  return value.toLowerCase() as Address;
}

function bytes32(value: string, name: string): Hex {
  if (!BYTES32_RE.test(value)) throw new TypeError(`${name} must be a 32-byte hex id, got ${JSON.stringify(value)}`);
  return value.toLowerCase() as Hex;
}

function oneOf<T extends string>(value: T, allowed: readonly T[], name: string): T {
  if (!allowed.includes(value)) throw new TypeError(`${name} must be one of ${allowed.join(", ")}, got ${JSON.stringify(value)}`);
  return value;
}

function nonNegativeInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a non-negative integer, got ${value}`);
  return value;
}

function pageLimit(value: number | undefined, fallback: number): number {
  const limit = value ?? fallback;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > INDEXER_PAGE_SIZE) {
    throw new TypeError(`limit must be an integer in 1..${INDEXER_PAGE_SIZE}, got ${limit}`);
  }
  return limit;
}

/** Single value → `field`, list → `field_in`. */
function eqOrIn<T extends string>(field: string, value: T | readonly T[] | undefined): Record<string, GqlInput | undefined> {
  if (value === undefined) return {};
  return typeof value === "string" ? { [field]: value } : { [`${field}_in`]: [...value] };
}

// ─── Optional columns & pagination ──────────────────────────────────────────

const UNKNOWN_FIELD_PATTERNS = [
  /Cannot query field "([A-Za-z_][A-Za-z0-9_]*)"/gi,
  /Unknown field "([A-Za-z_][A-Za-z0-9_]*)"/gi,
  /Field "([A-Za-z_][A-Za-z0-9_]*)" is not defined/gi,
];

/**
 * Field names a deployed indexer rejected as unknown. Only GraphQL validation errors qualify;
 * HTTP, network and timeout failures return nothing so callers rethrow them — a legacy-schema
 * fallback must never turn a transient failure into a silently different result.
 */
export function unknownFieldsOf(error: unknown): string[] {
  if (!(error instanceof IndexerError) || error.kind !== "graphql") return [];
  const names = new Set<string>();
  for (const message of error.graphqlErrors) {
    for (const pattern of UNKNOWN_FIELD_PATTERNS) {
      for (const match of message.matchAll(pattern)) if (match[1]) names.add(match[1]);
    }
  }
  return [...names];
}

/**
 * Run `run(optionalFieldsStillAccepted)`, dropping every optional column the indexer rejects
 * and retrying. Each retry strictly shrinks the set, so this terminates; the reduced set is
 * kept for later pages of the same walk.
 */
function optionalFieldRunner(optional: readonly string[]) {
  let remaining = [...optional];
  return async <T>(run: (fields: readonly string[]) => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await run(remaining);
      } catch (e) {
        const rejected = unknownFieldsOf(e).filter(f => remaining.includes(f));
        if (rejected.length === 0) throw e;
        remaining = remaining.filter(f => !rejected.includes(f));
      }
    }
  };
}

/** Follow `pageInfo.endCursor` until exhausted. Throws at `maxPages` rather than return a partial set as if complete. */
async function walkPages(
  label: string,
  maxPages: number,
  fetchPage: (after: string | null) => Promise<Connection>,
): Promise<RawRow[]> {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) throw new TypeError(`maxPages must be a positive integer, got ${maxPages}`);
  const rows: RawRow[] = [];
  let after: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const conn = await fetchPage(after);
    rows.push(...conn.items);
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) return rows;
    after = conn.pageInfo.endCursor;
  }
  throw new IndexerError(`${label}: pagination exceeded the ${maxPages}-page cap (${maxPages * INDEXER_PAGE_SIZE} rows)`, {
    kind: "pagination-cap",
  });
}

// ─── Row parsing ────────────────────────────────────────────────────────────

const INT_STRING = /^-?\d+$/;

function invalid(field: string, value: unknown): IndexerError {
  return new IndexerError(`Indexer row has invalid ${field}: ${JSON.stringify(value)}`, { kind: "invalid-response" });
}

/** Absent, null and "" are "unknown" — never 0. */
function isMissing(value: unknown): value is null | undefined | "" {
  return value === null || value === undefined || value === "";
}

function bigOrNull(row: RawRow, field: string): bigint | null {
  const v = row[field];
  if (isMissing(v)) return null;
  if (typeof v === "string" && INT_STRING.test(v)) return BigInt(v);
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  throw invalid(field, v);
}

function big(row: RawRow, field: string): bigint {
  const v = bigOrNull(row, field);
  if (v === null) throw invalid(field, row[field]);
  return v;
}

function numOrNull(row: RawRow, field: string): number | null {
  const v = row[field];
  if (isMissing(v)) return null;
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  if (!Number.isFinite(n)) throw invalid(field, v);
  return n;
}

function num(row: RawRow, field: string): number {
  const v = numOrNull(row, field);
  if (v === null) throw invalid(field, row[field]);
  return v;
}

function strOrNull(row: RawRow, field: string): string | null {
  const v = row[field];
  if (isMissing(v)) return null;
  if (typeof v !== "string") throw invalid(field, v);
  return v;
}

function str(row: RawRow, field: string): string {
  const v = strOrNull(row, field);
  if (v === null) throw invalid(field, row[field]);
  return v;
}

/** Hex columns, lowercased so they compare equal to SDK inputs. */
function hex<T extends Hex>(row: RawRow, field: string): T {
  return str(row, field).toLowerCase() as T;
}

function hexOrNull<T extends Hex>(row: RawRow, field: string): T | null {
  return (strOrNull(row, field)?.toLowerCase() as T | undefined) ?? null;
}

function bool(row: RawRow, field: string): boolean {
  const v = row[field];
  if (typeof v !== "boolean") throw invalid(field, v);
  return v;
}

// ─── Swaps ──────────────────────────────────────────────────────────────────

const SWAP_FIELDS = [
  "id", "swapId", "chain", "marketId", "token", "buyer", "caller",
  "notionalAmount", "buyerCollateral", "poolCollateralBacking",
  "swapRate", "baseRate", "entryTimestamp", "entryFloatingIndex",
  "utilFee", "riskPremium", "swapTerm", "rateType", "protocolFee", "liquidationBounty",
  "status", "closureType",
  "buyerCollateralReleased", "lpCollateralReleased", "amountSettled",
  "totalPaymentsMade", "netRecipient", "floatingPayment", "fixedPayment",
  "earlyExitFee", "floatingRate", "netSettlement", "closedTimestamp",
  "createdBlockNumber", "createdTimestamp",
] as const;

/**
 * Columns that postdate some deployed indexers. Each is requested opportunistically and
 * dropped (→ null, or `buyer` for originalBuyer) only if the indexer rejects it as unknown.
 */
const OPTIONAL_SWAP_FIELDS = ["createdTxHash", "originalBuyer", "liquidatorReward", "closedBlockNumber", "closeSharePrice"];

export function parseSwap(row: RawRow, chainId: SupportedChainId): IndexedSwap {
  const buyer = hex<Address>(row, "buyer");
  return {
    id: str(row, "id"),
    swapId: hex(row, "swapId"),
    chainId,
    chain: str(row, "chain"),
    marketId: hex(row, "marketId"),
    token: hex(row, "token"),
    buyer,
    originalBuyer: hexOrNull<Address>(row, "originalBuyer") ?? buyer,
    caller: hex(row, "caller"),
    notionalAmount: big(row, "notionalAmount"),
    buyerCollateral: big(row, "buyerCollateral"),
    poolCollateralBacking: big(row, "poolCollateralBacking"),
    swapRate: big(row, "swapRate"),
    baseRate: big(row, "baseRate"),
    entryTimestamp: num(row, "entryTimestamp"),
    entryFloatingIndex: big(row, "entryFloatingIndex"),
    utilFee: big(row, "utilFee"),
    riskPremium: big(row, "riskPremium"),
    swapTerm: num(row, "swapTerm"),
    rateType: num(row, "rateType"),
    protocolFee: big(row, "protocolFee"),
    liquidationBounty: big(row, "liquidationBounty"),
    createdBlockNumber: big(row, "createdBlockNumber"),
    createdTimestamp: num(row, "createdTimestamp"),
    createdTxHash: hexOrNull(row, "createdTxHash"),
    status: str(row, "status") as SwapStatus,
    closureType: numOrNull(row, "closureType"),
    buyerCollateralReleased: bigOrNull(row, "buyerCollateralReleased"),
    lpCollateralReleased: bigOrNull(row, "lpCollateralReleased"),
    amountSettled: bigOrNull(row, "amountSettled"),
    totalPaymentsMade: bigOrNull(row, "totalPaymentsMade"),
    netRecipient: numOrNull(row, "netRecipient"),
    floatingPayment: bigOrNull(row, "floatingPayment"),
    fixedPayment: bigOrNull(row, "fixedPayment"),
    earlyExitFee: bigOrNull(row, "earlyExitFee"),
    floatingRate: bigOrNull(row, "floatingRate"),
    netSettlement: bigOrNull(row, "netSettlement"),
    liquidatorReward: bigOrNull(row, "liquidatorReward"),
    closedBlockNumber: bigOrNull(row, "closedBlockNumber"),
    closedTimestamp: numOrNull(row, "closedTimestamp"),
    closeSharePrice: bigOrNull(row, "closeSharePrice"),
  };
}

export interface SwapFilter {
  chainId: SupportedChainId;
  /** Current owner (`buyer`). A wrapped swap's owner is the wrapper contract — see `getWrappedPositions`. */
  owner?: string;
  /** Address that opened the swap, regardless of later transfers. Requires an indexer with the column. */
  originalBuyer?: string;
  /** One status, or a list (an empty list matches nothing). */
  status?: SwapStatus | readonly SwapStatus[];
  /** Restrict to these markets. An empty list matches nothing (no request is made). */
  marketIds?: readonly string[];
  /** Restrict to these swaps. An empty list matches nothing (no request is made). */
  swapIds?: readonly string[];
}

function swapWhere(filter: SwapFilter): Record<string, GqlInput | undefined> | null {
  if (filter.marketIds?.length === 0 || filter.swapIds?.length === 0) return null;
  if (Array.isArray(filter.status) && filter.status.length === 0) return null;
  const status = filter.status === undefined
    ? undefined
    : typeof filter.status === "string"
      ? oneOf(filter.status, SWAP_STATUSES, "status")
      : filter.status.map(s => oneOf(s, SWAP_STATUSES, "status"));
  return {
    chain: chainOf(filter.chainId),
    buyer: filter.owner === undefined ? undefined : address(filter.owner, "owner"),
    originalBuyer: filter.originalBuyer === undefined ? undefined : address(filter.originalBuyer, "originalBuyer"),
    ...eqOrIn("status", status),
    marketId_in: filter.marketIds?.map(id => bytes32(id, "marketId")),
    swapId_in: filter.swapIds?.map(id => bytes32(id, "swapId")),
  };
}

function swapPageFetcher(transport: IndexerTransport, where: Record<string, GqlInput | undefined>, limit: number) {
  const withOptional = optionalFieldRunner(OPTIONAL_SWAP_FIELDS);
  return (after: string | null) =>
    withOptional(optional =>
      runConnection(
        transport,
        "swapss",
        { where, orderBy: "createdTimestamp", orderDirection: "desc", limit, after },
        [...SWAP_FIELDS, ...optional],
      ),
    );
}

const EMPTY_PAGE_INFO: PageInfo = { hasNextPage: false, endCursor: null };

/**
 * One page of swaps, newest first (by `createdTimestamp`). `limit` defaults to 100 (max 1000);
 * pass `pageInfo.endCursor` back as `after` for the next page, or use `getAllSwaps`.
 */
export async function getSwaps(
  transport: IndexerTransport,
  params: SwapFilter & { limit?: number; after?: string | null },
): Promise<SwapsPage> {
  const where = swapWhere(params);
  const limit = pageLimit(params.limit, 100);
  if (!where) return { items: [], totalCount: 0, pageInfo: EMPTY_PAGE_INFO };
  const conn = await swapPageFetcher(transport, where, limit)(params.after ?? null);
  return {
    items: conn.items.map(row => parseSwap(row, params.chainId)),
    totalCount: conn.totalCount,
    pageInfo: conn.pageInfo ?? EMPTY_PAGE_INFO,
  };
}

/** Every swap matching `filter`, newest first, walking 1000-row pages. Throws past `maxPages` (default 100). */
export async function getAllSwaps(
  transport: IndexerTransport,
  params: SwapFilter & { maxPages?: number },
): Promise<IndexedSwap[]> {
  const where = swapWhere(params);
  if (!where) return [];
  const rows = await walkPages("getAllSwaps", params.maxPages ?? DEFAULT_MAX_PAGES, swapPageFetcher(transport, where, INDEXER_PAGE_SIZE));
  return rows.map(row => parseSwap(row, params.chainId));
}

/** A single swap by id, or null when the indexer has not seen it. */
export async function getSwap(
  transport: IndexerTransport,
  params: { chainId: SupportedChainId; swapId: string },
): Promise<IndexedSwap | null> {
  const where = { chain: chainOf(params.chainId), swapId: bytes32(params.swapId, "swapId") };
  const conn = await swapPageFetcher(transport, where, 1)(null);
  const row = conn.items[0];
  return row ? parseSwap(row, params.chainId) : null;
}

// ─── LP events ──────────────────────────────────────────────────────────────

const LP_COMMON_FIELDS = ["id", "chain", "marketId", "token", "onBehalfOf", "caller", "amount", "sharePrice", "blockNumber", "timestamp"];

function parseLpCommon(row: RawRow) {
  return {
    id: str(row, "id"),
    chain: str(row, "chain"),
    marketId: hex<Hex>(row, "marketId"),
    token: hex<Address>(row, "token"),
    onBehalfOf: hex<Address>(row, "onBehalfOf"),
    caller: hex<Address>(row, "caller"),
    amount: big(row, "amount"),
    sharePrice: big(row, "sharePrice"),
    blockNumber: big(row, "blockNumber"),
    timestamp: num(row, "timestamp"),
    txHash: hexOrNull<Hex>(row, "txHash"),
  };
}

const newestFirst = (a: { timestamp: number; blockNumber: bigint; id: string }, b: typeof a): number =>
  b.timestamp - a.timestamp || (b.blockNumber > a.blockNumber ? 1 : b.blockNumber < a.blockNumber ? -1 : 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/**
 * LP supplies and withdrawals, merged and sorted newest first. Both streams are fully
 * paginated (a truncated stream would skew any P&L summed from it). `account` filters on
 * `onBehalfOf`, the LP credited — not the caller.
 */
export async function getLpEvents(
  transport: IndexerTransport,
  params: { chainId: SupportedChainId; account?: string; marketId?: string; maxPages?: number },
): Promise<LpEvent[]> {
  const where = {
    chain: chainOf(params.chainId),
    onBehalfOf: params.account === undefined ? undefined : address(params.account, "account"),
    marketId: params.marketId === undefined ? undefined : bytes32(params.marketId, "marketId"),
  };
  const maxPages = params.maxPages ?? DEFAULT_MAX_PAGES;
  const stream = (entity: string, sharesField: string) => {
    const withOptional = optionalFieldRunner(["txHash"]);
    return walkPages(`getLpEvents(${entity})`, maxPages, after =>
      withOptional(optional =>
        runConnection(
          transport,
          entity,
          { where, orderBy: "timestamp", orderDirection: "desc", limit: INDEXER_PAGE_SIZE, after },
          [...LP_COMMON_FIELDS, sharesField, ...optional],
        ),
      ),
    );
  };
  const [supplies, withdrawals] = await Promise.all([
    stream("collateralSupplieds", "sharesMinted"),
    stream("collateralTokenWithdrawns", "sharesRedeemed"),
  ]);
  const events: LpEvent[] = [
    ...supplies.map(row => ({ ...parseLpCommon(row), type: "supply" as const, sharesMinted: big(row, "sharesMinted") })),
    ...withdrawals.map(row => ({ ...parseLpCommon(row), type: "withdraw" as const, sharesRedeemed: big(row, "sharesRedeemed") })),
  ];
  return events.sort(newestFirst);
}

// ─── Liquidations ───────────────────────────────────────────────────────────

const LIQUIDATION_FIELDS = [
  "id", "chain", "marketId", "swapId", "liquidatedParty", "buyerLiquidated",
  "poolLiquidated", "collateralTransferred", "liquidator", "blockNumber", "timestamp",
];

/** Liquidations newest first, fully paginated. `account` filters on `liquidatedParty`. */
export async function getLiquidations(
  transport: IndexerTransport,
  params: { chainId: SupportedChainId; marketId?: string; account?: string; swapId?: string; maxPages?: number },
): Promise<Liquidation[]> {
  const where = {
    chain: chainOf(params.chainId),
    marketId: params.marketId === undefined ? undefined : bytes32(params.marketId, "marketId"),
    liquidatedParty: params.account === undefined ? undefined : address(params.account, "account"),
    swapId: params.swapId === undefined ? undefined : bytes32(params.swapId, "swapId"),
  };
  const withOptional = optionalFieldRunner(["token", "sharePrice"]);
  const rows = await walkPages("getLiquidations", params.maxPages ?? DEFAULT_MAX_PAGES, after =>
    withOptional(optional =>
      runConnection(
        transport,
        "swapLiquidateds",
        { where, orderBy: "timestamp", orderDirection: "desc", limit: INDEXER_PAGE_SIZE, after },
        [...LIQUIDATION_FIELDS, ...optional],
      ),
    ),
  );
  return rows.map(row => ({
    id: str(row, "id"),
    chain: str(row, "chain"),
    marketId: hex<Hex>(row, "marketId"),
    swapId: hex<Hex>(row, "swapId"),
    token: hexOrNull<Address>(row, "token"),
    liquidatedParty: hex<Address>(row, "liquidatedParty"),
    buyerLiquidated: bool(row, "buyerLiquidated"),
    poolLiquidated: bool(row, "poolLiquidated"),
    collateralTransferred: big(row, "collateralTransferred"),
    liquidator: hex<Address>(row, "liquidator"),
    blockNumber: big(row, "blockNumber"),
    timestamp: num(row, "timestamp"),
    sharePrice: bigOrNull(row, "sharePrice"),
  }));
}

// ─── Market daily metrics ───────────────────────────────────────────────────

const DAILY_FIELDS = [
  "id", "chain", "marketId", "dayTimestamp", "swapsOpened", "earlyExitsCount", "liquidationsCount",
  "volumeOpened", "volumeOpenedUsd", "weightedVolumeOpenedUsd", "liquidationVolumeUsd",
  "sharePrice", "mintPrice", "burnPrice", "vestingOutstanding",
];

const OPTIONAL_DAILY_FIELDS = [
  "weightedVolumeOpened", "liquidationVolume", "settlementsCount", "uniqueBuyers",
  "utilFeeAccrued", "riskPremiumAccrued", "ratePnlAccrued", "earlyExitFeeAccrued",
  "utilFeeAccruedUsd", "riskPremiumAccruedUsd", "ratePnlAccruedUsd", "earlyExitFeeAccruedUsd",
  "decimals", "lastUpdatedTimestamp", "poolTotalCollateral", "poolTotalCollateralUsd", "utilization",
];

/**
 * Per-market daily rows, oldest first. `fromTimestamp` / `toTimestamp` (unix seconds,
 * inclusive) bound `dayTimestamp`, the UTC midnight of each day. Days without activity have
 * no row. Rows are returned as stored — filter `sharePrice !== null` for a price series.
 */
export async function getMarketDailyMetrics(
  transport: IndexerTransport,
  params: {
    chainId: SupportedChainId;
    marketIds?: readonly string[];
    fromTimestamp?: number;
    toTimestamp?: number;
    maxPages?: number;
  },
): Promise<MarketDailyMetrics[]> {
  if (params.marketIds?.length === 0) return [];
  const where = {
    chain: chainOf(params.chainId),
    marketId_in: params.marketIds?.map(id => bytes32(id, "marketId")),
    dayTimestamp_gte: params.fromTimestamp === undefined ? undefined : nonNegativeInt(params.fromTimestamp, "fromTimestamp"),
    dayTimestamp_lte: params.toTimestamp === undefined ? undefined : nonNegativeInt(params.toTimestamp, "toTimestamp"),
  };
  const withOptional = optionalFieldRunner(OPTIONAL_DAILY_FIELDS);
  const rows = await walkPages("getMarketDailyMetrics", params.maxPages ?? DEFAULT_MAX_PAGES, after =>
    withOptional(optional =>
      runConnection(
        transport,
        "marketMetricsDailys",
        { where, orderBy: "dayTimestamp", orderDirection: "asc", limit: INDEXER_PAGE_SIZE, after },
        [...DAILY_FIELDS, ...optional],
      ),
    ),
  );
  return rows.map(row => ({
    id: str(row, "id"),
    chain: str(row, "chain"),
    marketId: hex<Hex>(row, "marketId"),
    dayTimestamp: num(row, "dayTimestamp"),
    swapsOpened: num(row, "swapsOpened"),
    volumeOpened: big(row, "volumeOpened"),
    volumeOpenedUsd: num(row, "volumeOpenedUsd"),
    weightedVolumeOpened: bigOrNull(row, "weightedVolumeOpened"),
    weightedVolumeOpenedUsd: num(row, "weightedVolumeOpenedUsd"),
    earlyExitsCount: num(row, "earlyExitsCount"),
    liquidationsCount: num(row, "liquidationsCount"),
    liquidationVolume: bigOrNull(row, "liquidationVolume"),
    liquidationVolumeUsd: num(row, "liquidationVolumeUsd"),
    settlementsCount: numOrNull(row, "settlementsCount"),
    uniqueBuyers: numOrNull(row, "uniqueBuyers"),
    utilFeeAccrued: bigOrNull(row, "utilFeeAccrued"),
    riskPremiumAccrued: bigOrNull(row, "riskPremiumAccrued"),
    ratePnlAccrued: bigOrNull(row, "ratePnlAccrued"),
    earlyExitFeeAccrued: bigOrNull(row, "earlyExitFeeAccrued"),
    utilFeeAccruedUsd: numOrNull(row, "utilFeeAccruedUsd"),
    riskPremiumAccruedUsd: numOrNull(row, "riskPremiumAccruedUsd"),
    ratePnlAccruedUsd: numOrNull(row, "ratePnlAccruedUsd"),
    earlyExitFeeAccruedUsd: numOrNull(row, "earlyExitFeeAccruedUsd"),
    decimals: numOrNull(row, "decimals"),
    lastUpdatedTimestamp: numOrNull(row, "lastUpdatedTimestamp"),
    sharePrice: bigOrNull(row, "sharePrice"),
    mintPrice: bigOrNull(row, "mintPrice"),
    burnPrice: bigOrNull(row, "burnPrice"),
    vestingOutstanding: bigOrNull(row, "vestingOutstanding"),
    poolTotalCollateral: bigOrNull(row, "poolTotalCollateral"),
    poolTotalCollateralUsd: numOrNull(row, "poolTotalCollateralUsd"),
    utilization: numOrNull(row, "utilization"),
  }));
}

// ─── Token prices ───────────────────────────────────────────────────────────

/**
 * Latest USD price of every token the indexer has priced on the chain, keyed by LOWERCASE
 * address (`tokenPriceSnapshot` holds one row per token, upserted on swap events from
 * DeFiLlama with a 5-minute cache). Tokens never snapshotted are absent; tokens DeFiLlama
 * could not price (stored as 0) come back with `priceUsd: null`.
 */
export async function getTokenPrices(
  transport: IndexerTransport,
  params: { chainId: SupportedChainId; maxPages?: number },
): Promise<TokenPrices> {
  const where = { chain: chainOf(params.chainId) };
  const rows = await walkPages("getTokenPrices", params.maxPages ?? DEFAULT_MAX_PAGES, after =>
    runConnection(transport, "tokenPriceSnapshots", { where, limit: INDEXER_PAGE_SIZE, after }, ["token", "priceUsd", "timestamp"]),
  );
  const prices: TokenPrices = {};
  for (const row of rows) {
    const price = num(row, "priceUsd");
    prices[str(row, "token").toLowerCase()] = { priceUsd: price > 0 ? price : null, timestamp: num(row, "timestamp") };
  }
  return prices;
}

// ─── Wrapped positions ──────────────────────────────────────────────────────

const WRAPPED_FIELDS = [
  "id", "chain", "tokenId", "swapId", "currentOwner", "status", "settled", "settledAmount",
  "wrappedAt", "closedAt", "blockNumber", "timestamp",
];

/**
 * SwapPositionWrapper NFTs whose holder is `owner`, newest wrap first. While wrapped, a swap's
 * `buyer` is the wrapper contract, so this is how to find a user's wrapped swaps; join on
 * `swapId` with `getAllSwaps({ swapIds })` for the swap data. Defaults to `status: "active"`
 * (currently held). An indexer that predates the table yields `[]`.
 */
export async function getWrappedPositions(
  transport: IndexerTransport,
  params: { chainId: SupportedChainId; owner: string; status?: WrapStatus | readonly WrapStatus[]; maxPages?: number },
): Promise<WrappedPosition[]> {
  const status = params.status ?? "active";
  const where = {
    chain: chainOf(params.chainId),
    currentOwner: address(params.owner, "owner"),
    ...eqOrIn("status", typeof status === "string" ? oneOf(status, WRAP_STATUSES, "status") : status.map(s => oneOf(s, WRAP_STATUSES, "status"))),
  };
  if (Array.isArray(status) && status.length === 0) return [];
  let rows: RawRow[];
  try {
    rows = await walkPages("getWrappedPositions", params.maxPages ?? DEFAULT_MAX_PAGES, after =>
      runConnection(
        transport,
        "wrappedPositions",
        { where, orderBy: "wrappedAt", orderDirection: "desc", limit: INDEXER_PAGE_SIZE, after },
        WRAPPED_FIELDS,
      ),
    );
  } catch (e) {
    if (unknownFieldsOf(e).includes("wrappedPositions")) return [];
    throw e;
  }
  return rows.map(row => ({
    id: str(row, "id"),
    chain: str(row, "chain"),
    tokenId: big(row, "tokenId"),
    swapId: hex<Hex>(row, "swapId"),
    currentOwner: hex<Address>(row, "currentOwner"),
    status: str(row, "status") as WrapStatus,
    settled: bool(row, "settled"),
    settledAmount: bigOrNull(row, "settledAmount"),
    wrappedAt: num(row, "wrappedAt"),
    closedAt: numOrNull(row, "closedAt"),
    blockNumber: big(row, "blockNumber"),
    timestamp: num(row, "timestamp"),
  }));
}
