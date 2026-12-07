/**
 * Pure mirror of RateUpDown's clock, settlement and payout arithmetic (packages/hardhat/contracts/updown/RateUpDown.sol),
 * so the page quotes exactly what the contract pays and says what it will decide. Amounts are token base units and
 * rates WAD APR, both bigint; the integer math matches the contract's: `Math.mulDiv` floors, and the fee is
 * floor(losing pool × FEE_BPS / 10,000). Times are unix seconds as plain numbers (far inside the safe-integer range).
 *
 * No React or browser APIs, so `pnpm test:rate-updown` runs it under tsx.
 */

export const HOUR = 3600;
export const DAY = 86_400;
/** Rounds lock at 12:00 UTC. */
export const LOCK_OFFSET = 12 * HOUR;
/** A checkpoint for hour h can be recorded during [h, h + CHECKPOINT_WINDOW]. */
export const CHECKPOINT_WINDOW = 20 * 60;
/** Hourly rates per day; see RoundRates for how a missed checkpoint is filled. */
export const READINGS_PER_DAY = 24;
/**
 * How long after t + 48h a round still without its closing checkpoint may refund instead, and then only while the
 * rate source reads nothing usable (RateUpDown.READING_GRACE, a public constant; math.test.ts pins it to 5 days).
 */
export const READING_GRACE = 5 * DAY;
/** Median moves smaller than this (1bp, WAD APR) are a tie. */
export const TIE_BAND = 10n ** 14n;
export const WAD = 10n ** 18n;
const BPS = 10_000n;
const MAX_UINT256 = 2n ** 256n - 1n;

/** RateUpDown.Outcome. */
export const OUTCOME = { Pending: 0, Up: 1, Down: 2, Tie: 3, Refund: 4 } as const;
export type Outcome = (typeof OUTCOME)[keyof typeof OUTCOME];

// ─── Clock ──────────────────────────────────────────────────────────────

/** The round open for betting at `nowSec`: the next 12:00 UTC strictly after now (RateUpDown.openRound). */
export const openRound = (nowSec: number): number => {
  const t = nowSec - (nowSec % DAY) + LOCK_OFFSET;
  return t <= nowSec ? t + DAY : t;
};

export interface TimeWindow {
  start: number;
  end: number;
}

export interface RoundSchedule {
  /** Betting on round t is open during [bettingOpens, closes). */
  bettingOpens: number;
  closes: number;
  day1: TimeWindow;
  day2: TimeWindow;
  /** settle(t) succeeds strictly after this, once the round has its closing checkpoint. */
  settleAt: number;
}

/**
 * The earliest settle(t) can succeed: strictly after Day 2's last checkpoint window (RateUpDown._settle, TooEarly
 * before). It also needs the round's closing checkpoint (isClosed), normally recorded at 12:00 that same day.
 */
export const settleAt = (t: number): number => t + 2 * DAY + CHECKPOINT_WINDOW;

export const roundSchedule = (t: number): RoundSchedule => ({
  bettingOpens: t - DAY,
  closes: t,
  day1: { start: t, end: t + DAY },
  day2: { start: t + DAY, end: t + 2 * DAY },
  settleAt: settleAt(t),
});

/**
 * Whether round `t` has its closing checkpoint, the first at or after t + 48h. `lastHour` is RateUpDown.lastHour (the
 * hour of the latest recorded checkpoint, which only grows). From then on all 48 of its hourly rates are fixed.
 */
export const isClosed = (t: number, lastHour: number): boolean => lastHour >= t + 2 * DAY;

/**
 * Whether settle(t), or a claim (which settles first), succeeds at `nowSec`. Past settleAt it needs the closing
 * checkpoint, which the call itself records when this hour's checkpoint is due (`checkpointDue()`); otherwise it
 * reverts AwaitingReading. After READING_GRACE the contract refunds instead, but only while the rate source still
 * reads nothing usable: that clause is optimistic (the call reverts if the source reads fine outside a window), and
 * every write simulates first.
 */
export const canSettle = (t: number, nowSec: number, lastHour: number, checkpointDue: boolean): boolean =>
  nowSec > settleAt(t) && (isClosed(t, lastHour) || checkpointDue || nowSec > t + 2 * DAY + READING_GRACE);

/** How many rounds back dueRound() looks for one waiting to settle (RateUpDown.SETTLE_LOOKBACK, a public constant; math.test.ts pins it to 7). */
export const SETTLE_LOOKBACK = 7;

/** The latest round past its settlement time at `nowSec`, where dueRound() starts looking (RateUpDown.dueRound). */
export const latestSettleable = (nowSec: number): number => {
  const latest = nowSec - (2 * DAY + CHECKPOINT_WINDOW) - 1;
  return latest - ((((latest - LOCK_OFFSET) % DAY) + DAY) % DAY);
};

/**
 * Whether round `t` is within poke()'s (and so the keeper's) reach: past its settlement time and among the
 * SETTLE_LOOKBACK latest such rounds that dueRound() scans. poke() settles it once it also has its closing checkpoint,
 * which a poke inside a checkpoint window records first. An older round still pending settles only when someone
 * claims it (or calls settle(t)).
 */
export const inPokeLookback = (t: number, nowSec: number): boolean =>
  nowSec > settleAt(t) && t > latestSettleable(nowSec) - SETTLE_LOOKBACK * DAY;

export const hourStart = (nowSec: number): number => nowSec - (nowSec % HOUR);

/** The hour whose checkpoint window is open at `nowSec`, or else the next one: when the next reading can come. */
export const nextReadingHour = (nowSec: number): number => {
  const hour = hourStart(nowSec);
  return nowSec - hour <= CHECKPOINT_WINDOW ? hour : hour + HOUR;
};

/** The rounds whose Day 1 or Day 2 uses the checkpoint of `hour` (t <= hour <= t + 2 days), newest first. */
export const roundsUsingHour = (hour: number): number[] => {
  const latest = hour - ((((hour - LOCK_OFFSET) % DAY) + DAY) % DAY); // the last 12:00 UTC at or before `hour`
  return [latest, latest - DAY, latest - 2 * DAY].filter(t => hour <= t + 2 * DAY);
};

/**
 * The rounds within poke()'s lookback that ended by `hour` (t + 2 days <= hour) and still have no closing checkpoint
 * (`lastHour` < t + 2 days), so the checkpoint of `hour` closes them. Newest first.
 */
export const roundsAwaitingReading = (hour: number, lastHour: number): number[] => {
  const end = hour - 2 * DAY;
  const latest = end - ((((end - LOCK_OFFSET) % DAY) + DAY) % DAY);
  return Array.from({ length: SETTLE_LOOKBACK }, (_, i) => latest - i * DAY).filter(t => !isClosed(t, lastHour));
};

// ─── Rates and settlement ───────────────────────────────────────────────

/**
 * RateUpDown.hourlyRates(t), decoded: round t's 48 hourly rates (WAD APR; Day 1 then Day 2) as settlement uses them.
 * Hour h takes the simple APR between the last recorded checkpoint at or before h and the first one after h; Aave's
 * cumulative index makes that the exact average rate over the stretch, so a missed checkpoint makes the hours around
 * it share their gap's average and the round still resolves.
 */
export interface RoundRates {
  /** All 48; only the first `known` are set (the rest read 0). */
  rates: bigint[];
  /**
   * Leading hours whose stretch has closed so far; the rest are a suffix that fills in as checkpoints arrive. 48 once
   * the round has its closing checkpoint, unless it has none in [t, t + 48h] at all (0: settlement calls that a tie).
   */
  known: number;
  /** Known hours of Day 1 / Day 2 whose stretch spans more than one hour (a checkpoint around them was missed). */
  filled1: number;
  filled2: number;
  /** A checkpoint the round depends on, among those recorded so far, flagged an Aave rate-curve change. */
  curveChanged: boolean;
}

/** hourlyRates' return values as RoundRates. */
export const roundRates = ([rates, known, filled1, filled2, curveChanged]: readonly [
  readonly bigint[],
  bigint,
  bigint,
  bigint,
  boolean,
]): RoundRates => ({
  rates: [...rates],
  known: Number(known),
  filled1: Number(filled1),
  filled2: Number(filled2),
  curveChanged,
});

/** Whether every hour of Day 1 (`day` 0) or Day 2 (1) is known. */
export const dayKnown = (r: RoundRates, day: 0 | 1): boolean => r.known >= READINGS_PER_DAY * (day + 1);

/** A day's hourly rates known so far, and the range its median can still end in. */
export interface DayRange {
  /** Hours known (of READINGS_PER_DAY). */
  count: number;
  /** Median of the known rates, WAD APR. */
  median: bigint;
  /**
   * The range the day's median can end in, whatever the hours not known yet turn out to be. low = median = high once
   * all 24 are known; with fewer than 13 known it is unbounded (0 .. uint256 max).
   */
  low: bigint;
  high: bigint;
}

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Whether a day's range is finite yet: with 12 or fewer hours known, the hours still to come can put its 12th and 13th
 * smallest rates anywhere. Display only; a missed hour never stops a round resolving.
 */
export const isBounded = (day: DayRange | null): day is DayRange => !!day && day.count > READINGS_PER_DAY / 2;

/**
 * Day 1 (`day` 0) or Day 2 (1) of a round's rates; null while none of its hours is known. The unknown hours are a
 * future suffix, so the range only narrows as checkpoints arrive.
 */
export const dayRange = (r: RoundRates, day: 0 | 1): DayRange | null => {
  const from = READINGS_PER_DAY * day;
  const count = Math.min(Math.max(r.known - from, 0), READINGS_PER_DAY);
  if (count === 0) return null;
  const s = r.rates.slice(from, from + count).sort(ascending);
  const median = count % 2 === 1 ? s[(count - 1) / 2] : (s[count / 2 - 1] + s[count / 2]) / 2n;
  if (count <= READINGS_PER_DAY / 2) return { count, median, low: 0n, high: MAX_UINT256 }; // not isBounded yet
  // The day's median is the mean of its 12th and 13th smallest rates. With u hours unknown, those are the known
  // values u places lower (every unknown hour lower) up to the 12th and 13th known (every unknown hour higher).
  const unknown = READINGS_PER_DAY - count;
  return { count, median, low: (s[11 - unknown] + s[12 - unknown]) / 2n, high: (s[11] + s[12]) / 2n };
};

/**
 * Hours of Day 1 / Day 2 already certain to take a gap's average at `nowSec`: the known ones (filled1 / filled2), plus
 * every later hour whose own checkpoint or the next one has missed its window (after the latest recorded checkpoint,
 * `lastHour`, nothing is recorded). A round closed with no checkpoint inside it fills all 48, as settlement stores.
 */
export const filledHours = (t: number, nowSec: number, lastHour: number, r: RoundRates): [number, number] => {
  const filled: [number, number] = [r.filled1, r.filled2];
  if (isClosed(t, lastHour)) return r.known === 0 ? [READINGS_PER_DAY, READINGS_PER_DAY] : filled;
  for (let h = Math.max(lastHour, t); h < t + 2 * DAY; h += HOUR) {
    const lost = (h > lastHour && nowSec > h + CHECKPOINT_WINDOW) || nowSec > h + HOUR + CHECKPOINT_WINDOW;
    if (!lost) break; // later hours' windows close later still
    filled[h < t + DAY ? 0 : 1]++;
  }
  return filled;
};

export type Direction = "up" | "down" | "tie";

/** Which way one median moved from another, with the contract's tie band (the lead "so far", from point medians). */
export const direction = (median1: bigint, median2: bigint): Direction =>
  median2 >= median1 + TIE_BAND ? "up" : median1 >= median2 + TIE_BAND ? "down" : "tie";

/**
 * Why a round refunds everyone: Aave changed its rate curve, one side is empty, or the rate source gave no usable
 * reading for READING_GRACE after the round ended. (A tie is its own outcome; a missed hourly reading never refunds.)
 */
export type RefundReason = "curve" | "one-sided" | "outage";

export interface Resolution {
  outcome: Outcome;
  /** Set when the outcome is Refund. */
  reason?: RefundReason;
}

const refund = (reason: RefundReason): Resolution => ({ outcome: OUTCOME.Refund, reason });

/**
 * RateUpDown._settle's outcome for a round with its closing checkpoint: a curve change or an empty side refunds,
 * otherwise the two medians decide (Up / Down by at least the tie band, else Tie).
 */
export const resolve = ({
  median1,
  median2,
  poolUp,
  poolDown,
  curveChanged,
}: {
  median1: bigint;
  median2: bigint;
  poolUp: bigint;
  poolDown: bigint;
  curveChanged: boolean;
}): Resolution => {
  if (curveChanged) return refund("curve");
  if (poolUp === 0n || poolDown === 0n) return refund("one-sided");
  const d = direction(median1, median2);
  return { outcome: d === "up" ? OUTCOME.Up : d === "down" ? OUTCOME.Down : OUTCOME.Tie };
};

/**
 * The medians settlement stores for a closed round: each day's median of its 24 rates, or 0 and 0 when the round
 * had no checkpoint inside it (one stretch covers all 48 hours).
 */
export const closedMedians = (r: RoundRates): { median1: bigint; median2: bigint } => {
  const day1 = dayRange(r, 0);
  const day2 = dayRange(r, 1);
  return r.known === 2 * READINGS_PER_DAY && day1 && day2
    ? { median1: day1.median, median2: day2.median }
    : { median1: 0n, median2: 0n };
};

/** Why a settled round refunded, from what settlement stored; null for any other outcome. Mirrors _settle's order. */
export const settledRefundReason = (round: {
  outcome: number;
  curveChanged: boolean;
  poolUp: bigint;
  poolDown: bigint;
}): RefundReason | null => {
  if (round.outcome !== OUTCOME.Refund) return null;
  if (round.curveChanged) return "curve";
  if (round.poolUp === 0n || round.poolDown === 0n) return "one-sided";
  return "outage";
};

/**
 * A settled tie because no checkpoint was recorded inside the round at all: one stretch covered all 48 hours, so
 * settlement stored filled 24/24 and both medians 0 (an Aave borrow rate is never 0). A genuine tie can also have
 * 24/24 filled (checkpoints every other hour), but then its medians are real rates.
 */
export const isNoReadingTie = (round: {
  outcome: number;
  filled1: number;
  filled2: number;
  median1: bigint;
  median2: bigint;
}): boolean =>
  round.outcome === OUTCOME.Tie &&
  round.filled1 === READINGS_PER_DAY &&
  round.filled2 === READINGS_PER_DAY &&
  round.median1 === 0n &&
  round.median2 === 0n;

/** Where a round whose betting has closed stands, as far as the readings so far can tell. */
export type Standing =
  /** The round has its closing checkpoint: this is exactly what settlement will decide. */
  | { kind: "result"; resolution: Resolution }
  /** Past its settlement time without its closing checkpoint: it settles once the next hourly reading is recorded. */
  | { kind: "awaiting" }
  /** Up or Down already, by more than the hours left could change. */
  | { kind: "decided"; outcome: Outcome }
  /** Certain to refund already. */
  | { kind: "refund"; reason: RefundReason }
  /** Still open: `lead` compares the medians so far (null without both), `filled` counts hours taking a gap's average. */
  | { kind: "open"; lead: Direction | null; filled: number };

/**
 * Where round `t` stands at `nowSec`, from its hourlyRates so far and the latest recorded hour. The unknown hours are a
 * future suffix, so the day ranges only narrow: once they say Up or Down, no later reading can undo it (only an Aave
 * rate-curve change, or a days-long outage of the rate source, still could).
 */
export const roundStanding = ({
  t,
  nowSec,
  lastHour,
  rates,
  poolUp,
  poolDown,
}: {
  t: number;
  nowSec: number;
  lastHour: number;
  rates: RoundRates;
  poolUp: bigint;
  poolDown: bigint;
}): Standing => {
  if (isClosed(t, lastHour)) {
    return {
      kind: "result",
      resolution: resolve({ ...closedMedians(rates), poolUp, poolDown, curveChanged: rates.curveChanged }),
    };
  }
  if (rates.curveChanged) return { kind: "refund", reason: "curve" };
  if (poolUp === 0n || poolDown === 0n) return { kind: "refund", reason: "one-sided" };
  if (nowSec > settleAt(t)) return { kind: "awaiting" };
  const day1 = dayRange(rates, 0);
  const day2 = dayRange(rates, 1);
  if (day1 && day2) {
    if (day2.low >= day1.high + TIE_BAND) return { kind: "decided", outcome: OUTCOME.Up };
    if (day1.low >= day2.high + TIE_BAND) return { kind: "decided", outcome: OUTCOME.Down };
  }
  const [filled1, filled2] = filledHours(t, nowSec, lastHour, rates);
  return { kind: "open", lead: day1 && day2 ? direction(day1.median, day2.median) : null, filled: filled1 + filled2 };
};

// ─── Pools & payouts ────────────────────────────────────────────────────

/** The fee on a losing pool: floor(L × feeBps / 10,000). */
export const feeOf = (losingPool: bigint, feeBps: bigint): bigint => (losingPool * feeBps) / BPS;

/**
 * What one unit staked on the side whose pool is `win` returns if that side wins against `lose`, as WAD
 * (1e18 = 1×), floored: (W + L − fee) / W. null when the side is empty.
 */
export const multipleWad = (win: bigint, lose: bigint, feeBps: bigint): bigint | null =>
  win === 0n ? null : ((win + lose - feeOf(lose, feeBps)) * WAD) / win;

/** What `stake` (already counted in `win`) receives if its side wins: stake × (W + L − fee) / W, floored. */
export const payoutIfWins = (stake: bigint, win: bigint, lose: bigint, feeBps: bigint): bigint =>
  stake === 0n || win === 0n ? 0n : (stake * (win + lose - feeOf(lose, feeBps))) / win;

export interface BetPreview {
  /** What this bet alone returns if its side wins, at the pools after it. */
  payout: bigint;
  /** What the caller's whole stake on that side (earlier bets plus this one) returns if it wins, as claim() pays. */
  totalPayout: bigint;
  /** The side's multiple after this bet. */
  multipleWad: bigint | null;
  poolUp: bigint;
  poolDown: bigint;
}

/** A bet of `amount` on one side, priced with its own effect on that side's pool. */
export const previewBet = ({
  amount,
  up,
  poolUp,
  poolDown,
  feeBps,
  existingStake = 0n,
}: {
  amount: bigint;
  up: boolean;
  poolUp: bigint;
  poolDown: bigint;
  feeBps: bigint;
  /** The caller's stake already on this side (it is already inside the pool). */
  existingStake?: bigint;
}): BetPreview => {
  const win = (up ? poolUp : poolDown) + amount;
  const lose = up ? poolDown : poolUp;
  return {
    payout: payoutIfWins(amount, win, lose, feeBps),
    totalPayout: payoutIfWins(existingStake + amount, win, lose, feeBps),
    multipleWad: multipleWad(win, lose, feeBps),
    poolUp: up ? win : poolUp,
    poolDown: up ? poolDown : win,
  };
};

/** Up's share of the pot in basis points (Down's is the rest), or null for an empty pot. */
export const upShareBps = (poolUp: bigint, poolDown: bigint): number | null => {
  const total = poolUp + poolDown;
  return total === 0n ? null : Number((poolUp * BPS) / total);
};

/** Room left on one side: cap − pool (every bet counts, courtesy ones included); null when the round has no cap. */
export const remainingCap = (cap: bigint, pool: bigint): bigint | null => {
  if (cap === 0n) return null;
  return pool >= cap ? 0n : cap - pool;
};

export interface RoundPools {
  poolUp: bigint;
  poolDown: bigint;
  /** Cap on each side's pool (0 = none). */
  cap: bigint;
  /** False until the round's first bet. */
  started: boolean;
}

/**
 * The open round's pools as the next bet sees them. A started round has its own pools and cap. Before its first bet
 * both pools are empty, and that bet snapshots the current cap (RateUpDown._startRound).
 */
export const openRoundPools = (
  round: { started: boolean; poolUp: bigint; poolDown: bigint; maxPerSide: bigint } | undefined,
  settings: { maxPerSide: bigint },
): RoundPools =>
  round?.started
    ? { poolUp: round.poolUp, poolDown: round.poolDown, cap: round.maxPerSide, started: true }
    : { poolUp: 0n, poolDown: 0n, cap: settings.maxPerSide, started: false };

export interface StakeAmounts {
  up: bigint;
  down: bigint;
}

/** What a settled round pays a stake (RateUpDown._payoutOf); null while the round is pending. */
export const settledPayout = (
  stake: StakeAmounts,
  round: { outcome: number; poolUp: bigint; poolDown: bigint; fee: bigint },
): bigint | null => {
  switch (round.outcome) {
    case OUTCOME.Up:
      return stake.up === 0n ? 0n : (stake.up * (round.poolUp + round.poolDown - round.fee)) / round.poolUp;
    case OUTCOME.Down:
      return stake.down === 0n ? 0n : (stake.down * (round.poolUp + round.poolDown - round.fee)) / round.poolDown;
    case OUTCOME.Tie:
    case OUTCOME.Refund:
      return stake.up + stake.down;
    default:
      return null;
  }
};

/**
 * Whether a stake still counts as an open bet (the Portfolio button's count and the Portfolio Bets tab): it has
 * something staked and its round is either still undecided on-chain (open, measuring or waiting to settle) or settled
 * with a payout not claimed yet. A settled stake that lost, or was claimed, is finished.
 */
export const isOpenStake = (
  stake: StakeAmounts & { claimed: boolean },
  round: { outcome: number; poolUp: bigint; poolDown: bigint; fee: bigint },
): boolean => {
  if (stake.up === 0n && stake.down === 0n) return false;
  if (round.outcome === OUTCOME.Pending) return true;
  return !stake.claimed && (settledPayout(stake, round) ?? 0n) > 0n;
};

// ─── Rounds as the page presents them ───────────────────────────────────

export type BetStatus = "open" | "measuring" | "awaiting" | "settling" | "won" | "lost" | "refund" | "claimed";

/**
 * Where a stake in round `t` stands. `openT` is the round open for betting now. "settling" is a pending round that
 * settle() accepts now (canSettle: a claim settles it), "awaiting" one past its settlement time that still needs its
 * closing checkpoint. A stake on both sides is "won" only if `payout` (the settled payout, when known) covers
 * everything staked.
 */
export const betStatus = ({
  t,
  openT,
  nowSec,
  lastHour,
  checkpointDue,
  outcome,
  stake,
  payout,
}: {
  t: number;
  openT: number;
  nowSec: number;
  lastHour: number;
  checkpointDue: boolean;
  outcome: number;
  stake: StakeAmounts & { claimed: boolean };
  payout?: bigint | null;
}): BetStatus => {
  if (outcome === OUTCOME.Pending) {
    if (t >= openT) return "open";
    if (canSettle(t, nowSec, lastHour, checkpointDue)) return "settling";
    return nowSec > settleAt(t) ? "awaiting" : "measuring";
  }
  if (stake.claimed) return "claimed";
  if (outcome === OUTCOME.Up || outcome === OUTCOME.Down) {
    if (stake.up > 0n && stake.down > 0n && payout !== undefined && payout !== null)
      return payout >= stake.up + stake.down ? "won" : "lost";
    return (outcome === OUTCOME.Up ? stake.up : stake.down) > 0n ? "won" : "lost";
  }
  return "refund";
};

/** Round timestamps from the open one back: [openT, openT − 1d, …], `count` of them. */
export const recentRounds = (openT: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => openT - i * DAY);

// ─── Keeping the market up to date ──────────────────────────────────────

/** The keeper normally records each hour in its first minutes: the page asks visitors only after this much. */
export const UPDATE_DELAY = 5 * 60;
/** And not in the window's last minute, when the transaction could land after it has closed. */
const UPDATE_CUTOFF = CHECKPOINT_WINDOW - 60;

/**
 * Whether a transaction sent at `nowSec` can count on recording this hour's checkpoint itself: `checkpointDue()`, and
 * not in the window's last minute (UPDATE_CUTOFF), when it could be mined after the window has closed. A claim on a
 * round still waiting for its closing reading settles only if it records it (AwaitingReading otherwise).
 */
export const checkpointRecordableNow = (nowSec: number, checkpointDue: boolean): boolean =>
  checkpointDue && nowSec - hourStart(nowSec) < UPDATE_CUTOFF;
/**
 * The keeper runs every 15 minutes, so a round is normally settled within this long of its settlement time; the page
 * asks visitors to settle only after it (a keeper run has then been missed).
 */
export const KEEPER_GRACE = 15 * 60;

/**
 * Whether poke() would do something worth asking a visitor to pay for, at chain time `nowSec`: record this hour's
 * checkpoint (`checkpointDue()`, once the keeper has had UPDATE_DELAY to do it, and only if a pending round with stakes
 * uses this hour or needs it as its closing reading), or settle a finished round (`dueRound()` != 0, once the keeper
 * has had KEEPER_GRACE to do it). `closing`: the pending rounds this hour's checkpoint closes, newest first; the poke()
 * that records it then settles one of them in the same call.
 */
export const updateReasons = ({
  nowSec,
  checkpointDue,
  dueRound,
  lastHour,
  roundPending,
}: {
  nowSec: number;
  checkpointDue: boolean;
  dueRound: number;
  /** RateUpDown.lastHour. */
  lastHour: number;
  /** Whether round t has had a bet and is not settled yet; undefined while unknown. */
  roundPending: (t: number) => boolean | undefined;
}): { checkpoint: boolean; settle: boolean; closing: number[] } => {
  const hour = hourStart(nowSec);
  const elapsed = nowSec - hour;
  const pending = (t: number) => roundPending(t) === true;
  const closing = roundsAwaitingReading(hour, lastHour).filter(pending);
  return {
    checkpoint:
      checkpointDue &&
      elapsed >= UPDATE_DELAY &&
      elapsed <= UPDATE_CUTOFF &&
      (closing.length > 0 || roundsUsingHour(hour).some(pending)),
    settle: dueRound !== 0 && nowSec > settleAt(dueRound) + KEEPER_GRACE,
    closing,
  };
};
