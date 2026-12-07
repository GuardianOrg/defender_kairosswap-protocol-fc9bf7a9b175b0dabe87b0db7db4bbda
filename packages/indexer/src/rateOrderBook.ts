import schema from "ponder:schema";
import { ORDER_BOOK_SOURCES } from "./lib/orderBookSources";
import { safeOn } from "./lib/safeOn";

// RateOrderBook history for Krystals: each series' band and settlement, every collateral flow and
// every fill, per book. The krystals lambda folds these into each account's collateral and position
// per series. Alongside, the orders resting on each book now (orderBookOrder), for the app.

function addr(a: string): `0x${string}` {
  return a.toLowerCase() as `0x${string}`;
}

const seriesId = (book: string, expiry: bigint) => `${book}-${expiry}`;
const orderKey = (book: string, orderId: bigint) => `${book}-${orderId}`;

// Each chain's books are their own source in ponder.config.ts, with the same events and these same handlers. The
// tables have no chain column: a book's address tells its chain apart, and event ids are unique across chains.
const on = (event: string, handler: any) =>
  ORDER_BOOK_SOURCES.forEach(({ contract }) => safeOn(`${contract}:${event}`, handler));

on("SeriesOpened", async ({ event, context }: any) => {
  const book = addr(event.log.address);
  await context.db.insert(schema.orderBookSeries).values({
    id: seriesId(book, event.args.expiry),
    book,
    expiry: Number(event.args.expiry),
    openedAt: Number(event.block.timestamp),
    indexOpen: event.args.indexOpen as bigint,
    indexLo: event.args.indexLo as bigint,
    indexHi: event.args.indexHi as bigint,
  });
});

on("Finalized", async ({ event, context }: any) => {
  const book = addr(event.log.address);
  const id = seriesId(book, event.args.expiry);
  // A series is always opened before it can finalize; a missing row is a handler bug.
  if (!(await context.db.find(schema.orderBookSeries, { id }))) {
    throw new Error(`RateOrderBook Finalized for unknown series ${id} (tx ${event.transaction.hash})`);
  }
  await context.db.update(schema.orderBookSeries, { id }).set({
    settlementIndex: event.args.settlementIndex as bigint,
    finalizedAt: Number(event.block.timestamp),
  });
});

async function collateral(event: any, context: any, kind: "deposit" | "withdraw" | "claim") {
  await context.db.insert(schema.orderBookCollateral).values({
    id: event.id,
    book: addr(event.log.address),
    expiry: Number(event.args.expiry),
    account: addr(event.args.account),
    kind,
    amount: event.args.amount as bigint,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
    txHash: event.transaction.hash,
  });
}

on("Deposited", ({ event, context }: any) => collateral(event, context, "deposit"));
on("Withdrawn", ({ event, context }: any) => collateral(event, context, "withdraw"));
on("Claimed", ({ event, context }: any) => collateral(event, context, "claim"));

on("OrderPlaced", async ({ event, context }: any) => {
  const book = addr(event.log.address);
  await context.db.insert(schema.orderBookOrder).values({
    id: orderKey(book, event.args.orderId),
    book,
    expiry: Number(event.args.expiry),
    orderId: event.args.orderId as bigint,
    owner: addr(event.args.owner),
    side: Number(event.args.side),
    tick: Number(event.args.tick),
    goodTill: event.args.goodTill as bigint,
    remaining: event.args.notional as bigint,
    lossLo: event.args.lossLo as bigint,
    lossHi: event.args.lossHi as bigint,
    placedAt: Number(event.block.timestamp),
  });
});

// Every cancellation (the owner's, an expired order cleaned, a remainder under the minimum) removes the order.
on("OrderCancelled", async ({ event, context }: any) => {
  await context.db.delete(schema.orderBookOrder, { id: orderKey(addr(event.log.address), event.args.orderId) });
});

on("Filled", async ({ event, context }: any) => {
  // The maker's order gives up what filled; filled whole, the book removes it without a cancellation.
  const id = orderKey(addr(event.log.address), event.args.orderId);
  const order = await context.db.find(schema.orderBookOrder, { id });
  // Only an order placed before the book's start block can be unknown: nothing to shrink, and the fill is still
  // recorded below. Never a throw, which would stop every other handler too.
  if (order) {
    const remaining = order.remaining - (event.args.notional as bigint);
    if (remaining <= 0n) await context.db.delete(schema.orderBookOrder, { id });
    else
      await context.db.update(schema.orderBookOrder, { id }).set({
        remaining,
        lossLo: order.lossLo - (event.args.releasedLo as bigint),
        lossHi: order.lossHi - (event.args.releasedHi as bigint),
      });
  }
  await context.db.insert(schema.orderBookFill).values({
    id: event.id,
    book: addr(event.log.address),
    expiry: Number(event.args.expiry),
    orderId: event.args.orderId as bigint,
    maker: addr(event.args.maker),
    taker: addr(event.args.taker),
    makerSide: Number(event.args.makerSide),
    tick: Number(event.args.tick),
    notional: event.args.notional as bigint,
    indexAtFill: event.args.indexAtFill as bigint,
    fixedLeg: event.args.fixedLeg as bigint,
    indexUnits: event.args.indexUnits as bigint,
    fee: event.args.fee as bigint,
    rebate: event.args.rebate as bigint,
    blockNumber: event.block.number,
    timestamp: Number(event.block.timestamp),
    txHash: event.transaction.hash,
  });
});
