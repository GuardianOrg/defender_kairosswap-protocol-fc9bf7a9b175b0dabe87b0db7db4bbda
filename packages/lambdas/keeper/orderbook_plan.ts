/**
 * Rate order book upkeep decisions, kept free of RPC so they can be tested: which series to finalize, whether a
 * band checkpoint is due, which series to open, and when to alert. Times are unix seconds from the latest block.
 */

import { isFirstRunAfter } from "./rate_updown_plan";

/**
 * Ended series checked for finalizing, newest first. Eight covers a daily book's 7-day ORACLE_FAILURE_GRACE, after
 * which a series whose index never arrived settles on its fallback: a shorter look-back would lose it first.
 */
export const FINALIZE_LOOKBACK = 8;
/** Alert when a series that may open is still unopened this long after it became openable. */
export const OPEN_ALERT_SEC = 30n * 60n;
/** Alert when a series is still not finalized this long after its expiry. */
export const FINALIZE_ALERT_SEC = 2n * 3_600n;

/** A book's series schedule: its `seriesSpacing`, `expiryOffset`, `seriesLength` and `cutoff`. */
export interface SeriesTiming {
  spacing: bigint;
  offset: bigint;
  length: bigint;
  cutoff: bigint;
}

/** What the upkeep reads of one series. */
export interface SeriesState {
  expiry: bigint;
  /** 0 until the series opens. */
  openedAt: bigint;
  finalized: boolean;
}

export interface BookState {
  now: bigint;
  timing: SeriesTiming;
  /** The series at `endedExpiries(now, timing)`. */
  ended: SeriesState[];
  /** The series at `openableExpiries(now, timing)`. */
  openable: SeriesState[];
  paused: boolean;
  /** A cumulative-index book records band checkpoints; a funding book doesn't. */
  cumulative: boolean;
  /** The latest band checkpoint's time (0 for none, or a funding book). */
  lastCheckpoint: bigint;
  checkpointEverySec: bigint;
}

export interface BookPlan {
  finalize: bigint[];
  open: bigint[];
  checkpoint: boolean;
  alerts: string[];
}

/** The first expiry strictly after `t`. */
export function firstExpiryAfter(t: bigint, { spacing, offset }: SeriesTiming): bigint {
  if (t < offset) return offset;
  return offset + ((t - offset) / spacing + 1n) * spacing;
}

/** The latest `FINALIZE_LOOKBACK` expiries at or before `now`, newest first. */
export function endedExpiries(now: bigint, timing: SeriesTiming): bigint[] {
  const expiries: bigint[] = [];
  for (
    let e = firstExpiryAfter(now, timing) - timing.spacing;
    expiries.length < FINALIZE_LOOKBACK;
    e -= timing.spacing
  ) {
    if (e < timing.offset) break;
    expiries.push(e);
  }
  return expiries;
}

/**
 * Expiries whose series may open now (opening is allowed `seriesLength` before expiry) and still has trading time
 * left (the book refuses to open one inside its cutoff). With `seriesLength` longer than the spacing this includes
 * the next day's series while today's still trades.
 */
export function openableExpiries(now: bigint, timing: SeriesTiming): bigint[] {
  const expiries: bigint[] = [];
  for (let e = firstExpiryAfter(now, timing); e - timing.length <= now; e += timing.spacing) {
    if (e - now > timing.cutoff) expiries.push(e);
  }
  return expiries;
}

const utc = (t: bigint) => new Date(Number(t) * 1000).toISOString();

/**
 * What to do for one book this run. A checkpoint is planned whenever one is due, even beside an open: until a
 * fresh book has one 12–48h old its opens revert (NoBandCheckpoint), so the checkpoint can't wait for them. After
 * an open that lands first, `poke()` returns false (opening recorded one) and nothing is sent. A paused book opens
 * nothing (it can still finalize) and raises no open alert.
 */
export function planBook(state: BookState): BookPlan {
  const { now, timing } = state;
  const finalize = state.ended.filter(s => s.openedAt !== 0n && !s.finalized).map(s => s.expiry);
  const unopened = state.paused ? [] : state.openable.filter(s => s.openedAt === 0n);
  const open = unopened.map(s => s.expiry);
  const checkpoint =
    state.cumulative && (state.lastCheckpoint === 0n || now >= state.lastCheckpoint + state.checkpointEverySec);

  const alerts: string[] = [];
  for (const s of unopened) {
    if (isFirstRunAfter(s.expiry - timing.length + OPEN_ALERT_SEC, now)) {
      alerts.push(`series ending ${utc(s.expiry)} is still not open ${OPEN_ALERT_SEC / 60n} min after it could open`);
    }
  }
  for (const s of state.ended) {
    if (s.openedAt !== 0n && !s.finalized && isFirstRunAfter(s.expiry + FINALIZE_ALERT_SEC, now)) {
      alerts.push(`series ended ${utc(s.expiry)} is still not finalized ${FINALIZE_ALERT_SEC / 3_600n}h later`);
    }
  }
  return { finalize, open, checkpoint, alerts };
}
