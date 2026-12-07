/**
 * The Predict cards' book: the server's snapshot of it (app/api/predict/books) until the card's own reads have it.
 * No React here, so it runs under tsx (cardBook.test.ts); useCardBook is the hook.
 */
import type { OrderBookData } from "~~/app/orderbook/_components/useOrderBook";
import type { BookSnapshot } from "~~/utils/orderBookReads";
import { type BookMath, carryIndex, deriveBook, seriesExpiry } from "~~/utils/rateOrderBook";

/** A book's snapshot, with when this browser received it. */
export type ReceivedSnapshot = BookSnapshot & { receivedAt: number };

/** What a card quotes: the book, and whether its quotes are final (a side with none really has no orders). */
export type CardBookData = OrderBookData & { quotesKnown: boolean };

/** The chain's time now by `snapshot`: its block's time, moved on by the time since it arrived. */
export const snapshotNow = (snapshot: ReceivedSnapshot, at = Date.now()) =>
  snapshot.now + Math.max(0, Math.floor((at - snapshot.receivedAt) / 1000));

/** Longest a snapshot is used once reading it again has started failing: then the card's own reads stand instead. */
export const SNAPSHOT_MAX_AGE_MS = 60_000;

/**
 * The snapshot a card may use: undefined once reading it again is `failing` and it arrived over SNAPSHOT_MAX_AGE_MS
 * before `at`, so an unreachable route never leaves old orders quoted. Age alone isn't a failure: a tab back from the
 * background holds an old one until its next read, which it starts at once.
 */
export const usableSnapshot = (snapshot: ReceivedSnapshot | undefined, failing: boolean, at = Date.now()) =>
  snapshot !== undefined && failing && at - snapshot.receivedAt > SNAPSHOT_MAX_AGE_MS ? undefined : snapshot;

/**
 * Whether `snapshot` quotes the series a card shows at `now`: not one that ended since it was read (a read just before
 * the expiry), whose orders and index belong to the series before.
 */
export const snapshotCurrent = (snapshot: ReceivedSnapshot | undefined, now: number): snapshot is ReceivedSnapshot =>
  snapshot !== undefined && seriesExpiry(now, snapshot.schedule) === snapshot.expiry;

/**
 * `live` (useOrderBook, which reads nothing until the card goes live) with `snapshot` filling what it hasn't read yet,
 * field by field, so a card shows the snapshot at once and moves onto its own reads as they arrive. `math` is the
 * snapshot's (bookMath of its tick size) for when `live` has none.
 *
 * The orders are `live`'s once it has every one (the indexer's); until then the snapshot's, or `live`'s first view
 * when the snapshot holds only one too. The quotes are final once the orders shown are every one. The clock is the
 * snapshot's until `live` has a block, never this browser's, which a device's skewed clock would move. A lending
 * book's index from the snapshot is carried from the snapshot's block to that clock (`live`'s comes carried to its
 * own), so a cached block older than the snapshot can't pair a stale clock with a newer index.
 */
export const mergeSnapshot = (
  live: OrderBookData,
  snapshot: ReceivedSnapshot | undefined,
  {
    book,
    address,
    liveOn,
    math,
    at = Date.now(),
    derive = deriveBook,
  }: {
    book: string | undefined;
    address: string | undefined;
    liveOn: boolean;
    math: BookMath | undefined;
    at?: number;
    /** deriveBook, or one that returns the same book for the same orders, address and time (useCardBook's). */
    derive?: typeof deriveBook;
  },
): CardBookData => {
  const now = snapshot === undefined || (liveOn && live.chainTime) ? live.now : snapshotNow(snapshot, at);
  const snap = snapshotCurrent(snapshot, now) ? snapshot : undefined;
  if (!snap) return { ...live, book: live.book ?? book, quotesKnown: live.ordersLoaded };

  const fromSnapshot = !live.ordersLoaded && (snap.complete || live.asks.length + live.bids.length === 0);
  const orders = fromSnapshot
    ? derive(snap.orders, address, now)
    : {
        asks: live.asks,
        bids: live.bids,
        myOrders: live.myOrders,
        expiredOrders: live.expiredOrders,
        askLiquidity: live.askLiquidity,
        bidLiquidity: live.bidLiquidity,
        fillableAsks: live.fillableAsks,
        fillableBids: live.fillableBids,
      };
  // A funding book's index and the hour it waits on come as a pair: `live`'s once it has read either.
  const liveIndex = live.index !== undefined || live.awaitingHour !== undefined;
  const activeMath = live.math ?? math;
  const snapIndex =
    snap.index !== undefined && snap.currentRate !== undefined && activeMath?.kind === "cumulative"
      ? carryIndex(snap.index, snap.now, now, snap.currentRate)
      : snap.index;
  return {
    ...live,
    ...orders,
    book: live.book ?? book,
    now,
    expiry: snap.expiry,
    math: activeMath,
    tickSize: live.tickSize ?? snap.tickSize,
    maxTick: live.maxTick ?? snap.maxTick,
    cutoff: live.cutoff ?? snap.cutoff,
    seriesLength: live.seriesLength ?? snap.seriesLength,
    bandHalfWidth: live.bandHalfWidth ?? snap.bandHalfWidth,
    indexSource: live.indexSource ?? snap.indexSource,
    currentRate: live.currentRate ?? snap.currentRate,
    index: liveIndex ? live.index : snapIndex,
    awaitingHour: liveIndex ? live.awaitingHour : snap.awaitingHour,
    minOrderNotional: live.minOrderNotional ?? snap.minOrderNotional,
    collateralToken: live.collateralToken ?? snap.collateralToken,
    depositRoom: live.depositRoom ?? snap.depositRoom,
    series: live.series ?? snap.series,
    quotesKnown: live.ordersLoaded || (fromSnapshot && snap.complete),
  };
};
