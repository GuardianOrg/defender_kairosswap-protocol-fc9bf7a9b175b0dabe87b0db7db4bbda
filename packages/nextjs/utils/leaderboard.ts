import {
  type BookFill,
  type BookKind,
  type BookSeries,
  bookPositions,
  bookSeriesKey,
  takerOpened,
} from "./orderBookTrades";
import { formatUnits } from "viem";

/**
 * The all-time leaderboard: the Krystals game. Every wallet that has traded where Krystals are earned (swaps and
 * Predict trades on the order books, `krystals_config.ts`), ranked by its Krystals, claimed or still to claim, with its trading
 * as metrics both venues share: positions, volume, collateral and how long collateral was held, the inputs Season 1
 * weighs (krystals/season1.ts). A Predict trade is read as `orderBookTrades.ts` reads it for Krystals: a position a
 * taker trade opened (makers earn nothing for now, as SwapCore's LPs don't).
 *
 * Also the Season 0 Points scorer (`scorePoints`), the board's ranking before Krystals: collateral-days ×
 * `POINTS_PER_COLLATERAL_DAY`, frozen at Season 1's T0 and converted into the Krystals head start (krystals/season0.ts).
 *
 * Credit goes to the wallet that opened a position: a swap's `originalBuyer`, a Predict trade's taker. Wrapping or
 * transferring a swap does not move its history.
 *
 * Pure and import-light so `leaderboard.test.ts` runs under plain tsx.
 */

export const SECONDS_PER_DAY = 86_400;

/** Season 0: points earned per $1 of collateral held for one day. */
export const POINTS_PER_COLLATERAL_DAY = 10;

/** Compact display for points and Krystals (e.g. "118.5K"). */
export const pointsFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** One indexed swap as the leaderboard reads it. Amounts are raw swap-token units. */
export interface LeaderboardSwap {
  /** `originalBuyer`, lowercased. */
  trader: string;
  /** Swap token, lowercased. */
  token: string;
  notionalAmount: string;
  /** Buyer collateral at entry — excludes the protocol fee and the prefunded liquidation bounty. */
  buyerCollateral: string;
  entryTimestamp: number;
  swapTerm: number;
  /** "open" | "expired" | "earlyExit" | "liquidated" */
  status: string;
  closedTimestamp: number | null;
}

export interface LeaderboardPricing {
  /** ERC20 decimals of a (lowercased) token; undefined when unknown. */
  decimals: (token: string) => number | undefined;
  /** USD per whole token. */
  usdPrice: (token: string) => number;
}

/** A wallet's Season 0 Points: collateral-days × `POINTS_PER_COLLATERAL_DAY` over its swaps. */
export interface PointsEntry {
  rank: number;
  trader: string;
  swapCount: number;
  /** Swaps still adding to Score: open and not yet at maturity. */
  liveCount: number;
  notionalUsd: number;
  /** Lifetime buyer collateral at entry — the same base Score is built on. */
  collateralUsd: number;
  /** Collateral-days × `POINTS_PER_COLLATERAL_DAY`. */
  score: number;
  /** Points per day the live swaps are currently adding. */
  accrualPerDay: number;
  /** Collateral-weighted days held (collateral-days ÷ Collateral). Null without collateral. */
  avgHoldDays: number | null;
}

/**
 * Seconds a swap has counted toward Score as of `nowSec`: from entry to its close, capped at
 * maturity — so a swap past maturity but not yet settled stops accruing, and a settlement
 * that lands late adds nothing. Never negative.
 */
export const heldSeconds = (entry: number, term: number, closedTs: number | null, nowSec: number): number =>
  Math.max(0, Math.min(closedTs ?? nowSec, entry + term) - entry);

const toUsd = (raw: bigint, decimals: number, price: number): number => Number(formatUnits(raw, decimals)) * price;

/** Tokens among `swaps` with no known decimals — any such swap cannot be valued. */
export function unpricedTokens(swaps: readonly LeaderboardSwap[], pricing: LeaderboardPricing): string[] {
  return [...new Set(swaps.map(swap => swap.token))].filter(token => pricing.decimals(token) === undefined);
}

/**
 * Season 0 Points (Score): Σ over a wallet's swaps of buyer collateral (USD) × days the swap was held, where a swap is
 * held from entry until it closes (settlement, early exit or liquidation) or reaches maturity, whichever comes first —
 * scaled by `POINTS_PER_COLLATERAL_DAY`. Collateral rather than notional on purpose: effective leverage differs by
 * orders of magnitude across terms (a 1D market backs hundreds of times more notional per dollar of collateral than a
 * 90D one), so notional-days would rank whoever rolls 1D positions, not whoever commits the most capital for the
 * longest.
 *
 * Ranked Score descending, then collateral descending, then address — a total order. A swap whose token has no known
 * decimals cannot be valued and is left out; callers check `unpricedTokens` first so that never happens silently.
 * Season 0 is closed: krystals/season0.ts runs this as of T0, and it must keep returning the Points published then.
 */
export function scorePoints(
  swaps: readonly LeaderboardSwap[],
  pricing: LeaderboardPricing,
  nowSec: number,
): PointsEntry[] {
  const byTrader = new Map<string, PointsEntry>();

  for (const swap of swaps) {
    const decimals = pricing.decimals(swap.token);
    if (decimals === undefined) continue;
    const price = pricing.usdPrice(swap.token);

    let entry = byTrader.get(swap.trader);
    if (!entry) {
      entry = {
        rank: 0,
        trader: swap.trader,
        swapCount: 0,
        liveCount: 0,
        notionalUsd: 0,
        collateralUsd: 0,
        score: 0,
        accrualPerDay: 0,
        avgHoldDays: null,
      };
      byTrader.set(swap.trader, entry);
    }

    const collateralUsd = toUsd(BigInt(swap.buyerCollateral || 0), decimals, price);
    const closedTs = swap.status === "open" ? null : swap.closedTimestamp;
    entry.swapCount += 1;
    entry.notionalUsd += toUsd(BigInt(swap.notionalAmount || 0), decimals, price);
    entry.collateralUsd += collateralUsd;
    entry.score +=
      (POINTS_PER_COLLATERAL_DAY * collateralUsd * heldSeconds(swap.entryTimestamp, swap.swapTerm, closedTs, nowSec)) /
      SECONDS_PER_DAY;

    if (swap.status === "open" && nowSec < swap.entryTimestamp + swap.swapTerm) {
      entry.liveCount += 1;
      entry.accrualPerDay += POINTS_PER_COLLATERAL_DAY * collateralUsd;
    }
  }

  const entries = [...byTrader.values()];
  for (const entry of entries) {
    entry.avgHoldDays = entry.collateralUsd > 0 ? entry.score / POINTS_PER_COLLATERAL_DAY / entry.collateralUsd : null;
  }
  entries.sort(
    (a, b) =>
      b.score - a.score ||
      b.collateralUsd - a.collateralUsd ||
      (a.trader < b.trader ? -1 : a.trader > b.trader ? 1 : 0),
  );
  entries.forEach((entry, i) => {
    entry.rank = i + 1;
  });
  return entries;
}

// ─── The all-time board ──────────────────────────────────────────────────────────────────────────

/**
 * One position on the board: a swap, or a Predict trade (an opening taker trade, or the part of it a later trade
 * closed). It counts from `start` to `end`: its close, or its maturity (a swap's term, a series' expiry) while open.
 */
export interface BoardPosition {
  trader: string;
  source: "swap" | "predict";
  /** The trade that opened it: a Predict trade closed in parts is still one trade. */
  trade: string;
  collateralUsd: number;
  start: number;
  end: number;
  /** Not closed yet: live until `end`. */
  open: boolean;
}

/** Positions plus each wallet's traded notional (wallet, USD), from one venue. */
export interface BoardActivity {
  positions: BoardPosition[];
  volume: [string, number][];
}

/** A swap as the board reads it: its id tells two otherwise identical swaps apart. */
export type BoardSwap = LeaderboardSwap & { swapId: string };

/**
 * Swaps as board positions: buyer collateral at entry, held from entry to its close capped at maturity (to maturity
 * while open). A swap trades its notional once, when opened. A swap whose token has no known decimals cannot be valued
 * and is left out; callers check `unpricedTokens` first so that never happens silently.
 */
export function swapActivity(swaps: readonly BoardSwap[], pricing: LeaderboardPricing): BoardActivity {
  const positions: BoardPosition[] = [];
  const volume: [string, number][] = [];
  for (const swap of swaps) {
    const decimals = pricing.decimals(swap.token);
    if (decimals === undefined) continue;
    const price = pricing.usdPrice(swap.token);
    const maturity = swap.entryTimestamp + swap.swapTerm;
    const open = swap.status === "open";
    positions.push({
      trader: swap.trader,
      source: "swap",
      trade: swap.swapId,
      collateralUsd: toUsd(BigInt(swap.buyerCollateral || 0), decimals, price),
      start: swap.entryTimestamp,
      end: Math.min(open ? maturity : (swap.closedTimestamp ?? maturity), maturity),
      open,
    });
    volume.push([swap.trader, toUsd(BigInt(swap.notionalAmount || 0), decimals, price)]);
  }
  return { positions, volume };
}

/** An order book the board reads: its kind and its collateral's decimals. Its collateral is USDC, at $1. */
export interface BoardBook {
  kind: BookKind;
  decimals: number;
}

/**
 * Predict trades as board positions, read as Krystals reads them (krystals/season1.ts `orderBookPositions`): only
 * positions a taker trade opened, collateral is the margin the book holds for each, held from the trade to its close
 * or the series' expiry. Volume is every fill for its taker, so opening and closing a trade both count, as on the
 * Horizon Quest board. Fills on a book not in `books` are left out; a fill whose series is missing throws.
 */
export function predictActivity(
  fills: readonly BookFill[],
  series: readonly (BookSeries & { book: string; expiry: number })[],
  books: Readonly<Record<string, BoardBook>>,
): BoardActivity {
  const usd = (book: string, raw: bigint) => Number(formatUnits(raw, books[book].decimals));
  const known = fills.filter(f => books[f.book] !== undefined);
  const seriesByKey = new Map(series.map(s => [bookSeriesKey(s.book, s.expiry), s]));
  const positions: BoardPosition[] = bookPositions(known, book => books[book]?.kind, seriesByKey)
    .filter(takerOpened)
    .map(p => ({
      trader: p.account,
      source: "predict",
      trade: p.open.id,
      collateralUsd: usd(p.book, p.margin),
      start: p.open.timestamp,
      end: p.close ? p.close.timestamp : p.expiry,
      // What a close leaves within 10 ppm of the trade (index drift between blocks) is dust, not a position still
      // open, as TradeSuccess.offsetOf judges it.
      open: p.close === null && p.units * 100_000n > p.open.units,
    }));
  const volume = known.map((f): [string, number] => [f.taker, usd(f.book, BigInt(f.notional))]);
  return { positions, volume };
}

export interface LeaderboardEntry {
  rank: number;
  trader: string;
  /** Its Krystals, whole: claimed plus still to claim. What the board ranks by. */
  krystals: number;
  /** Claimed: the wallet's KTK. */
  krystalsClaimed: number;
  /** Credited at the current root and not claimed yet. */
  krystalsClaimable: number;
  /** Krystals a day at the wallet's rate over the last scored period; null when not published. */
  earningPerDay: number | null;
  swapCount: number;
  /** Predict trades the wallet opened as a taker. */
  predictCount: number;
  /** Positions still running: open and before maturity or expiry. */
  liveCount: number;
  /** Swaps' notional when opened, plus every Predict fill the wallet took. */
  volumeUsd: number;
  /** Swaps' buyer collateral at entry, plus the margin each Predict trade held. */
  collateralUsd: number;
  /** Σ collateral × days held, as of the scoring time. */
  collateralDays: number;
  /** Collateral-weighted days held (collateral-days ÷ Collateral). Null without collateral. */
  avgHoldDays: number | null;
}

/** Positions a wallet opened, both venues. */
export const positionCount = (entry: Pick<LeaderboardEntry, "swapCount" | "predictCount">) =>
  entry.swapCount + entry.predictCount;

export interface KrystalsStanding {
  /** Lowercased wallet → Krystals claimed (whole Krystals). */
  claimed: ReadonlyMap<string, number>;
  /** Lowercased wallet → Krystals credited at the current root and not claimed yet (whole Krystals). */
  claimable: ReadonlyMap<string, number>;
  /** Lowercased wallet → Krystals a day at its last period's rate; null when not published. */
  earningPerDay: ReadonlyMap<string, number> | null;
}

/**
 * Aggregate every venue's activity per wallet and rank the wallets that traded: Krystals (claimed + claimable) descending, then
 * collateral-days, then volume, then address, a total order so equal standings rank the same way on every load. Only
 * activity puts a wallet on the board: one holding Krystals that has never traded on any venue is not on it.
 */
export function buildLeaderboard(
  activity: readonly BoardActivity[],
  krystals: KrystalsStanding,
  nowSec: number,
): LeaderboardEntry[] {
  const byTrader = new Map<string, LeaderboardEntry>();
  const trades = new Map<string, Set<string>>(); // trader → `${source}:${trade}` it opened
  const entry = (trader: string): LeaderboardEntry => {
    let e = byTrader.get(trader);
    if (!e) {
      e = {
        rank: 0,
        trader,
        krystals: (krystals.claimed.get(trader) ?? 0) + (krystals.claimable.get(trader) ?? 0),
        krystalsClaimed: krystals.claimed.get(trader) ?? 0,
        krystalsClaimable: krystals.claimable.get(trader) ?? 0,
        earningPerDay: krystals.earningPerDay === null ? null : (krystals.earningPerDay.get(trader) ?? 0),
        swapCount: 0,
        predictCount: 0,
        liveCount: 0,
        volumeUsd: 0,
        collateralUsd: 0,
        collateralDays: 0,
        avgHoldDays: null,
      };
      byTrader.set(trader, e);
      trades.set(trader, new Set());
    }
    return e;
  };

  for (const { positions, volume } of activity) {
    for (const [trader, usd] of volume) entry(trader).volumeUsd += usd;
    for (const p of positions) {
      const e = entry(p.trader);
      const opened = trades.get(p.trader)!;
      const key = `${p.source}:${p.trade}`;
      if (!opened.has(key)) {
        opened.add(key);
        if (p.source === "swap") e.swapCount += 1;
        else e.predictCount += 1;
      }
      e.collateralUsd += p.collateralUsd;
      e.collateralDays += (p.collateralUsd * Math.max(0, Math.min(p.end, nowSec) - p.start)) / SECONDS_PER_DAY;
      if (p.open && nowSec < p.end) e.liveCount += 1;
    }
  }

  const entries = [...byTrader.values()];
  for (const e of entries) e.avgHoldDays = e.collateralUsd > 0 ? e.collateralDays / e.collateralUsd : null;
  entries.sort(
    (a, b) =>
      b.krystals - a.krystals ||
      b.collateralDays - a.collateralDays ||
      b.volumeUsd - a.volumeUsd ||
      (a.trader < b.trader ? -1 : a.trader > b.trader ? 1 : 0),
  );
  entries.forEach((e, i) => {
    e.rank = i + 1;
  });
  return entries;
}

/**
 * How many ranks the board shows. The single knob for the board's size; the connected wallet's
 * own row is added below these whenever it isn't among them.
 */
export const LEADERBOARD_SIZE = 10;

/** A connected wallet that hasn't traded where Krystals are earned: shown, but it has no rank. */
export interface UnrankedRow {
  trader: string;
  rank: null;
}

export interface DisplayRows {
  /** The first `limit` ranks. */
  top: LeaderboardEntry[];
  /** The connected wallet's row when it isn't in `top`: its real entry, or unranked. Null when no wallet or already in `top`. */
  own: LeaderboardEntry | UnrankedRow | null;
}

/** The rows to render: the top `limit`, and the connected wallet's own row when it isn't among them. */
export function selectDisplayRows(
  entries: readonly LeaderboardEntry[],
  me: string | undefined,
  limit: number,
): DisplayRows {
  const top = entries.slice(0, limit);
  if (!me) return { top, own: null };
  const trader = me.toLowerCase();
  const mine = entries.find(entry => entry.trader === trader);
  if (!mine) return { top, own: { trader, rank: null } };
  return { top, own: mine.rank > limit ? mine : null };
}

/** Every ranked entry as CSV (Krystals, USD and days to two places). */
export function leaderboardCsv(entries: readonly LeaderboardEntry[]): string {
  const header = [
    "Rank",
    "Trader",
    "Krystals",
    "Claimed",
    "Claimable",
    "Earning_Per_Day",
    "Positions",
    "Swaps",
    "Predict_Trades",
    "Live_Positions",
    "Volume_USD",
    "Collateral_USD",
    "Avg_Hold_Days",
  ];
  const rows = entries.map(entry =>
    [
      entry.rank,
      entry.trader,
      entry.krystals.toFixed(2),
      entry.krystalsClaimed.toFixed(2),
      entry.krystalsClaimable.toFixed(2),
      entry.earningPerDay === null ? "" : entry.earningPerDay.toFixed(2),
      positionCount(entry),
      entry.swapCount,
      entry.predictCount,
      entry.liveCount,
      entry.volumeUsd.toFixed(2),
      entry.collateralUsd.toFixed(2),
      entry.avgHoldDays === null ? "" : entry.avgHoldDays.toFixed(2),
    ].join(","),
  );
  return [header.join(","), ...rows].join("\n");
}
