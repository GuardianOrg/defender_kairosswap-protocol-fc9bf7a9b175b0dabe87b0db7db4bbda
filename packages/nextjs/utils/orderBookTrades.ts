import { Side, clamp, payoff, unitValue } from "./rateOrderBook";

/**
 * Order book fills as positions, the counterpart of swaps: the one reading of a Predict trade that the Horizon Quest
 * (competition.ts) and Krystals (krystals/season1.ts) both score, so each treats it the way it treats a swap.
 *
 * On an order book a position is closed by trading the other side of the same series, and the contract nets an
 * account's trades in a series into one balance. So each wallet's trades in a series are matched first in, first out
 * by index units: a trade opens a position, and a later opposite trade closes all or part of it (closing more than is
 * open opens the other side). Each opening trade, or each part of it a later trade closes, is a position:
 * - Entry is the opening trade; maturity is the series' expiry.
 * - Collateral is the margin the book holds for it on its own: its worst case over the range the series can still
 *   settle in, the counterpart of a swap's buyer collateral and what Predict shows as the trade's collateral.
 * - Closed by a later trade: an early exit. Its result is locked in when it closes, because the two trades' index units
 *   cancel; it is paid at settlement.
 * - Not closed: it runs to expiry and settles at the series' settlement index.
 *
 * Only positions a taker trade opened earn (`takerOpened`): makers earn nothing for now, as SwapCore's LPs don't.
 *
 * Pure and import-light: the tsx tests and the krystals lambda's bundle import it.
 */

export type BookKind = "cumulative" | "funding";

/** One fill as the indexer's `orderBookFill` records it, addresses lowercased. Amounts are raw collateral units. */
export interface BookFill {
  /** Event id: sorts fills in the order they executed. */
  id: string;
  book: string;
  expiry: number;
  maker: string;
  taker: string;
  /** 0 = PAY_FIXED, 1 = RECEIVE_FIXED; the taker holds the other side. */
  makerSide: number;
  notional: string;
  indexAtFill: string;
  /** The fill's fixed leg and index units, both magnitudes; the side gives each its sign. */
  fixedLeg: string;
  indexUnits: string;
  /** Taker's fee, maker's rebate. */
  fee: string;
  rebate: string;
  timestamp: number;
  txHash: string;
}

/** A series' settlement band and, once finalized, where and when it settled. */
export interface BookSeries {
  indexLo: string;
  indexHi: string;
  settlementIndex: string | null;
  finalizedAt: number | null;
}

/** The key of a series in the maps the callers pass, as the indexer's `orderBookSeries` id. */
export const bookSeriesKey = (book: string, expiry: number) => `${book}-${expiry}`;

/** One wallet's trade in a series: its fills on one side and in one role in one transaction (a take can walk several orders). */
export interface BookTrade {
  id: string;
  side: number;
  /** Its fills rested on the book (the wallet was the maker), rather than taking from it. */
  maker: boolean;
  timestamp: number;
  txHash: string;
  notional: bigint;
  /** As the account holds it: paying fixed owes the fixed leg (negative cash) and holds the index units. */
  cash: bigint;
  /** Magnitude. */
  units: bigint;
  /** Rebates earned less fees paid. */
  fees: bigint;
  indexAtFill: bigint;
  /** The fills it aggregates, in execution order. */
  fills: BookFill[];
}

export interface BookPosition {
  account: string;
  book: string;
  expiry: number;
  kind: BookKind;
  series: BookSeries;
  /** The trade that opened it, and the one that closed it (null while it runs to expiry). */
  open: BookTrade;
  close: BookTrade | null;
  /** Its share of the opening trade, in index units. */
  units: bigint;
  /** Its share of the opening trade's notional. */
  notional: bigint;
  /** Its fixed leg and index units as the account holds them (paying fixed: negative cash, positive units). */
  cash: bigint;
  signedUnits: bigint;
  /** Rebates earned less fees paid, its share of the opening trade's and the closing trade's. */
  fees: bigint;
  /** The margin the book holds for it on its own. */
  margin: bigint;
}

/** `x` scaled by part/whole, rounded toward zero. */
export const share = (x: bigint, part: bigint, whole: bigint) => (x * part) / whole;

/**
 * Every position in `fills` on the books `kindOf` knows (it returns undefined for a book to leave out). `series` holds
 * each fill's series by `bookSeriesKey`; a missing one throws.
 */
export function bookPositions(
  fills: readonly BookFill[],
  kindOf: (book: string) => BookKind | undefined,
  series: ReadonlyMap<string, BookSeries>,
): BookPosition[] {
  const trades = new Map<string, BookTrade[]>(); // `${book}|${expiry}|${account}` → its trades in execution order
  for (const f of [...fills].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (kindOf(f.book) === undefined) continue;
    const notional = BigInt(f.notional);
    const sides = [
      { account: f.maker, side: f.makerSide, maker: true, fees: BigInt(f.rebate) },
      { account: f.taker, side: 1 - f.makerSide, maker: false, fees: -BigInt(f.fee) },
    ];
    for (const { account, side, maker, fees } of sides) {
      const key = `${f.book}|${f.expiry}|${account}`;
      let list = trades.get(key);
      if (!list) trades.set(key, (list = []));
      const cash = side === Side.PAY_FIXED ? -BigInt(f.fixedLeg) : BigInt(f.fixedLeg);
      const last = list[list.length - 1];
      if (last && last.txHash === f.txHash && last.side === side && last.maker === maker) {
        last.notional += notional;
        last.cash += cash;
        last.units += BigInt(f.indexUnits);
        last.fees += fees;
        last.fills.push(f);
      } else {
        list.push({
          id: f.id,
          side,
          maker,
          timestamp: f.timestamp,
          txHash: f.txHash,
          notional,
          cash,
          units: BigInt(f.indexUnits),
          fees,
          indexAtFill: BigInt(f.indexAtFill),
          fills: [f],
        });
      }
    }
  }

  const out: BookPosition[] = [];
  for (const [key, list] of trades) {
    const [book, expiryText, account] = key.split("|");
    const expiry = Number(expiryText);
    const kind = kindOf(book)!;
    const s = series.get(bookSeriesKey(book, expiry));
    if (!s) throw new Error(`order book series ${bookSeriesKey(book, expiry)} is missing`);
    const lo = BigInt(s.indexLo);
    const hi = BigInt(s.indexHi);

    // First in, first out: the open trades, all on one side, and how much of each is still open.
    const open: { trade: BookTrade; left: bigint }[] = [];
    const parts: { trade: BookTrade; units: bigint; close: BookTrade | null }[] = [];
    for (const trade of list) {
      let left = trade.units;
      while (left > 0n && open.length > 0 && open[0].trade.side !== trade.side) {
        const lot = open[0];
        const units = lot.left < left ? lot.left : left;
        parts.push({ trade: lot.trade, units, close: trade });
        lot.left -= units;
        left -= units;
        if (lot.left === 0n) open.shift();
      }
      if (left > 0n) open.push({ trade, left });
    }
    for (const lot of open) parts.push({ trade: lot.trade, units: lot.left, close: null });

    for (const { trade, units, close } of parts) {
      const part = (x: bigint) => share(x, units, trade.units);
      const cash = part(trade.cash);
      const signedUnits = trade.side === Side.PAY_FIXED ? units : -units;
      // As the book margins a trade: its worst case from the floor it traded at (a funding book's band floor) to the
      // band's top.
      const floor = kind === "funding" ? lo : clamp(trade.indexAtFill, lo, hi);
      const atFloor = payoff(cash, signedUnits, floor);
      const atHi = payoff(cash, signedUnits, hi);
      const worst = atFloor < atHi ? atFloor : atHi;
      out.push({
        account,
        book,
        expiry,
        kind,
        series: s,
        open: trade,
        close,
        units,
        notional: part(trade.notional),
        cash,
        signedUnits,
        fees: part(trade.fees) + (close ? share(close.fees, units, close.units) : 0n),
        margin: worst < 0n ? -worst : 0n,
      });
    }
  }
  return out;
}

/**
 * Whether a position earns (Krystals, quest standings): only one a taker trade opened. Makers earn nothing for now, as
 * SwapCore's LPs don't (Vince, 2026-10-27). Their fills still count for the wallet's own positions, so a trade closed
 * with a resting order counts to that close.
 */
export const takerOpened = (p: BookPosition) => !p.open.maker;

/** A closed position's result before fees: locked in when it closed, since the two trades' index units cancel. */
export const closedResult = (p: BookPosition & { close: BookTrade }) =>
  p.cash + share(p.close.cash, p.units, p.close.units);

/** A position's result before fees at the series' settlement index. */
export const settledResult = (p: BookPosition, settlementIndex: bigint) =>
  payoff(p.cash, p.signedUnits, settlementIndex);

/**
 * What an open position has accrued before fees by `at`, from the book's index then: the index's growth on its units
 * since the fill, less the share of its fixed leg's interest for the time that has passed. The fixed leg is the entry
 * value plus interest from the fill (a funding book's from the start of the fill's hour) to expiry. The index is not
 * held to the band: the band bounds where the series settles, and the index starts the day well below its floor.
 */
export function accruedResult(p: BookPosition, index: bigint, at: number): bigint {
  const from = p.kind === "funding" ? p.open.timestamp - (p.open.timestamp % 3600) : p.open.timestamp;
  const elapsed = Math.max(0, Math.min(at, p.expiry) - from);
  const entry = unitValue(p.units, p.open.indexAtFill);
  const floating = elapsed > 0 ? unitValue(p.units, index) - entry : 0n;
  const fixedLeg = p.open.side === Side.PAY_FIXED ? -p.cash : p.cash;
  const fixed = ((fixedLeg - entry) * BigInt(elapsed)) / BigInt(p.expiry - from);
  return p.open.side === Side.PAY_FIXED ? floating - fixed : fixed - floating;
}
