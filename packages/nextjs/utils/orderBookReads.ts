/**
 * Reads of a rate order book that the browser and the server both make: the rate sources' ABIs, a series' resting
 * orders from the indexer (or, if it can't answer, the first view of them from the book itself), and the snapshot of
 * a book that the Predict cards quote from at once (app/api/predict/books), with the JSON codec that carries its
 * bigints. No React or Node APIs here.
 */
import type { Address, PublicClient } from "viem";
import { zeroAddress } from "viem";
import { base, sepolia } from "viem/chains";
import { CUMULATIVE_INDEX_ABI } from "~~/contracts/cumulativeIndexAbi";
import { FUNDING_RATE_ORDER_BOOK_ABI } from "~~/contracts/fundingRateOrderBookAbi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { INDEXER_URL } from "~~/utils/apiBase";
import type { BookProfile } from "~~/utils/orderBooks";
import {
  FUNDING_SCALE,
  HOUR,
  type Order,
  type Series,
  type SeriesSchedule,
  Side,
  YEAR,
  seriesExpiry,
} from "~~/utils/rateOrderBook";

/** An Aave index adapter names its pool and asset. */
export const AAVE_ADAPTER_ABI = [
  { type: "function", name: "aavePool", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "asset", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const AAVE_POOL_ABI = [
  {
    type: "function",
    name: "getReserveData",
    stateMutability: "view",
    inputs: [{ name: "asset", type: "address" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "configuration", type: "tuple", components: [{ name: "data", type: "uint256" }] },
          { name: "liquidityIndex", type: "uint128" },
          { name: "currentLiquidityRate", type: "uint128" },
          { name: "variableBorrowIndex", type: "uint128" },
          { name: "currentVariableBorrowRate", type: "uint128" },
          { name: "currentStableBorrowRate", type: "uint128" },
          { name: "lastUpdateTimestamp", type: "uint40" },
          { name: "id", type: "uint16" },
          { name: "aTokenAddress", type: "address" },
          { name: "stableDebtTokenAddress", type: "address" },
          { name: "variableDebtTokenAddress", type: "address" },
          { name: "interestRateStrategyAddress", type: "address" },
          { name: "accruedToTreasury", type: "uint128" },
          { name: "unbacked", type: "uint128" },
          { name: "isolationModeTotalDebt", type: "uint128" },
        ],
      },
    ],
  },
] as const;

/** A Compound index adapter names its Comet; Comet's borrow rate is per second at a utilization. */
export const COMPOUND_ADAPTER_ABI = [
  { type: "function", name: "comet", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const COMET_ABI = [
  { type: "function", name: "getUtilization", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "getBorrowRate",
    stateMutability: "view",
    inputs: [{ name: "utilization", type: "uint256" }],
    outputs: [{ type: "uint64" }],
  },
] as const;

export const FUNDING_SOURCE_ABI = [
  { type: "function", name: "latestFundingHour", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

const HOURS_PER_YEAR = YEAR / BigInt(HOUR);

/** Aave's variable borrow rate (RAY per year) as WAD per year. */
export const aaveRate = (currentVariableBorrowRate: bigint) => currentVariableBorrowRate / 10n ** 9n;
/** Comet's borrow rate (per second, WAD) per year. */
export const cometRate = (perSecond: bigint) => perSecond * YEAR;
/** The last reported hour's funding, annualized: the funding index's step into it (`before` to `last`). */
export const fundingRate = (before: bigint, last: bigint) => ((last - before) * HOURS_PER_YEAR) / FUNDING_SCALE;
/**
 * A cumulative index's growth since the book's latest checkpoint, annualized (WAD per year), for an index source
 * that publishes no rate (Sepolia's mock). Undefined until time has passed since the checkpoint.
 */
export const indexGrowthRate = (checkpointTime: number, checkpointIndex: bigint, time: number, index: bigint) =>
  time > checkpointTime && checkpointIndex > 0n
    ? ((index - checkpointIndex) * 10n ** 18n * YEAR) / (checkpointIndex * BigInt(time - checkpointTime))
    : undefined;

/** What the chain reads here need of a client: the browser's (wagmi) or the server's (viem). */
type Reader = Pick<PublicClient, "multicall">;

/** The indexer's page size (Ponder's most). A series holds a few dozen orders; more pages are read if it ever holds more. */
const INDEXER_PAGE = 1000;

type IndexedOrder = {
  orderId: string;
  owner: string;
  side: number;
  tick: number;
  goodTill: string;
  remaining: string;
  lossLo: string;
  lossHi: string;
};

/**
 * The chains the indexer records the books on, every book on each (packages/indexer/abis/RateOrderBookAbi.ts; a test in
 * utils/krystals/season1.test.ts holds the two in step). On any other (a local fork, whose books can sit at a real
 * chain's addresses) a book's orders come from the book itself, and its fills aren't shown.
 */
export const INDEXED_CHAIN_IDS: readonly number[] = [base.id, sepolia.id];

/** Longest the indexer may trail the chain (by its last block's time there) for its orders to stand as the book's. */
const INDEXER_MAX_LAG_S = 90;
/** Longest an indexer request may take before the caller falls back to the book itself. */
const INDEXER_TIMEOUT_MS = 5_000;

/**
 * Every order resting in `book`'s series at `expiry`, as the indexer holds it (packages/indexer orderBookOrder: placed,
 * shrunk by each fill, gone once filled whole or cancelled), with the block on `chainId` it has indexed through. One
 * request, however many blocks the series spans.
 *
 * Throws unless the answer can stand as the whole book, so a caller never takes no orders for an empty book: `chainId`
 * isn't one of INDEXED_CHAIN_IDS, the indexer didn't answer within INDEXER_TIMEOUT_MS, doesn't know the series (a book
 * it doesn't index, or a series not yet open), or trails `chainId` by more than INDEXER_MAX_LAG_S.
 */
export const fetchSeriesOrders = async (book: string, chainId: number, expiry: number, signal?: AbortSignal) => {
  if (!INDEXED_CHAIN_IDS.includes(chainId)) throw new Error(`Indexer: chain ${chainId} has no indexed books`);
  const orders: Order[] = [];
  let after: string | null = null;
  let block: bigint | undefined;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), INDEXER_TIMEOUT_MS);
  const abort = () => timeout.abort();
  signal?.addEventListener("abort", abort);
  try {
    do {
      const cursor: string = after ? `, after: "${after}"` : "";
      const query = `{
      _meta { status }
      orderBookSeries(id: "${book.toLowerCase()}-${expiry}") { id }
      orderBookOrders(where: { book: "${book.toLowerCase()}", expiry: ${expiry} }, limit: ${INDEXER_PAGE}${cursor}) {
        items { orderId owner side tick goodTill remaining lossLo lossHi }
        pageInfo { hasNextPage endCursor }
      }
    }`;
      const res = await fetch(INDEXER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
        cache: "no-store",
        signal: timeout.signal,
      });
      if (!res.ok) throw new Error(`Indexer ${res.status}`);
      const json = (await res.json()) as {
        errors?: { message: string }[];
        data?: {
          _meta?: { status?: Record<string, { id: number; block?: { number: number; timestamp: number } }> };
          orderBookSeries: { id: string } | null;
          orderBookOrders: { items: IndexedOrder[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
        };
      };
      if (json.errors?.length || !json.data) throw new Error(json.errors?.[0]?.message ?? "Indexer: no data");
      if (!json.data.orderBookSeries) throw new Error(`Indexer: no series ${book}-${expiry}`);
      const { items, pageInfo } = json.data.orderBookOrders;
      const indexed = Object.values(json.data._meta?.status ?? {}).find(c => c.id === chainId)?.block;
      if (!indexed || Date.now() / 1000 - indexed.timestamp > INDEXER_MAX_LAG_S)
        throw new Error(
          `Indexer: chain ${chainId} ${indexed ? `${Math.round(Date.now() / 1000 - indexed.timestamp)} s behind` : "not indexed"}`,
        );
      if (block === undefined) block = BigInt(indexed.number);
      for (const o of items)
        orders.push({
          id: BigInt(o.orderId),
          owner: o.owner,
          expiry: BigInt(expiry),
          tick: o.tick,
          side: o.side as Side,
          goodTill: BigInt(o.goodTill),
          remaining: BigInt(o.remaining),
          lossLo: BigInt(o.lossLo),
          lossHi: BigInt(o.lossHi),
        });
      after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (after);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  return { orders, block };
};

/**
 * Prices read on each side of the book, from its best price outward, for the first view of it when the indexer can't
 * answer: 40 bp, about the market maker's whole ladder on Compound (six levels to half a sigma) and all of it on Aave.
 */
const SEED_TICKS = 80;
/** Orders followed down each price's queue in that first view. */
const SEED_QUEUE = 4;

/** A side's best price as the book's `bestTick` reports it: whether it has one, then its tick. */
type Best = readonly [boolean, number, ...unknown[]];

/**
 * The orders resting within SEED_TICKS of each side's best price, read from the book's own lists in batched calls:
 * both best prices (unless given), the levels from them outward, then the orders queued at each (up to SEED_QUEUE
 * deep). Only a first view: an order further out or deeper in a queue isn't in it. All read at `blockNumber`.
 * `batchSize` caps each Multicall3 aggregate's calldata, as the browser's transport sizes them.
 */
export const seedOrders = async (
  client: Reader,
  book: Address,
  expiry: bigint,
  maxTick: number,
  blockNumber: bigint | undefined,
  { batchSize, best }: { batchSize?: number; best?: { ask: Best; bid: Best } } = {},
) => {
  const contract = { address: book, abi: RATE_ORDER_BOOK_ABI } as const;
  const [ask, bid] =
    best === undefined
      ? await client.multicall({
          allowFailure: false,
          blockNumber,
          contracts: [
            { ...contract, functionName: "bestTick", args: [expiry, Side.RECEIVE_FIXED] },
            { ...contract, functionName: "bestTick", args: [expiry, Side.PAY_FIXED] },
          ],
        })
      : [best.ask, best.bid];
  // Offers rest from the lowest rate up, bids from the highest down.
  const levels: { side: Side; tick: number }[] = [];
  if (ask[0])
    for (let t = ask[1]; t <= Math.min(maxTick, ask[1] + SEED_TICKS - 1); t++)
      levels.push({ side: Side.RECEIVE_FIXED, tick: t });
  if (bid[0])
    for (let t = bid[1]; t >= Math.max(0, bid[1] - SEED_TICKS + 1); t--) levels.push({ side: Side.PAY_FIXED, tick: t });
  const orders: Order[] = [];
  if (levels.length === 0) return orders;
  const read = await client.multicall({
    allowFailure: true,
    batchSize,
    blockNumber,
    contracts: levels.map(l => ({ ...contract, functionName: "getLevel", args: [expiry, l.side, l.tick] }) as const),
  });
  let queue = read.flatMap(r => (r.status === "success" && r.result[3] && r.result[2] > 0n ? [r.result[0]] : []));
  for (let depth = 0; depth < SEED_QUEUE && queue.length > 0; depth++) {
    const at = queue;
    const results = await client.multicall({
      allowFailure: true,
      batchSize,
      blockNumber,
      contracts: at.map(id => ({ ...contract, functionName: "getOrder", args: [id] }) as const),
    });
    queue = [];
    results.forEach((r, i) => {
      if (r.status !== "success") return;
      const o = r.result;
      if (o.next !== 0n) queue.push(o.next);
      if (o.owner === zeroAddress || o.expiry !== expiry) return;
      orders.push({
        id: at[i],
        owner: o.owner,
        expiry: o.expiry,
        tick: Number(o.tick),
        side: Number(o.side) as Side,
        goodTill: o.goodTill,
        remaining: o.remaining,
        lossLo: o.lossLo,
        lossHi: o.lossHi,
      });
    });
  }
  return orders;
};

/**
 * A book's state, as the Predict cards quote it: what useOrderBook reads for them (the book's settings, today's
 * series, its orders, the index and the floating rate now). Undefined fields are undefined in useOrderBook too:
 * `index` while the index source is invalid or a funding book waits on this hour's report (`awaitingHour`),
 * `minRate` and the hours on a lending book.
 */
export type BookSnapshot = {
  /** The profile's id. */
  id: string;
  book: string;
  /** The block the chain was read at, and that block's time. */
  block: bigint;
  now: number;
  /** The book's schedule, and the series trading now (or the next to open) on it. */
  schedule: SeriesSchedule;
  expiry: number;
  tickSize: bigint;
  maxTick: number;
  cutoff: number;
  minOrderNotional: bigint;
  seriesLength: number;
  bandHalfWidth: bigint;
  collateralToken: string;
  indexSource: string;
  minRate?: bigint;
  series: Series;
  index?: bigint;
  awaitingHour?: number;
  currentRate?: bigint;
  depositRoom: bigint;
  /** The series' resting orders: every one when `complete` (the indexer's), else the book's first view (seedOrders). */
  orders: Order[];
  complete: boolean;
};

/** Every listed book on one chain and collateral, read at the same block. */
export type BooksSnapshot = { chainId: number; usdc: boolean; block: bigint; now: number; books: BookSnapshot[] };

/**
 * `profile`'s book on `chainId` at `block`: the settings, the series and both best prices in one round, the series'
 * orders from the indexer alongside it, then the index and the rate now (whose source the settings name). If the
 * indexer can't answer, the orders are the book's first view and the snapshot isn't `complete`. A chain read that
 * fails throws.
 */
export const readBookSnapshot = async (
  client: Reader,
  chainId: number,
  profile: BookProfile,
  book: Address,
  block: { number: bigint; timestamp: bigint },
  { batchSize }: { batchSize?: number } = {},
): Promise<BookSnapshot> => {
  const blockNumber = block.number;
  const now = Number(block.timestamp);
  const schedule = await readSchedule(client, chainId, book);
  const expiry = seriesExpiry(now, schedule);
  const exp = BigInt(expiry);
  const hour = Math.floor(now / HOUR);
  const funding = profile.kind === "funding";
  // Views both books share, read through the cumulative book's ABI (same selectors and encoding).
  const contract = { address: book, abi: RATE_ORDER_BOOK_ABI } as const;
  const fundingContract = { address: book, abi: FUNDING_RATE_ORDER_BOOK_ABI } as const;

  const indexed = fetchSeriesOrders(book, chainId, expiry).then(
    r => r.orders,
    () => undefined,
  );
  const [views, seriesRead, fundingViews] = await Promise.all([
    client.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { ...contract, functionName: "tickSize" },
        { ...contract, functionName: "maxTick" },
        { ...contract, functionName: "collateralToken" },
        { ...contract, functionName: "indexSource" },
        { ...contract, functionName: "cutoff" },
        { ...contract, functionName: "minOrderNotional" },
        { ...contract, functionName: "seriesLength" },
        { ...contract, functionName: "bandHalfWidth" },
        { ...contract, functionName: "maxTotalCollateral" },
        { ...contract, functionName: "totalCollateral" },
        { ...contract, functionName: "bestTick", args: [exp, Side.RECEIVE_FIXED] },
        { ...contract, functionName: "bestTick", args: [exp, Side.PAY_FIXED] },
      ],
    }),
    // The two books return different series structs, so each is read with its own ABI.
    funding
      ? client.multicall({
          allowFailure: false,
          blockNumber,
          contracts: [{ ...fundingContract, functionName: "getSeries", args: [exp] }],
        })
      : client.multicall({
          allowFailure: false,
          blockNumber,
          contracts: [{ ...contract, functionName: "getSeries", args: [exp] }],
        }),
    funding
      ? client.multicall({
          allowFailure: false,
          blockNumber,
          contracts: [
            { ...fundingContract, functionName: "minRate" },
            { ...fundingContract, functionName: "indexAt", args: [BigInt(hour)] },
          ],
        })
      : undefined,
  ]);
  const [
    tickSize,
    maxTick,
    collateralToken,
    indexSource,
    cutoff,
    minOrderNotional,
    seriesLength,
    bandHalfWidth,
    maxTotalCollateral,
    totalCollateral,
    ask,
    bid,
  ] = views;

  const [orders, rate] = await Promise.all([
    indexed.then(async found =>
      found !== undefined
        ? { orders: found, complete: true }
        : {
            orders: await seedOrders(client, book, exp, Number(maxTick), blockNumber, {
              batchSize,
              best: { ask, bid },
            }),
            complete: false,
          },
    ),
    readRateNow(client, profile, book, indexSource, blockNumber, now, fundingViews?.[1]),
  ]);

  return {
    id: profile.id,
    book,
    block: blockNumber,
    now,
    schedule,
    expiry,
    tickSize,
    maxTick: Number(maxTick),
    cutoff: Number(cutoff),
    minOrderNotional,
    seriesLength: Number(seriesLength),
    bandHalfWidth,
    collateralToken,
    indexSource,
    minRate: fundingViews === undefined ? undefined : BigInt(fundingViews[0]),
    series: seriesRead[0] as unknown as Series,
    ...rate,
    // Room left under the book-wide deposit cap.
    depositRoom: maxTotalCollateral > totalCollateral ? maxTotalCollateral - totalCollateral : 0n,
    ...orders,
  };
};

/** Each book's schedule, by chain and address: fixed at deploy, so a server reads it once. */
const schedules = new Map<string, SeriesSchedule>();

const readSchedule = async (client: Reader, chainId: number, book: Address): Promise<SeriesSchedule> => {
  const key = `${chainId}:${book.toLowerCase()}`;
  const known = schedules.get(key);
  if (known) return known;
  const [spacing, offset] = await client.multicall({
    allowFailure: false,
    contracts: [
      { address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "seriesSpacing" },
      { address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "expiryOffset" },
    ],
  });
  const schedule = { spacing: Number(spacing), offset: Number(offset) };
  schedules.set(key, schedule);
  return schedule;
};

/**
 * The index a fill would use now and the floating rate now: on a lending book the adapter's index with Aave's or
 * Comet's borrow rate (or, on a mock index, its growth since the book's last checkpoint); on a funding book the total
 * at this hour (`atHour`, read with the book's views) and the latest reported hour's funding, both from the book's own
 * index. `now` is `blockNumber`'s time.
 */
const readRateNow = async (
  client: Reader,
  profile: BookProfile,
  book: Address,
  indexSource: Address,
  blockNumber: bigint,
  now: number,
  atHour: readonly [bigint, boolean] | undefined,
): Promise<Pick<BookSnapshot, "index" | "awaitingHour" | "currentRate">> => {
  if (profile.kind === "funding") {
    const hour = Math.floor(now / HOUR);
    const [latest] = await client.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [{ address: indexSource, abi: FUNDING_SOURCE_ABI, functionName: "latestFundingHour" }],
    });
    const latestHour = Number(latest);
    const fundingContract = { address: book, abi: FUNDING_RATE_ORDER_BOOK_ABI } as const;
    const [before, last] = await client.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { ...fundingContract, functionName: "indexAt", args: [BigInt(Math.max(1, latestHour) - 1)] },
        { ...fundingContract, functionName: "indexAt", args: [BigInt(latestHour)] },
      ],
    });
    return {
      index: atHour?.[1] ? atHour[0] : undefined,
      // Trading on a funding book waits for the current hour's report.
      awaitingHour: atHour && !atHour[1] ? hour : undefined,
      currentRate: before[1] && last[1] ? fundingRate(before[0], last[0]) : undefined,
    };
  }

  const indexRead = client.multicall({
    allowFailure: false,
    blockNumber,
    contracts: [{ address: indexSource, abi: CUMULATIVE_INDEX_ABI, functionName: "getCumulativeIndex" }],
  });
  const rateRead =
    profile.currentRate === "index"
      ? client
          .multicall({
            allowFailure: false,
            blockNumber,
            contracts: [
              { address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "latestCheckpoint" },
              { address: indexSource, abi: CUMULATIVE_INDEX_ABI, functionName: "getCumulativeIndex" },
            ],
          })
          .then(([[checkpointTime, checkpointIndex], [index, valid]]) =>
            valid ? indexGrowthRate(Number(checkpointTime), checkpointIndex, now, index) : undefined,
          )
      : profile.currentRate === "aave"
        ? client
            .multicall({
              allowFailure: false,
              blockNumber,
              contracts: [
                { address: indexSource, abi: AAVE_ADAPTER_ABI, functionName: "aavePool" },
                { address: indexSource, abi: AAVE_ADAPTER_ABI, functionName: "asset" },
              ],
            })
            .then(([pool, asset]) =>
              client.multicall({
                allowFailure: false,
                blockNumber,
                contracts: [{ address: pool, abi: AAVE_POOL_ABI, functionName: "getReserveData", args: [asset] }],
              }),
            )
            .then(([reserve]) => aaveRate(reserve.currentVariableBorrowRate))
        : client
            .multicall({
              allowFailure: false,
              blockNumber,
              contracts: [{ address: indexSource, abi: COMPOUND_ADAPTER_ABI, functionName: "comet" }],
            })
            .then(async ([comet]) => {
              const [utilization] = await client.multicall({
                allowFailure: false,
                blockNumber,
                contracts: [{ address: comet, abi: COMET_ABI, functionName: "getUtilization" }],
              });
              const [perSecond] = await client.multicall({
                allowFailure: false,
                blockNumber,
                contracts: [{ address: comet, abi: COMET_ABI, functionName: "getBorrowRate", args: [utilization] }],
              });
              return cometRate(BigInt(perSecond));
            });
  const [[cumulative], currentRate] = await Promise.all([indexRead, rateRead]);
  return { index: cumulative[1] ? cumulative[0] : undefined, currentRate };
};

/** A snapshot as JSON, its bigints as `{"$n": "…"}`, which JSON can't carry. */
export const snapshotToJson = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { $n: v.toString() } : v));

/** A snapshot back from snapshotToJson, its bigints restored. */
export const snapshotFromJson = <T>(text: string): T =>
  JSON.parse(text, (_, v) =>
    v !== null && typeof v === "object" && typeof v.$n === "string" && Object.keys(v).length === 1 ? BigInt(v.$n) : v,
  ) as T;
