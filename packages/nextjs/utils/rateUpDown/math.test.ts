/**
 * Run: pnpm test:rate-updown
 *
 * Mirrors RateUpDown (packages/hardhat/contracts/updown/RateUpDown.sol). Vectors come from the user's worked
 * examples and from test-foundry/updown/RateUpDown.t.sol (named after the Forge test they reproduce). `History` below
 * models the contract's checkpoint storage (the constructor's genesis checkpoint, then `_record`'s gap links) and
 * `hourlyRatesOf` copies `hourlyRates` integer for integer. It is checked against the rule written from first
 * principles (`referenceRates`) on random histories, then replays the Forge suite's rate paths, so the page code under
 * test (dayRange, roundStanding, resolve, ...) sees exactly the hourlyRates the contract returns.
 */
import {
  STATUS_LABEL,
  formatAmount,
  formatCountdown,
  formatMultiple,
  formatRate,
  formatRateDiff,
  formatRateRange,
  formatReadingWindow,
  formatUtcDay,
  formatUtcTime,
  refundText,
} from "./format";
import {
  CHECKPOINT_WINDOW,
  DAY,
  HOUR,
  KEEPER_GRACE,
  OUTCOME,
  READINGS_PER_DAY,
  READING_GRACE,
  RoundRates,
  SETTLE_LOOKBACK,
  TIE_BAND,
  WAD,
  betStatus,
  canSettle,
  checkpointRecordableNow,
  closedMedians,
  dayKnown,
  dayRange,
  direction,
  feeOf,
  filledHours,
  hourStart,
  inPokeLookback,
  isBounded,
  isClosed,
  isNoReadingTie,
  isOpenStake,
  latestSettleable,
  multipleWad,
  nextReadingHour,
  openRound,
  openRoundPools,
  payoutIfWins,
  previewBet,
  recentRounds,
  remainingCap,
  resolve,
  roundRates,
  roundSchedule,
  roundStanding,
  roundsAwaitingReading,
  roundsUsingHour,
  settledPayout,
  settledRefundReason,
  upShareBps,
  updateReasons,
} from "./math";

let failures = 0;
const show = (v: unknown) =>
  typeof v === "bigint" ? `${v}n` : JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (label: string, got: unknown, want: unknown) => {
  const g = show(got);
  const w = show(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label}${ok ? "" : `  got=${g} want=${w}`}`);
};
/** |got − want| <= tol (the Forge suite's assertApproxEqAbs). */
const near = (label: string, got: bigint, want: bigint, tol = 10n ** 6n) => {
  const ok = (got > want ? got - want : want - got) <= tol;
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${label}${ok ? "" : `  got=${got}n want≈${want}n`}`);
};

const USDC = 10n ** 6n;
const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const FEE = 300n; // 3% of the losing pool
const PCT = 10n ** 16n; // 1% APR in WAD
const BP = 10n ** 14n;
const MAX_UINT = 2n ** 256n - 1n;
const R = 2 * READINGS_PER_DAY;

// The Forge suite's clock: DAY0 = 2026-01-01 00:00 UTC, round T locks 2026-01-02 12:00 UTC.
const DAY0 = 1_767_225_600;
const T = DAY0 + DAY + 12 * HOUR;
const BET_AT = DAY0 + 18 * HOUR;
const SETTLE_AT = T + 2 * DAY + CHECKPOINT_WINDOW + 1;

/** A deterministic xorshift32, so every run checks the same cases. */
const rng = (seed: number) => {
  let x = seed >>> 0 || 1;
  return (max: number) => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x % max;
  };
};

// ─── The contract's checkpoints and hourlyRates, mirrored ──────────────
const YEAR_S = 365n * 86_400n;
type Checkpoint = { timestamp: bigint; index: bigint; curveChanged: boolean; prevGap: number; nextGap: number };

/** RateUpDown's checkpoint storage: the genesis checkpoint at deploy, then `_record` linking each to the one before. */
class History {
  readonly cps = new Map<number, Checkpoint>();
  readonly genesis: number;
  lastHour: number;
  constructor(genesisHour: number, index: bigint, timestamp = genesisHour) {
    this.genesis = genesisHour;
    this.lastHour = genesisHour;
    this.cps.set(genesisHour, { timestamp: BigInt(timestamp), index, curveChanged: false, prevGap: 0, nextGap: 0 });
  }
  record(hour: number, index: bigint, timestamp = hour + 60, curveChanged = false): this {
    if (hour <= this.lastHour) throw new Error(`record ${hour} after ${this.lastHour}`);
    const gap = (hour - this.lastHour) / HOUR;
    this.cps.get(this.lastHour)!.nextGap = gap;
    this.cps.set(hour, { timestamp: BigInt(timestamp), index, curveChanged, prevGap: gap, nextGap: 0 });
    this.lastHour = hour;
    return this;
  }
  /** The history as it stood when `hour` was the latest checkpoint. */
  upTo(hour: number): History {
    const keys = [...this.cps.keys()].filter(k => k <= hour).sort((a, b) => a - b);
    const g = this.cps.get(keys[0])!;
    const h = new History(keys[0], g.index, Number(g.timestamp));
    for (const k of keys.slice(1)) {
      const c = this.cps.get(k)!;
      h.record(k, c.index, Number(c.timestamp), c.curveChanged);
    }
    return h;
  }
}

/** RateUpDown._rate: the simple APR between two checkpoints, floored like Math.mulDiv. */
const rateOf = (a: Checkpoint, b: Checkpoint): bigint =>
  ((b.index - a.index) * YEAR_S * WAD) / (a.index * (b.timestamp - a.timestamp));

const noRates = (): RoundRates => ({ rates: Array(R).fill(0n), known: 0, filled1: 0, filled2: 0, curveChanged: false });

/** RateUpDown.hourlyRates, line for line. Bit i of `recorded`: checkpoint t + i hours is recorded. */
const hourlyRatesOf = (h: History, t: number): RoundRates => {
  const rates: bigint[] = Array(R).fill(0n);
  let known = 0;
  let aHour = t;
  let a = h.cps.get(t);
  let recorded = a ? 1n : 0n;
  let curveChanged = a?.curveChanged ?? false;
  for (let i = 1; i <= R; i++) {
    const hour = t + i * HOUR;
    const b = h.cps.get(hour);
    if (!b) continue;
    recorded |= 1n << BigInt(i);
    if (!a) {
      if (b.prevGap === 0) return noRates(); // b is genesis: t predates the market
      aHour = hour - b.prevGap * HOUR;
      a = h.cps.get(aHour)!;
    }
    if (b.curveChanged) curveChanged = true;
    const rate = rateOf(a, b);
    for (; known < i; known++) rates[known] = rate;
    a = b;
    aHour = hour;
  }
  if (known < R && a && a.nextGap !== 0) {
    const c = h.cps.get(aHour + a.nextGap * HOUR)!;
    if (c.curveChanged) curveChanged = true;
    const rate = rateOf(a, c);
    for (; known < R; known++) rates[known] = rate;
  }
  let filled1 = 0;
  let filled2 = 0;
  for (let j = 0; j < known; j++) {
    if (((recorded >> BigInt(j)) & 3n) !== 3n) {
      if (j < READINGS_PER_DAY) filled1++;
      else filled2++;
    }
  }
  return { rates, known, filled1, filled2, curveChanged };
};

/**
 * The rule from first principles (spec §1.1, scratchpad check_final.py): hour j's rate spans the last recorded
 * checkpoint at or before t + j h to the first one after it; known is the prefix that has both, or 48 once closed;
 * a closed round with no checkpoint inside it has one stretch for all 48 hours (nothing, a tie); the curve flag is
 * every recorded checkpoint from t whose stretch reaches back before t + 48h.
 */
const referenceRates = (h: History, t: number): RoundRates => {
  if (t < h.genesis) return noRates(); // a round that predates the market: nothing, and no revert
  const hours = [...h.cps.keys()].sort((a, b) => a - b);
  const end = t + 2 * DAY;
  if (h.lastHour >= end && !hours.some(k => k >= t && k <= end)) return noRates();
  const r = noRates();
  for (let j = 0; j < R; j++) {
    const at = t + j * HOUR;
    const p = hours.filter(k => k <= at).pop()!;
    const c = hours.find(k => k > at);
    if (c === undefined) break;
    r.rates[j] = rateOf(h.cps.get(p)!, h.cps.get(c)!);
    r.known++;
    if (c - p > HOUR) {
      if (j < READINGS_PER_DAY) r.filled1++;
      else r.filled2++;
    }
  }
  r.curveChanged = hours.some(k => {
    const c = h.cps.get(k)!;
    return k >= t && c.curveChanged && (k <= end || k - c.prevGap * HOUR < end);
  });
  return r;
};

// ─── The Forge suite's rate paths, replayed ─────────────────────────────

/**
 * RateUpDownBase: the market deploys at DAY0 00:00 (genesis, index 1e27) and the bets at BET_AT record that hour.
 * Then `_writePath`: checkpoints for hours firstHour … firstHour + rates.length, 60s into each hour, on an index that
 * accrues rates[k] between checkpoints k and k + 1 (a skipped hour still accrues; it just isn't recorded). `close`:
 * later hours recorded at the path's last rate (`_extend`).
 */
const writePath = (
  rates: bigint[],
  {
    skip = [],
    close = [],
    flags = [],
    firstHour = T,
  }: { skip?: number[]; close?: number[]; flags?: number[] } & {
    firstHour?: number;
  } = {},
): History => {
  const h = new History(DAY0, 10n ** 27n).record(BET_AT, 10n ** 27n, BET_AT);
  let index = 10n ** 27n;
  const accrue = (rate: bigint) => (index += (index * rate * 3600n) / (YEAR_S * WAD));
  let hour = firstHour;
  for (let k = 0; k <= rates.length; k++) {
    if (k > 0) accrue(rates[k - 1]);
    hour = firstHour + k * HOUR;
    if (!skip.includes(hour)) h.record(hour, index, hour + 60, flags.includes(hour));
  }
  for (const c of close) {
    for (; hour < c; hour += HOUR) accrue(rates[rates.length - 1]);
    h.record(c, index, c + 60, flags.includes(c));
  }
  return h;
};

/** Alice 100 Up, Bob 100 Down, the team's courtesy 50 a side: pools 150 / 150. */
const POOLS = { poolUp: usdc(150), poolDown: usdc(150) };
/** _settle for a closed round: its outcome, the medians and filled counts it stores. */
const settle = (h: History, pools = POOLS, t = T) => {
  const rates = hourlyRatesOf(h, t);
  const standing = roundStanding({ t, nowSec: t + 2 * DAY + DAY, lastHour: h.lastHour, rates, ...pools });
  if (standing.kind !== "result") throw new Error(`round ${t} is not closed`);
  const [filled1, filled2] = filledHours(t, t + 3 * DAY, h.lastHour, rates);
  return { ...standing.resolution, ...closedMedians(rates), filled1, filled2 };
};
const flatDays = (r1: bigint, r2: bigint) => Array.from({ length: R }, (_, i) => (i < READINGS_PER_DAY ? r1 : r2));
/** _alternatingPath: Day 1 alternates 4.00% / 4.07% (median 4.035%), Day 2 4.00% / 4.10% (median 4.05%). */
const alternating = Array.from({ length: R }, (_, i) =>
  i % 2 === 0 ? 4n * PCT : i < READINGS_PER_DAY ? 4n * PCT + 7n * BP : 4n * PCT + 10n * BP,
);
/** Rates 1 … 24% out of order (test_medianOfShuffledRates), then a flat Day 2. */
const shuffled = Array.from({ length: R }, (_, i) => (i < 24 ? BigInt(((i * 7) % 24) + 1) * PCT : 5n * PCT));

console.log("--- clock (test_openRoundIsNextNoonUtc, settle timing) ---");
eq("one second before noon", openRound(DAY0 + 12 * HOUR - 1), DAY0 + 12 * HOUR);
eq("at noon betting rolls to tomorrow (test_betAtLockGoesToNextRound)", openRound(DAY0 + 12 * HOUR), T);
eq("evening bet goes to tomorrow noon", openRound(BET_AT), T);
eq("midnight", openRound(DAY0), DAY0 + 12 * HOUR);
const sched = roundSchedule(T);
eq("betting opens 24h before", sched.bettingOpens, T - DAY);
eq("day 1", sched.day1, { start: T, end: T + DAY });
eq("day 2", sched.day2, { start: T + DAY, end: T + 2 * DAY });
eq("settles at T + 48h + 20min at the earliest", sched.settleAt, T + 2 * DAY + 20 * 60);
eq("recent rounds", recentRounds(T, 3), [T, T - DAY, T - 2 * DAY]);
eq("hour T is used by rounds T and T − 1d and T − 2d (its 49th)", roundsUsingHour(T), [T, T - DAY, T - 2 * DAY]);
eq("hour T + 5h by rounds T and T − 1d", roundsUsingHour(T + 5 * HOUR), [T, T - DAY]);
eq("hour T − 1h by rounds T − 1d and T − 2d", roundsUsingHour(T - HOUR), [T - DAY, T - 2 * DAY]);
eq("the next reading: this hour's window while it is open", nextReadingHour(T + 2 * DAY + 20 * 60), T + 2 * DAY);
eq("…the next hour's once it has closed", nextReadingHour(T + 2 * DAY + 20 * 60 + 1), T + 2 * DAY + HOUR);
eq("reading window text", formatReadingWindow(T + 2 * DAY + HOUR), "13:00–13:20 UTC");

console.log("--- constants ---");
eq("READING_GRACE = 5 days", READING_GRACE, 5 * DAY);
eq("TIE_BAND = 1bp of APR", TIE_BAND, 10n ** 14n);
eq("CHECKPOINT_WINDOW = 20 min", CHECKPOINT_WINDOW, 1200);

console.log("--- settling needs the closing checkpoint (test_missedClosingCheckpointWaits) ---");
{
  const closedAt = T + 2 * DAY; // the 12:00 checkpoint that ends Day 2
  const before = T + 2 * DAY - HOUR; // T + 48h missed: the latest is T + 47h
  eq("closed once a checkpoint at or after T + 48h exists", isClosed(T, closedAt), true);
  eq("…not with T + 47h the latest", isClosed(T, before), false);
  eq(
    "TooEarly at the window's last second, even when closed",
    canSettle(T, T + 2 * DAY + 20 * 60, closedAt, false),
    false,
  );
  eq("closed: settleable one second later", canSettle(T, SETTLE_AT, closedAt, false), true);
  eq("not closed and outside a window: AwaitingReading", canSettle(T, SETTLE_AT, before, false), false);
  eq(
    "inside a window a claim records the closing reading itself (checkpointDue)",
    canSettle(T, T + 2 * DAY + HOUR + 60, before, true),
    true,
  );
  eq("still waiting at T + 48h + READING_GRACE", canSettle(T, T + 2 * DAY + READING_GRACE, before, false), false);
  eq(
    "one second later it may refund (if the source still reads nothing usable)",
    canSettle(T, T + 2 * DAY + READING_GRACE + 1, before, false),
    true,
  );
  // MyBets and the claim simulation pass checkpointRecordableNow as checkpointDue: a claim that records the closing
  // reading itself must be mined inside the window, so it is not counted on in the window's last minute.
  const h = T + 2 * DAY + HOUR;
  eq("a claim can count on recording the reading until 13:18:59", checkpointRecordableNow(h + 19 * 60 - 1, true), true);
  eq("…not from 13:19:00 (it could be mined after 13:20)", checkpointRecordableNow(h + 19 * 60, true), false);
  eq("…nor when checkpointDue() is false", checkpointRecordableNow(h + 60, false), false);
  eq(
    "so the round waiting for that reading is not offered for claiming then",
    canSettle(T, h + 19 * 60, before, checkpointRecordableNow(h + 19 * 60, true)),
    false,
  );
}

console.log("--- hourlyRates mirror vs the rule from first principles (check_final.py cases) ---");
{
  const rand = rng(7);
  const counts = { closedInside: 0, closedEmpty: 0, open: 0, preGenesis: 0 };
  let mismatches = 0;
  let rangeChecks = 0;
  let rangeMisses = 0;
  let decidedFlips = 0;
  for (let trial = 0; trial < 400; trial++) {
    const g = DAY0 + rand(60) * HOUR;
    let index = 10n ** 27n;
    const h = new History(g, index, g + rand(3600));
    const horizon = g + [90, 250, 700][rand(3)] * HOUR;
    const p = [5, 30, 70, 95, 100][rand(5)];
    const pFlag = [0, 1, 10][rand(3)];
    const idle = rand(10) < 3;
    for (let hour = g + HOUR; hour < horizon; hour += HOUR) {
      if (idle && rand(50) === 0) hour += (24 + rand(376)) * HOUR;
      index += BigInt(rand(1_000_000_000)) * 10n ** 13n;
      if (rand(100) < p) h.record(hour, index, hour + rand(CHECKPOINT_WINDOW + 1), rand(100) < pFlag);
    }
    for (let t = DAY0; t < horizon; t += 5 * HOUR) {
      const got = hourlyRatesOf(h, t);
      const want = referenceRates(h, t);
      if (show(got) !== show(want)) mismatches++;
      if (t < g) counts.preGenesis++;
      else if (!isClosed(t, h.lastHour)) counts.open++;
      else if (got.known === 0) counts.closedEmpty++;
      else counts.closedInside++;
      // Seen earlier, with fewer checkpoints in: the known hours keep their rates, each day's final median lies in
      // the range given then, and a round "decided" then ends that way.
      if (t < g || !isClosed(t, h.lastHour) || got.known === 0) continue;
      const cut = t + rand((2 * DAY) / HOUR) * HOUR;
      const earlier = h.upTo(cut);
      if (isClosed(t, earlier.lastHour)) continue;
      const then = hourlyRatesOf(earlier, t);
      if (then.rates.slice(0, then.known).some((r, j) => r !== got.rates[j])) rangeMisses++;
      for (const day of [0, 1] as const) {
        const range = dayRange(then, day);
        const final = dayRange(got, day)!;
        rangeChecks++;
        if (range && (final.median < range.low || final.median > range.high)) rangeMisses++;
      }
      const standing = roundStanding({ t, nowSec: cut + 30 * 60, lastHour: earlier.lastHour, rates: then, ...POOLS });
      const final = settle(h, POOLS, t).outcome;
      if (standing.kind === "decided" && final !== standing.outcome && final !== OUTCOME.Refund) decidedFlips++;
    }
  }
  eq("the mirror matches the definition everywhere", mismatches, 0);
  eq(
    "…over closed, empty-closed, open and pre-genesis windows",
    Object.values(counts).every(n => n > 50),
    true,
  );
  console.log(`      (${JSON.stringify(counts)}, ${rangeChecks} earlier ranges)`);
  eq("known hours never change, and each day's median ends inside its earlier range", rangeMisses, 0);
  eq("a round decided early ends that way (unless the curve changes later)", decidedFlips, 0);
}

console.log("--- hourly rates and day ranges (contract vectors) ---");
{
  const full = hourlyRatesOf(writePath(shuffled), T);
  const day1 = dayRange(full, 0)!;
  eq("test_medianOfShuffledRates: all 48 known", full.known, R);
  near("…median 12.5%", day1.median, (125n * PCT) / 10n);
  eq(
    "…all 24 known: low = median = high",
    [day1.count, day1.low === day1.median, day1.high === day1.median],
    [24, true, true],
  );

  const gap = writePath(shuffled, { skip: [T + 5 * HOUR] });
  const g = hourlyRatesOf(gap, T);
  const twoHour = rateOf(gap.cps.get(T + 4 * HOUR)!, gap.cps.get(T + 6 * HOUR)!);
  eq(
    "test_missedHourSharesTheTwoHourAverage: hours 4 and 5 take rate(T + 4h, T + 6h)",
    [g.rates[4], g.rates[5]],
    [twoHour, twoHour],
  );
  eq(
    "…every other hour is its own",
    g.rates.every((r, j) => j === 4 || j === 5 || r === full.rates[j]),
    true,
  );
  eq("…filled 2 / 0, still 48 known", [g.filled1, g.filled2, g.known], [2, 0, R]);

  const prefix = writePath(shuffled.slice(0, 11));
  const p11 = hourlyRatesOf(prefix, T);
  eq("test_hourlyRatesKnownPrefix: 11 known", p11.known, 11);
  eq(
    "…the rest read 0 (not rates)",
    p11.rates.slice(11).every(r => r === 0n),
    true,
  );
  eq("…11 known: the range is unbounded", [dayRange(p11, 0)!.low, dayRange(p11, 0)!.high], [0n, MAX_UINT]);
  eq("…and so not bounded", isBounded(dayRange(p11, 0)), false);
  eq("…Day 2 has nothing yet", dayRange(p11, 1), null);
  const p15 = hourlyRatesOf(writePath(shuffled.slice(0, 11), { close: [T + 15 * HOUR] }), T);
  eq("…a checkpoint at T + 15h makes 15 known", p15.known, 15);
  eq("…hours 11 … 14 share one stretch", new Set(p15.rates.slice(11, 15)).size, 1);
  eq("…all four filled", p15.filled1, 4);

  // 22 of Day 1's 24 hours known: 1 … 24% without 11% and 18% (the last two hours of the shuffle).
  const r22 = hourlyRatesOf(writePath(shuffled.slice(0, 22)), T);
  const d22 = dayRange(r22, 0)!;
  eq("22 known", d22.count, 22);
  near("…median so far 12.5%", d22.median, (125n * PCT) / 10n);
  near("…could end as low as 11% (both unknown hours low)", d22.low, 11n * PCT);
  near("…or as high as 13.5% (both high)", d22.high, (135n * PCT) / 10n);
  eq("dayKnown", [dayKnown(r22, 0), dayKnown(full, 0), dayKnown(full, 1)], [false, true, true]);
  eq("roundRates decodes hourlyRates' return values", roundRates([Array(R).fill(7n), 48n, 2n, 3n, true]), {
    rates: Array(R).fill(7n),
    known: 48,
    filled1: 2,
    filled2: 3,
    curveChanged: true,
  });
}

console.log("--- settlement: a missed tick never refunds ---");
eq(
  "complete flat days, Up (test_pokeRecordsCheckpointsAndSettles)",
  settle(writePath(flatDays(4n * PCT, 5n * PCT))).outcome,
  OUTCOME.Up,
);
eq("Down (test_downRound)", settle(writePath(flatDays(5n * PCT, 4n * PCT))).outcome, OUTCOME.Down);
eq(
  "half a bp up is a tie (test_tieRefundsEveryone)",
  settle(writePath(flatDays(4n * PCT, 4n * PCT + BP / 2n))).outcome,
  OUTCOME.Tie,
);
eq(
  "half a bp down is a tie (test_downSideTie)",
  settle(writePath(flatDays(4n * PCT, 4n * PCT - BP / 2n))).outcome,
  OUTCOME.Tie,
);
eq(
  "two bp is a move (test_twoBasisPointsIsAMove)",
  settle(writePath(flatDays(4n * PCT, 4n * PCT + 2n * BP))).outcome,
  OUTCOME.Up,
);
{
  const spike = Array.from({ length: R }, (_, i) => (i >= 35 && i <= 37 ? 14n * PCT : 4n * PCT));
  eq("a three-hour spike is a tie (test_medianIgnoresShortSpike)", settle(writePath(spike)).outcome, OUTCOME.Tie);
}
{
  const s = settle(writePath(flatDays(4n * PCT, 5n * PCT), { skip: [T + 30 * HOUR] }));
  eq(
    "test_missedCheckpointStillResolvesAClearRound: Up, filled 0 / 2",
    [s.outcome, s.filled1, s.filled2],
    [OUTCOME.Up, 0, 2],
  );
}
{
  const s = settle(writePath(alternating, { skip: [T + 30 * HOUR] }));
  eq("test_missedCheckpointResolvesACloseRound: Up", s.outcome, OUTCOME.Up);
  eq("…medians 4.035% → 4.05001%", [s.median1, s.median2], [40349999999999999n, 40500093607305936n]);
}
eq("test_alternatingPathResolvesUpWhenComplete", settle(writePath(alternating)).outcome, OUTCOME.Up);
{
  const s = settle(writePath(alternating, { skip: [T, T + 2 * DAY], close: [T + 2 * DAY + HOUR] }));
  eq("test_edgeOmissionStillResolves: T and T + 48h missed, closed at T + 49h → Up", s.outcome, OUTCOME.Up);
  eq("…filled 1 / 1", [s.filled1, s.filled2], [1, 1]);
}
{
  const skip: number[] = [];
  for (let k = 1; k < R; k += 4) skip.push(T + k * HOUR, T + (k + 1) * HOUR);
  const s = settle(writePath(alternating, { skip }));
  // Merging hours dragged this 1.5bp round to the tie edge: whoever alone records can sway a close round.
  eq("test_selectiveOmissionStillResolves: Up", s.outcome, OUTCOME.Up);
  eq("…medians 4.02335% → 4.03335%", [s.median1, s.median2], [40233518112916049n, 40333519026160144n]);
  eq("…9.1e8 wei over the tie band", s.median2 - s.median1 - TIE_BAND, 913244095n);
}
{
  const outcomes = new Set<number>();
  for (let k = 0; k <= R; k++) {
    const close = k === R ? [T + 2 * DAY + HOUR] : [];
    outcomes.add(settle(writePath(alternating, { skip: [T + k * HOUR], close })).outcome);
  }
  eq("test_missedTickNeverRefunds: any one of the 49 checkpoints missed, still Up", [...outcomes], [OUTCOME.Up]);
}
{
  const half = writePath(flatDays(4n * PCT, 6n * PCT), {
    skip: Array.from({ length: 12 }, (_, i) => T + (37 + i) * HOUR),
    close: [T + 60 * HOUR],
  });
  const s = settle(half);
  eq("test_halfADayOfReadingsStillResolves: Day 2 cut at T + 37h, closed at T + 60h → Up", s.outcome, OUTCOME.Up);
  eq("…filled 0 / 12", [s.filled1, s.filled2], [0, 12]);
  eq("…median2 6.00024% (the long stretch compounds)", s.median2, 60002363132393083n);
}
{
  const empty = new History(DAY0, 10n ** 27n).record(BET_AT, 10n ** 27n, BET_AT).record(T + 2 * DAY + HOUR, 10n ** 27n);
  const rates = hourlyRatesOf(empty, T);
  const s = settle(empty);
  eq("test_noReadingInsideTheRoundTies: nothing known", rates.known, 0);
  eq("…Tie, medians 0 / 0, filled 24 / 24", s, {
    outcome: OUTCOME.Tie,
    median1: 0n,
    median2: 0n,
    filled1: 24,
    filled2: 24,
  });
  const flagged = new History(DAY0, 10n ** 27n)
    .record(BET_AT, 10n ** 27n, BET_AT)
    .record(T + 2 * DAY + HOUR, 10n ** 27n, T + 2 * DAY + HOUR + 60, true);
  eq("test_noReadingInsideTheRoundTiesEvenWithAClosingFlag", settle(flagged).outcome, OUTCOME.Tie);
}
eq("test_oneSidedRoundRefunds", settle(writePath(flatDays(4n * PCT, 5n * PCT)), { poolUp: usdc(100), poolDown: 0n }), {
  outcome: OUTCOME.Refund,
  reason: "one-sided",
  median1: 39999999999999999n,
  median2: 49999999999999999n,
  filled1: 0,
  filled2: 0,
});
console.log("--- curve flags: the checkpoints a round depends on ---");
{
  const path = flatDays(4n * PCT, 5n * PCT);
  const curve = (opts: Parameters<typeof writePath>[1]) => settle(writePath(path, opts)).reason ?? "resolves";
  eq("test_curveChangeDuringDay2Refunds", curve({ flags: [T + 30 * HOUR] }), "curve");
  eq("the lock checkpoint's flag counts (a change in the hour before lock)", curve({ flags: [T] }), "curve");
  eq(
    "test_curveChangeInTheClosingStretchRefunds: T + 48h missed, flag on T + 49h",
    curve({ skip: [T + 2 * DAY], close: [T + 2 * DAY + HOUR], flags: [T + 2 * DAY + HOUR] }),
    "curve",
  );
  eq(
    "test_curveChangeAfterTheClosingCheckpointDoesNotRefund",
    curve({ close: [T + 2 * DAY + HOUR], flags: [T + 2 * DAY + HOUR] }),
    "resolves",
  );
  eq(
    "test_curveChangeBeforeAMissedLockCheckpointRefunds: T missed, flag on T + 1h",
    curve({ skip: [T], flags: [T + HOUR] }),
    "curve",
  );
  eq(
    "test_flagOnTheCheckpointBeforeAMissedLockDoesNotCount: T missed, flag on T − 1h",
    curve({ skip: [T], firstHour: T - HOUR, close: [T + 2 * DAY], flags: [T - HOUR] }),
    "resolves",
  );
}
eq(
  "exactly the tie band is a move",
  resolve({ median1: 4n * PCT, median2: 4n * PCT + TIE_BAND, ...POOLS, curveChanged: false }).outcome,
  OUTCOME.Up,
);
eq(
  "a curve change refunds first",
  resolve({ median1: 4n * PCT, median2: 5n * PCT, poolUp: 0n, poolDown: usdc(1), curveChanged: true }),
  { outcome: OUTCOME.Refund, reason: "curve" },
);

console.log("--- a missed lock or closing checkpoint ---");
{
  const h = writePath(alternating, { skip: [T] });
  const r = hourlyRatesOf(h, T);
  eq(
    "test_missedLockCheckpointUsesTheOneBefore: hour 0 spans the bets' checkpoint to T + 1h",
    r.rates[0],
    rateOf(h.cps.get(BET_AT)!, h.cps.get(T + HOUR)!),
  );
  eq("…filled 1 / 0, same outcome as complete", [r.filled1, r.filled2, settle(h).outcome], [1, 0, OUTCOME.Up]);

  const waiting = writePath(alternating, { skip: [T + 2 * DAY] });
  const w = hourlyRatesOf(waiting, T);
  eq(
    "test_missedClosingCheckpointWaits: 47 hours known, not closed",
    [w.known, isClosed(T, waiting.lastHour)],
    [47, false],
  );
  eq(
    "…at SETTLE_AT it awaits its closing reading",
    roundStanding({ t: T, nowSec: SETTLE_AT, lastHour: waiting.lastHour, rates: w, ...POOLS }),
    { kind: "awaiting" },
  );
  const closed = writePath(alternating, { skip: [T + 2 * DAY], close: [T + 2 * DAY + HOUR] });
  const c = hourlyRatesOf(closed, T);
  eq(
    "…closed at T + 49h: hour 47 spans T + 47h … T + 49h",
    c.rates[47],
    rateOf(closed.cps.get(T + 47 * HOUR)!, closed.cps.get(T + 49 * HOUR)!),
  );
  eq(
    "…filled 0 / 1, and a result",
    [c.filled2, roundStanding({ t: T, nowSec: SETTLE_AT + HOUR, lastHour: closed.lastHour, rates: c, ...POOLS }).kind],
    [1, "result"],
  );
}

console.log("--- where a round stands ---");
{
  const midDay2 = T + DAY + 13 * HOUR + 30 * 60;
  const thirteen = writePath(flatDays(4n * PCT, 6n * PCT).slice(0, 24 + 13)); // Day 2: 13 of 24 hours so far
  const at = (h: History, nowSec: number, pools = POOLS) =>
    roundStanding({ t: T, nowSec, lastHour: h.lastHour, rates: hourlyRatesOf(h, T), ...pools });
  eq("Day 2 two points up after 13 hours: decided, the hours left can't undo it", at(thirteen, midDay2), {
    kind: "decided",
    outcome: OUTCOME.Up,
  });
  const six = writePath(flatDays(4n * PCT, 6n * PCT).slice(0, 24 + 6));
  eq("after 6 hours the lead is only 'so far'", at(six, T + DAY + 6 * HOUR + 30 * 60), {
    kind: "open",
    lead: "up",
    filled: 0,
  });
  // Checkpoints T + 31h … T + 33h missed; at T + 33h30m hours 30 … 33 can only take a gap's average.
  const gappy = writePath(flatDays(4n * PCT, 6n * PCT).slice(0, 24 + 6));
  const nowGap = T + DAY + 9 * HOUR + 30 * 60;
  eq("a trailing gap counts as filled once its windows close", at(gappy, nowGap), {
    kind: "open",
    lead: "up",
    filled: 4,
  });
  eq("…all in Day 2", filledHours(T, nowGap, gappy.lastHour, hourlyRatesOf(gappy, T)), [0, 4]);
  eq(
    "…none while the next window is still open",
    filledHours(T, T + DAY + 7 * HOUR + 20 * 60, gappy.lastHour, hourlyRatesOf(gappy, T)),
    [0, 0],
  );
  eq(
    "…the two hours either side of it once it closes unrecorded",
    filledHours(T, T + DAY + 7 * HOUR + 20 * 60 + 1, gappy.lastHour, hourlyRatesOf(gappy, T)),
    [0, 2],
  );
  const lockMissed = new History(DAY0, 10n ** 27n).record(BET_AT, 10n ** 27n, BET_AT);
  eq(
    "a missed lock checkpoint is filled as soon as its window closes",
    filledHours(T, T + CHECKPOINT_WINDOW + 1, lockMissed.lastHour, hourlyRatesOf(lockMissed, T)),
    [1, 0],
  );
  eq(
    "Day 1 only (Day 2 not started): no lead yet",
    at(writePath(flatDays(4n * PCT, 6n * PCT).slice(0, 5)), T + 5 * HOUR + 60),
    {
      kind: "open",
      lead: null,
      filled: 0,
    },
  );
  eq(
    "a curve change: certain refund",
    at(writePath(flatDays(4n * PCT, 6n * PCT).slice(0, 30), { flags: [T + 7 * HOUR] }), midDay2),
    {
      kind: "refund",
      reason: "curve",
    },
  );
  eq("one side empty: certain refund", at(six, midDay2, { poolUp: usdc(10), poolDown: 0n }), {
    kind: "refund",
    reason: "one-sided",
  });
  const complete = writePath(alternating);
  eq("closed at 12:00 (before settlement opens at 12:20): already the result", at(complete, T + 2 * DAY + 10 * 60), {
    kind: "result",
    resolution: { outcome: OUTCOME.Up },
  });
  eq("direction: half a bp is a tie", direction(4n * PCT, 4n * PCT + BP / 2n), "tie");
  eq("direction: exactly the band is up", direction(4n * PCT, 4n * PCT + TIE_BAND), "up");
  eq("direction: the band down is down", direction(4n * PCT + TIE_BAND, 4n * PCT), "down");
}

console.log("--- settled rounds: refund reasons and the no-reading tie ---");
{
  const r = { outcome: OUTCOME.Refund, curveChanged: false, poolUp: usdc(150), poolDown: usdc(150) };
  eq("curve first", settledRefundReason({ ...r, curveChanged: true, poolDown: 0n }), "curve");
  eq("one side empty", settledRefundReason({ ...r, poolDown: 0n }), "one-sided");
  eq("otherwise the source went dead (test_deadSourceRefundsAfterTheGrace)", settledRefundReason(r), "outage");
  eq("a tie is not a refund reason", settledRefundReason({ ...r, outcome: OUTCOME.Tie }), null);
  eq("text: outage", refundText("outage"), "the rate source gave no usable reading for 5 days after the round");
  eq("text: one-sided", refundText("one-sided"), "nobody bet on one side");

  const stored = (h: History) => {
    const s = settle(h);
    return { outcome: s.outcome, filled1: s.filled1, filled2: s.filled2, median1: s.median1, median2: s.median2 };
  };
  const empty = new History(DAY0, 10n ** 27n).record(BET_AT, 10n ** 27n, BET_AT).record(T + 2 * DAY + HOUR, 10n ** 27n);
  const everyOther = writePath(flatDays(4n * PCT, 4n * PCT), {
    skip: Array.from({ length: READINGS_PER_DAY }, (_, i) => T + (2 * i + 1) * HOUR),
  });
  const genuine = stored(everyOther);
  eq(
    "checkpoints every other hour: a genuine tie with every hour filled",
    [genuine.outcome, genuine.filled1, genuine.filled2],
    [OUTCOME.Tie, 24, 24],
  );
  eq("…is not the no-reading tie (its medians are rates)", isNoReadingTie(genuine), false);
  eq("no checkpoint inside the round: the no-reading tie", isNoReadingTie(stored(empty)), true);
  eq(
    "a refund with the same numbers is not a tie",
    isNoReadingTie({ ...stored(empty), outcome: OUTCOME.Refund }),
    false,
  );
}

console.log("--- when to offer Update market (poke) ---");
{
  const hour = T + 5 * HOUR;
  const pending = (t: number) => t === T;
  const ask = (
    nowSec: number,
    checkpointDue = true,
    dueRound = 0,
    roundPending: (t: number) => boolean | undefined = pending,
    lastHour = hourStart(nowSec) - HOUR,
  ) => updateReasons({ nowSec, checkpointDue, dueRound, lastHour, roundPending });
  eq("not in the keeper's first 5 minutes", ask(hour + 4 * 60 + 59).checkpoint, false);
  eq("after 5 minutes, if a round with bets uses the hour", ask(hour + 5 * 60).checkpoint, true);
  eq("not in the window's last minute", ask(hour + 19 * 60 + 1).checkpoint, false);
  eq("not when checkpointDue() is false", ask(hour + 10 * 60, false).checkpoint, false);
  eq("not when no round with bets uses the hour", ask(hour + 10 * 60, true, 0, () => false).checkpoint, false);
  eq("not while that is unknown", ask(hour + 10 * 60, true, 0, () => undefined).checkpoint, false);
  eq(
    "settle when dueRound() names a round the keeper has missed",
    ask(hour + 30 * 60, false, T - 3 * DAY).settle,
    true,
  );
  eq("nothing to settle", ask(hour + 30 * 60, false, 0), { checkpoint: false, settle: false, closing: [] });
  const ready = T + 2 * DAY + CHECKPOINT_WINDOW; // settleAt(T): 12:20 UTC
  eq("keeper grace is 15 minutes", KEEPER_GRACE, 15 * 60);
  eq("not before the keeper's next run has had its chance", ask(ready + KEEPER_GRACE, false, T).settle, false);
  eq("asks once it has", ask(ready + KEEPER_GRACE + 1, false, T).settle, true);
  // T + 48h was missed: at 13:10 the hour's checkpoint is round T's closing reading, though no round uses the hour.
  const late = T + 2 * DAY + HOUR + 10 * 60;
  eq("rounds awaiting their closing reading", roundsAwaitingReading(T + 2 * DAY + HOUR, T + 2 * DAY - HOUR), [T]);
  eq("…none once closed", roundsAwaitingReading(T + 2 * DAY + HOUR, T + 2 * DAY), []);
  eq("…the 12:00 checkpoint closes the round that ends then", roundsAwaitingReading(T + 2 * DAY, T + 2 * DAY - HOUR), [
    T,
  ]);
  eq(
    "…an idle week back, within dueRound()'s lookback",
    roundsAwaitingReading(T + 9 * DAY, T + HOUR).length,
    SETTLE_LOOKBACK,
  );
  eq(
    "a pending round waiting for its closing reading asks for the checkpoint",
    ask(late, true, 0, pending, T + 2 * DAY - HOUR),
    { checkpoint: true, settle: false, closing: [T] },
  );
  eq("…not once it is settled", ask(late, true, 0, () => false, T + 2 * DAY - HOUR).checkpoint, false);
}

console.log("--- which pending rounds poke() can reach (dueRound's lookback) ---");
{
  const ready = T + 2 * DAY + CHECKPOINT_WINDOW; // settleAt(T)
  eq("lookback mirrors the contract's SETTLE_LOOKBACK", SETTLE_LOOKBACK, 7);
  eq("at settleAt(T) the latest past its settlement time is the round before", latestSettleable(ready), T - DAY);
  eq("one second later it is T", latestSettleable(ready + 1), T);
  eq("still T until the next 12:20", latestSettleable(ready + DAY), T);
  eq("then T + 1d", latestSettleable(ready + DAY + 1), T + DAY);
  eq("T in reach once past its settlement time", inPokeLookback(T, ready + 1), true);
  eq("not before", inPokeLookback(T, ready), false);
  eq("the round before too", inPokeLookback(T - DAY, ready + 1), true);
  eq("the oldest in the lookback", inPokeLookback(T - (SETTLE_LOOKBACK - 1) * DAY, ready + 1), true);
  eq("one older: only a claim settles it", inPokeLookback(T - SETTLE_LOOKBACK * DAY, ready + 1), false);
  // test_waitingRoundsAreFoundUpToAWeekBack: five idle days later, round T + 2d is still found.
  eq("T + 2d found five idle days on", inPokeLookback(T + 2 * DAY, T + 7 * DAY + HOUR + 5 * 60), true);
  // test_roundsBeyondTheLookbackNeedAnExplicitSettle: at T + 9d 13:05, poke can't reach T.
  eq("T out of reach at T + 9d", inPokeLookback(T, T + 9 * DAY + HOUR + 5 * 60), false);
  eq("…but still reachable a day earlier", inPokeLookback(T, T + 8 * DAY + HOUR + 5 * 60), true);
}

console.log("--- worked examples: multiples move with the pools ---");
eq("fee is 3% floored", feeOf(usdc(50), FEE), usdc(1.5));
eq("fee floors dust", feeOf(33n, FEE), 0n);
eq("courtesy bets only, 50/50: 1.97x", multipleWad(usdc(50), usdc(50), FEE), (197n * WAD) / 100n);
const afterUp = previewBet({ amount: usdc(200), up: true, poolUp: usdc(50), poolDown: usdc(50), feeBps: FEE });
eq("200 on Up -> pools 250/50", [afterUp.poolUp, afterUp.poolDown], [usdc(250), usdc(50)]);
eq("then Up 1.194x", afterUp.multipleWad, (1194n * WAD) / 1000n);
eq("then Down 5.85x", multipleWad(afterUp.poolDown, afterUp.poolUp, FEE), (585n * WAD) / 100n);
eq("the 200 Up bet pays 238.8 if Up wins", afterUp.payout, usdc(238.8));
const afterDown = previewBet({ amount: usdc(100), up: false, poolUp: usdc(250), poolDown: usdc(50), feeBps: FEE });
eq("then 100 on Down -> 250/150", [afterDown.poolUp, afterDown.poolDown], [usdc(250), usdc(150)]);
eq("then Up 1.582x", multipleWad(usdc(250), usdc(150), FEE), (1582n * WAD) / 1000n);
eq("then Down 2.6166x (floored)", afterDown.multipleWad, 2616666666666666666n);
eq("the 100 Down bet pays 261.666666", afterDown.payout, 261_666_666n);
eq("empty side has no multiple", multipleWad(0n, usdc(50), FEE), null);
eq("a lone side gets its stake back", multipleWad(usdc(10), 0n, FEE), WAD);

console.log("--- your own bet moves your multiple ---");
const big = previewBet({ amount: usdc(1000), up: true, poolUp: usdc(50), poolDown: usdc(50), feeBps: FEE });
// (1050 + 50 − 1.5) / 1050
eq("1000 on a 50/50 Up pays 1.0461x, not 1.97x", big.multipleWad, 1_046_190_476_190_476_190n);
eq("so the bet returns 1046.190476", big.payout, 1_046_190_476n);
const topUp = previewBet({
  amount: usdc(50),
  up: true,
  poolUp: usdc(150),
  poolDown: usdc(350),
  feeBps: FEE,
  existingStake: usdc(100),
});
eq("top-up: pools 200/350", [topUp.poolUp, topUp.poolDown], [usdc(200), usdc(350)]);
eq("top-up alone pays 134.875", topUp.payout, usdc(134.875));
eq("whole Up stake (100 + 50) pays 404.625", topUp.totalPayout, usdc(404.625));

console.log("--- contract payout vectors ---");
// test_previewPayout: up 150 / down 350, alice 100 on Up.
eq(
  "test_previewPayout ifUp",
  payoutIfWins(usdc(100), usdc(150), usdc(350), FEE),
  (100n * USDC * usdc(489.5)) / usdc(150),
);
eq("payout of nothing is nothing", payoutIfWins(0n, usdc(150), usdc(350), FEE), 0n);
// test_upRoundPaysWinnersProRata: up 50 + 100 + 50 = 200, down 50 + 300 = 350, Up wins; fee 10.5.
const upRound = { outcome: OUTCOME.Up, poolUp: usdc(200), poolDown: usdc(350), fee: feeOf(usdc(350), FEE) };
eq("fee 10.5", upRound.fee, usdc(10.5));
eq("alice (100 Up) 269.75", settledPayout({ up: usdc(100), down: 0n }, upRound), usdc(269.75));
eq("carol (50 Up) 134.875", settledPayout({ up: usdc(50), down: 0n }, upRound), usdc(134.875));
eq("bob (300 Down) 0", settledPayout({ up: 0n, down: usdc(300) }, upRound), 0n);
eq("pending pays nothing yet", settledPayout({ up: 1n, down: 0n }, { ...upRound, outcome: OUTCOME.Pending }), null);
// test_downRound: up 150 / down 150, Down wins: bob (100) 197.
const downRound = { outcome: OUTCOME.Down, poolUp: usdc(150), poolDown: usdc(150), fee: feeOf(usdc(150), FEE) };
eq("test_downRound bob 197", settledPayout({ up: 0n, down: usdc(100) }, downRound), usdc(197));
eq("test_downRound alice 0", settledPayout({ up: usdc(100), down: 0n }, downRound), 0n);
eq(
  "tie refunds the stake",
  settledPayout({ up: usdc(100), down: usdc(70) }, { ...downRound, outcome: OUTCOME.Tie, fee: 0n }),
  usdc(170),
);
eq(
  "refund refunds the stake",
  settledPayout({ up: usdc(100), down: 0n }, { ...downRound, outcome: OUTCOME.Refund, fee: 0n }),
  usdc(100),
);

console.log("--- isOpenStake ---");
{
  const stake = (up: number, down: number, claimed = false) => ({ up: usdc(up), down: usdc(down), claimed });
  const pending = { ...upRound, outcome: OUTCOME.Pending };
  eq("no stake is never open", isOpenStake(stake(0, 0), pending), false);
  eq("pending round is open", isOpenStake(stake(100, 0), pending), true);
  eq("pending round, losing side, still open", isOpenStake(stake(0, 300), pending), true);
  eq("won and unclaimed is open", isOpenStake(stake(100, 0), upRound), true);
  eq("won and claimed is finished", isOpenStake(stake(100, 0, true), upRound), false);
  eq("lost is finished", isOpenStake(stake(0, 300), upRound), false);
  eq("both sides, unclaimed winning leg is open", isOpenStake(stake(100, 300), upRound), true);
  eq("refund unclaimed is open", isOpenStake(stake(0, 50), { ...downRound, outcome: OUTCOME.Refund, fee: 0n }), true);
}

console.log("--- conservation: winners never get more than the pot less the fee ---");
{
  let seed = 7;
  const rand = (max: number) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed % max;
  };
  let conserved = true;
  for (let i = 0; i < 500; i++) {
    const stakes = Array.from({ length: 1 + rand(6) }, () => BigInt(1 + rand(5_000_000_000)));
    const win = stakes.reduce((a, b) => a + b, 0n) + usdc(50);
    const lose = BigInt(rand(5_000_000_000)) + usdc(50);
    const paid = [...stakes, usdc(50)].reduce((a, s) => a + payoutIfWins(s, win, lose, FEE), 0n);
    const pot = win + lose - feeOf(lose, FEE);
    if (paid > pot || pot - paid > BigInt(stakes.length + 1)) conserved = false;
  }
  eq("500 random rounds: pot − fee ≥ paid ≥ pot − fee − dust", conserved, true);
}

console.log("--- open round pools, weight and caps ---");
const settings = { maxPerSide: usdc(5000) };
eq(
  "before the first bet: empty pools, the current cap (test_firstBetStartsTheRound)",
  openRoundPools(undefined, settings),
  {
    poolUp: 0n,
    poolDown: 0n,
    cap: usdc(5000),
    started: false,
  },
);
eq(
  "an unstarted round reads as empty whatever getRound returns",
  openRoundPools({ started: false, poolUp: 0n, poolDown: 0n, maxPerSide: 0n }, settings),
  { poolUp: 0n, poolDown: 0n, cap: usdc(5000), started: false },
);
eq(
  "a started round keeps its own snapshot (test_settingsApplyFromNextRound)",
  openRoundPools(
    { started: true, poolUp: usdc(4060), poolDown: usdc(50), maxPerSide: usdc(5000) },
    { maxPerSide: usdc(10) },
  ),
  { poolUp: usdc(4060), poolDown: usdc(50), cap: usdc(5000), started: true },
);
eq(
  "cap counts every bet, courtesy ones too (test_courtesyBetsCountTowardTheLimit)",
  remainingCap(usdc(5000), usdc(5000)),
  0n,
);
eq("room after 3,050", remainingCap(usdc(5000), usdc(3050)), usdc(1950));
eq("the other side keeps its own room", remainingCap(usdc(5000), usdc(50)), usdc(4950));
eq("no cap", remainingCap(0n, usdc(1_000_000)), null);
eq("weight 250/150 is 62.5% Up", upShareBps(usdc(250), usdc(150)), 6250);
eq("weight 50/50 is even", upShareBps(usdc(50), usdc(50)), 5000);
eq("empty pot has no weight", upShareBps(0n, 0n), null);

console.log("--- bet status ---");
{
  const stake = (up: number, down: number, claimed = false) => ({ up: usdc(up), down: usdc(down), claimed });
  const closedAt = T + 2 * DAY;
  const status = (
    outcome: number,
    s = stake(10, 0),
    now = BET_AT,
    payout?: bigint,
    lastHour = Math.min(hourStart(now), closedAt),
    checkpointDue = false,
  ) => betStatus({ t: T, openT: openRound(now), nowSec: now, lastHour, checkpointDue, outcome, stake: s, payout });
  eq("open round", status(OUTCOME.Pending), "open");
  eq("closed, measuring", status(OUTCOME.Pending, stake(10, 0), T + DAY), "measuring");
  eq(
    "past settle time with its closing reading: result ready",
    status(OUTCOME.Pending, stake(10, 0), SETTLE_AT),
    "settling",
  );
  eq(
    "past settle time without it: awaiting the reading",
    status(OUTCOME.Pending, stake(10, 0), SETTLE_AT, undefined, closedAt - HOUR),
    "awaiting",
  );
  eq(
    "…unless a claim now would record it (checkpointDue)",
    status(OUTCOME.Pending, stake(10, 0), closedAt + HOUR + 60, undefined, closedAt - HOUR, true),
    "settling",
  );
  eq("won", status(OUTCOME.Up, stake(10, 0), T + 3 * DAY), "won");
  eq("lost", status(OUTCOME.Down, stake(10, 0), T + 3 * DAY), "lost");
  eq("both sides, net up: won", status(OUTCOME.Down, stake(10, 50), T + 3 * DAY, usdc(70)), "won");
  eq("both sides, net down: lost", status(OUTCOME.Down, stake(50, 10), T + 3 * DAY, usdc(19)), "lost");
  eq("tie is a refund", status(OUTCOME.Tie, stake(10, 0), T + 3 * DAY), "refund");
  eq("claimed", status(OUTCOME.Up, stake(10, 0, true), T + 3 * DAY), "claimed");
  eq("'settling' reads 'Result ready'", STATUS_LABEL.settling, "Result ready");
  eq("'awaiting' reads 'Awaiting reading'", STATUS_LABEL.awaiting, "Awaiting reading");
}

console.log("--- formatting ---");
eq("1.97x", formatMultiple((197n * WAD) / 100n), "1.97×");
eq("2.6166x floors to 2.61x", formatMultiple(2616666666666666666n), "2.61×");
eq("1.0x", formatMultiple(WAD), "1.00×");
eq("no multiple", formatMultiple(null), "—");
eq("rate to 3dp", formatRate(4n * PCT + (35n * BP) / 10n), "4.035%");
eq("range", formatRateRange(12n * PCT, (145n * PCT) / 10n), "12.000–14.500%");
eq("diff up in percentage points", formatRateDiff(8n * BP + BP / 2n), "+0.085 pp");
eq("diff down", formatRateDiff(-2n * BP), "−0.020 pp");
eq("UTC day", formatUtcDay(T), "Fri Jan 2");
eq("UTC time", formatUtcTime(T + 2 * DAY + 20 * 60), "Jan 4, 12:20 UTC");
eq("countdown", formatCountdown(5 * HOUR + 12 * 60 + 3), "5h 12m 03s");
eq("countdown under an hour", formatCountdown(12 * 60 + 3), "12m 03s");
eq("countdown done", formatCountdown(-1), "0s");
eq("amount truncates, never rounds up", formatAmount(261_666_666n, 6), "261.66");
eq("amount groups thousands", formatAmount(usdc(1_234_567.5), 6), "1,234,567.5");
eq("whole amount", formatAmount(usdc(50), 6), "50");
eq("dust", formatAmount(1n, 6), "0");
eq("18 decimals", formatAmount(10n ** 18n + 10n ** 15n, 18, 4), "1.001");
eq("unknown decimals", formatAmount(1n, undefined), "--");

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall rate up/down tests passed");
