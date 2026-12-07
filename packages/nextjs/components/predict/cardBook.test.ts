/**
 * Run: pnpm test:predict
 *
 * The Predict cards' snapshot path: the bigint JSON codec the route and the cards share, and mergeSnapshot, which
 * shows the server's snapshot of a book until the card's own reads (useOrderBook) have it. A card quoting from the
 * snapshot alone must quote exactly as it would from its own reads of the same book.
 */
import { SNAPSHOT_MAX_AGE_MS, mergeSnapshot, snapshotNow, usableSnapshot } from "./cardBook";
import type { ReceivedSnapshot } from "./cardBook";
import { quoteSide } from "./predictQuote";
import type { OrderBookData } from "~~/app/orderbook/_components/useOrderBook";
import { type BooksSnapshot, snapshotFromJson, snapshotToJson } from "~~/utils/orderBookReads";
import { type Order, type Series, Side, WAD, YEAR, bookMath, carryIndex, deriveBook } from "~~/utils/rateOrderBook";

let failures = 0;
const check = (name: string, ok: boolean, detail: unknown) => {
  if (!ok) failures++;
  console.log(
    `${ok ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail, (_, v) => (typeof v === "bigint" ? `${v}` : v))}`,
  );
};

const USDC = 10n ** 6n;
const HOUR = 3600;
const DAY = 24 * HOUR;
const pct = (p: number) => BigInt(Math.round(p * 1e14)) * 100n; // WAD per year
const TICK_SIZE = 10n ** 14n; // 0.01%
const math = bookMath("cumulative", TICK_SIZE);

const EXPIRY = 20_000 * DAY;
const NOW = EXPIRY - 6 * HOUR;
const RECEIVED = 1_700_000_000_000; // browser ms
const OPEN_INDEX = 11n * 10n ** 26n;
const INDEX = OPEN_INDEX + (OPEN_INDEX * pct(4) * 18n * 3600n) / (WAD * YEAR);
const SERIES: Series = {
  openedAt: BigInt(EXPIRY - DAY),
  finalized: false,
  fallbackSettled: false,
  takerFeeRate: pct(0.02),
  makerRebateRate: 0n,
  maxOpenInterest: 10n ** 30n,
  bandCentre: pct(4),
  indexOpen: OPEN_INDEX,
  indexLo: OPEN_INDEX,
  indexHi: OPEN_INDEX + (OPEN_INDEX * pct(8) * BigInt(DAY)) / (WAD * YEAR),
  settlementIndex: 0n,
  indexUnitsPos: 0n,
};
const MAKER = "0x00000000000000000000000000000000000000Aa";
const VISITOR = "0x00000000000000000000000000000000000000bB";
const BOOK = "0x1111111111111111111111111111111111111111";

const order = (side: Side, p: number, remaining: bigint, id: bigint, over: Partial<Order> = {}): Order => ({
  id,
  owner: MAKER,
  expiry: BigInt(EXPIRY),
  tick: math.pctTick(p),
  side,
  goodTill: 0n,
  remaining,
  lossLo: 0n,
  lossHi: 0n,
  ...over,
});
const ASKS = [order(Side.RECEIVE_FIXED, 4.76, 50_000n * USDC, 1n), order(Side.RECEIVE_FIXED, 4.8, 9_000n * USDC, 3n)];
const BIDS = [order(Side.PAY_FIXED, 4.74, 500_000n * USDC, 2n)];

const snapshot = (over: Partial<ReceivedSnapshot> = {}): ReceivedSnapshot => ({
  id: "aave-usdc-borrow",
  book: BOOK,
  block: 123n,
  now: NOW,
  schedule: { spacing: DAY, offset: 0 },
  expiry: EXPIRY,
  tickSize: TICK_SIZE,
  maxTick: 10_000,
  cutoff: 15 * 60,
  minOrderNotional: 100n * USDC,
  seriesLength: 2 * DAY,
  bandHalfWidth: pct(4),
  collateralToken: "0x2222222222222222222222222222222222222222",
  indexSource: "0x3333333333333333333333333333333333333333",
  series: SERIES,
  index: INDEX,
  currentRate: pct(3.98),
  depositRoom: 10n ** 12n,
  orders: [...ASKS, ...BIDS],
  complete: true,
  receivedAt: RECEIVED,
  ...over,
});

/** useOrderBook while a card isn't live: it has read nothing, and its clock is the browser's. */
const idle = (over: Partial<OrderBookData> = {}) =>
  ({
    book: undefined,
    now: NOW + 40, // a browser clock a little ahead of the chain
    chainTime: false,
    expiry: EXPIRY,
    math: undefined,
    ordersLoaded: false,
    connected: false,
    ...deriveBook([], undefined, NOW),
    ...over,
  }) as unknown as OrderBookData;

/** The same book as useOrderBook reads it once loaded, for a card whose quote must match the snapshot's. */
const loaded = (orders: Order[], address: string | undefined, now = NOW) =>
  idle({
    book: BOOK,
    now,
    chainTime: true,
    math,
    series: SERIES,
    index: INDEX,
    maxTick: 10_000,
    cutoff: 15 * 60,
    currentRate: pct(3.98),
    minOrderNotional: 100n * USDC,
    ordersLoaded: true,
    ...deriveBook(orders, address, now),
  });

const opts = (over: { address?: string; liveOn?: boolean; at?: number } = {}) => ({
  book: BOOK,
  address: undefined,
  liveOn: false,
  math,
  at: RECEIVED,
  ...over,
});

// --- Not live: the card quotes the snapshot, exactly as its own reads of the same book would ---
{
  const merged = mergeSnapshot(idle(), snapshot(), opts());
  check("the chain time is the snapshot's, not the browser's", merged.now === NOW, merged.now);
  check("the book's address is kept while nothing is read", merged.book === BOOK, merged.book);
  check("its series, index and rate are the snapshot's", merged.series === SERIES && merged.index === INDEX, null);
  check("it has the snapshot's maths", merged.math === math, null);
  check("every order known: quotes are final", merged.quotesKnown, merged.quotesKnown);
  const reference = loaded([...ASKS, ...BIDS], undefined);
  for (const direction of ["up", "down"] as const) {
    const fromSnapshot = quoteSide(merged, direction);
    const fromReads = quoteSide(reference, direction);
    check(
      `${direction} quotes the same from the snapshot as from the reads`,
      fromSnapshot !== undefined && snapshotToJson(fromSnapshot) === snapshotToJson(fromReads),
      { fromSnapshot, fromReads },
    );
  }
}

// --- The snapshot's clock moves on from when it arrived ---
{
  check("90 s after it arrived", snapshotNow(snapshot(), RECEIVED + 90_500) === NOW + 90, null);
  check("never before its block", snapshotNow(snapshot(), RECEIVED - 5_000) === NOW, null);
  const merged = mergeSnapshot(idle(), snapshot(), opts({ at: RECEIVED + 60_000 }));
  check("a card shows the time left a minute on", merged.now === NOW + 60, merged.now);
}

// --- Every order known: the visitor's own and expired ones left out, the rest final ---
{
  const mine = snapshot({ orders: [order(Side.RECEIVE_FIXED, 4.76, 50n * USDC, 1n, { owner: VISITOR }), ...BIDS] });
  const merged = mergeSnapshot(idle(), mine, opts({ address: VISITOR }));
  check("a maker can't take their own offer", merged.fillableAsks.length === 0 && merged.myOrders.length === 1, null);
  check("which is final: Up shows no offers", merged.quotesKnown && quoteSide(merged, "up") === undefined, null);
  check("anyone else can take it", mergeSnapshot(idle(), mine, opts()).fillableAsks.length === 1, null);
  const expiring = snapshot({
    orders: [order(Side.RECEIVE_FIXED, 4.76, 50n * USDC, 1n, { goodTill: BigInt(NOW + 30) }), ...BIDS],
  });
  check(
    "an offer good for 30 s more can be taken",
    mergeSnapshot(idle(), expiring, opts()).fillableAsks.length === 1,
    null,
  );
  const later = mergeSnapshot(idle(), expiring, opts({ at: RECEIVED + 31_000 }));
  check("not once those 30 s pass", later.fillableAsks.length === 0 && later.expiredOrders.length === 1, null);
  const empty = mergeSnapshot(idle(), snapshot({ orders: [] }), opts());
  check(
    "an empty book is final at once: No offers, No bids",
    empty.quotesKnown && empty.fillableAsks.length === 0,
    null,
  );
}

// --- The indexer couldn't answer: only the book's first view, never final ---
{
  const partial = snapshot({ complete: false });
  const merged = mergeSnapshot(idle(), partial, opts());
  check("it still quotes at once", quoteSide(merged, "down") !== undefined, null);
  check("but nothing is final", !merged.quotesKnown, merged.quotesKnown);
  const seeded = idle({ ...deriveBook([ASKS[0]], undefined, NOW) });
  const fromSeed = mergeSnapshot(seeded, partial, opts({ liveOn: true }));
  check(
    "the reads' first view replaces a partial snapshot",
    fromSeed.fillableAsks.length === 1 && !fromSeed.quotesKnown,
    null,
  );
  const complete = mergeSnapshot(seeded, snapshot(), opts({ liveOn: true }));
  check("but never a complete one", complete.fillableAsks.length === 2 && complete.quotesKnown, null);
}

// --- Yesterday's snapshot is never shown for today's series ---
{
  const merged = mergeSnapshot(idle(), snapshot(), opts({ at: RECEIVED + 7 * HOUR * 1000 }));
  check("past its expiry it is dropped", merged.series === undefined && merged.fillableBids.length === 0, null);
  check("and nothing is final", !merged.quotesKnown, merged.quotesKnown);
  const live = mergeSnapshot(
    idle({ now: EXPIRY + 10, expiry: EXPIRY + DAY, chainTime: true }),
    snapshot(),
    opts({ liveOn: true }),
  );
  check("a live card past midnight drops it too", live.series === undefined, live.expiry);
}

// --- A weekly book's snapshot stands past midnight, until its own expiry ---
{
  const expiry = EXPIRY + 6 * DAY;
  const weekly = snapshot({ schedule: { spacing: 7 * DAY, offset: expiry % (7 * DAY) }, expiry });
  const merged = mergeSnapshot(idle({ expiry: undefined }), weekly, opts({ at: RECEIVED + 7 * HOUR * 1000 }));
  check("a weekly series is still current", merged.series !== undefined && merged.expiry === expiry, merged.expiry);
  const ended = mergeSnapshot(
    idle({ expiry: undefined }),
    weekly,
    opts({ at: RECEIVED + (6 * DAY + 7 * HOUR) * 1000 }),
  );
  check("and dropped once it ends", ended.series === undefined, ended.expiry);
}

// --- A snapshot whose later reads fail stops standing after SNAPSHOT_MAX_AGE_MS; age alone never drops it ---
{
  const s = snapshot();
  const old = RECEIVED + SNAPSHOT_MAX_AGE_MS + 1;
  check("failing but young, it stands", usableSnapshot(s, true, RECEIVED + SNAPSHOT_MAX_AGE_MS) === s, null);
  check("failing and old, it's dropped", usableSnapshot(s, true, old) === undefined, null);
  check("old but not failing (a tab back from the background), it stands", usableSnapshot(s, false, old) === s, null);
  // Dropped, the card's own reads (fallen back to the book's first view) are shown, not the old snapshot.
  const firstView = idle({ ...deriveBook([ASKS[1]], undefined, NOW), chainTime: true, now: NOW + 61 });
  const merged = mergeSnapshot(firstView, usableSnapshot(s, true, old), opts({ liveOn: true, at: old }));
  check(
    "then the card's own reads replace it",
    merged.fillableAsks.length === 1 && merged.fillableAsks[0].id === 3n,
    null,
  );
  check("and nothing is final on them", !merged.quotesKnown && merged.series === undefined, null);
}

// --- Live: its own reads take over field by field ---
{
  const live = idle({
    series: { ...SERIES, takerFeeRate: pct(0.03) },
    currentRate: pct(4.1),
    now: NOW + 2,
    chainTime: true,
  });
  const merged = mergeSnapshot(live, snapshot(), opts({ liveOn: true }));
  check("a live card runs on its own clock once it has a block", merged.now === NOW + 2, merged.now);
  check("its series and rate replace the snapshot's", merged.series?.takerFeeRate === pct(0.03), merged.currentRate);
  check(
    "its unread index is the snapshot's, carried to its clock",
    merged.index === carryIndex(INDEX, NOW, NOW + 2, pct(3.98)),
    merged.index,
  );
  check("its unread orders are still the snapshot's", merged.fillableAsks.length === 2, null);
  const noBlock = mergeSnapshot(idle({ now: NOW + 5 * HOUR }), snapshot(), opts({ liveOn: true }));
  check("before its first block, the snapshot's clock, not a skewed browser's", noBlock.now === NOW, noBlock.now);
  const emptied = mergeSnapshot(loaded([], undefined), snapshot(), opts({ liveOn: true }));
  check(
    "its own full read wins: an emptied book is empty",
    emptied.fillableAsks.length === 0 && emptied.quotesKnown,
    null,
  );
}

// --- A live clock behind the snapshot (a block cached minutes ago): the index goes back with it ---
// The series is held at its floor, where Down's result doesn't scale with the index, and the rate sits at Down's
// break-even, so the time itself moves Down by next to nothing: what's left is any gap between the index and the clock.
{
  const floored = snapshot({
    series: { ...SERIES, indexLo: carryIndex(INDEX, NOW, EXPIRY, pct(5)) },
    currentRate: pct(4.72),
  });
  const lag = 120;
  const fresh = mergeSnapshot(idle(), floored, opts());
  const lagging = mergeSnapshot(idle({ now: NOW - lag, chainTime: true }), floored, opts({ liveOn: true }));
  check("the card runs on the cached block's clock", lagging.now === NOW - lag, lagging.now);
  check("its index is carried back to it", lagging.index !== undefined && lagging.index < INDEX, lagging.index);
  const down = (d: OrderBookData) => quoteSide(d, "down")!.returnToEnd;
  const unpaired = down({ ...lagging, index: INDEX }) - down(fresh);
  const paired = down(lagging) - down(fresh);
  check("an index ahead of the clock lifts Down (the control)", unpaired > 0, { unpaired });
  check("carried, Down moves only by the time itself", Math.abs(paired) * 100 < unpaired, { paired, unpaired });
}

// --- A funding book's index and the hour it waits on come as a pair ---
{
  const waiting = snapshot({ index: undefined, awaitingHour: 99 });
  const fromSnapshot = mergeSnapshot(idle(), waiting, opts());
  check("the snapshot's wait shows", fromSnapshot.awaitingHour === 99 && fromSnapshot.index === undefined, null);
  const reported = mergeSnapshot(idle({ index: INDEX }), waiting, opts({ liveOn: true }));
  check("once the reads have the hour, its wait is over", reported.awaitingHour === undefined, null);
}

// --- No snapshot: the reads alone, as before ---
{
  const merged = mergeSnapshot(loaded(ASKS, undefined), undefined, opts({ liveOn: true }));
  check("without one the card is its reads", merged.fillableAsks.length === 2 && merged.quotesKnown, null);
}

// --- The codec: bigints survive JSON, nothing else changes ---
{
  const payload: BooksSnapshot = {
    chainId: 8453,
    usdc: false,
    block: 123n,
    now: NOW,
    books: [snapshot({ minRate: undefined })],
  };
  const back = snapshotFromJson<BooksSnapshot>(snapshotToJson(payload));
  check("a whole snapshot round-trips", snapshotToJson(back) === snapshotToJson(payload), null);
  check("bigints come back as bigints", typeof back.books[0].series.indexHi === "bigint", null);
  check("huge ones too", snapshotFromJson<bigint[]>(snapshotToJson([-5n, 2n ** 200n]))[1] === 2n ** 200n, null);
  const lookalike = { $n: "7", other: 1 };
  check(
    "an object that merely has a $n key is left alone",
    JSON.stringify(snapshotFromJson(snapshotToJson(lookalike))) === JSON.stringify(lookalike),
    null,
  );
}

if (failures > 0) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nAll passed");
