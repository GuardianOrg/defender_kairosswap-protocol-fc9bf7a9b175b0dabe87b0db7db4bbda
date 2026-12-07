/**
 * RateUpDown upkeep, the pure half: which markets the keeper looks after, whether a market needs a poke() right
 * now, and the time arithmetic around checkpoint windows, settlement times and the keeper's schedule. No RPC and no
 * AWS here; rate_updown.ts does the reads and sends the transactions, and rate_updown_plan.test.ts covers this file.
 *
 * Times are unix seconds as bigint. "Block time" is the chain's latest block timestamp, which is what the
 * contract's views saw. "Wall clock" is the Lambda's clock, which is what the schedule runs on.
 */

import { ethers } from "ethers";

export const HOUR = 3_600n;
export const DAY = 86_400n;
/** RateUpDown.LOCK_OFFSET: rounds lock at 12:00 UTC. */
export const LOCK_OFFSET_SEC = 12n * HOUR;
/** RateUpDown.CHECKPOINT_WINDOW: an hour's checkpoint can be recorded during [hour, hour + 20 minutes]. */
export const CHECKPOINT_WINDOW_SEC = 20n * 60n;
/** Round T can be settled once block time > T + SETTLE_DELAY_SEC (Day 2's last checkpoint window has closed). */
export const SETTLE_DELAY_SEC = 2n * DAY + CHECKPOINT_WINDOW_SEC;
/**
 * The keeper's schedule interval (deploy/deploy.sh: every 15 minutes). The once-per-event Slack messages below key
 * off "the first run after X", which is the run that falls in (X, X + RUN_INTERVAL_SEC].
 */
export const RUN_INTERVAL_SEC = 15n * 60n;

/** RateUpDown.Outcome, in enum order. */
export const OUTCOMES = ["Pending", "Up", "Down", "Tie", "Refund"] as const;
export const OUTCOME_PENDING = 0;

/** network → RateUpDown market addresses (checksummed, deduplicated, in configured order). */
export type RateUpDownMarketMap = Record<string, string[]>;

export interface ResolvedMarkets {
  markets: RateUpDownMarketMap;
  /** Where the list came from: the KEEPER_RATE_UPDOWN_MARKETS override, or constants.ts. */
  source: "env" | "constants";
  /** One line per dropped entry (bad syntax, unknown network, invalid address). */
  errors: string[];
}

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The checksummed address, or null for anything other than a plain, non-zero 0x address. The regex comes first
 * because ethers.getAddress also accepts ICAP ("XE…") strings; getAddress then rejects a bad mixed-case checksum.
 */
function normalizeAddress(value: string): string | null {
  if (!HEX_ADDRESS.test(value)) return null;
  let address: string;
  try {
    address = ethers.getAddress(value);
  } catch {
    return null;
  }
  return address === ethers.ZeroAddress ? null : address;
}

/**
 * Validates one (network, address) pair and adds it to `markets`, or returns why it was dropped.
 */
function addMarket(
  markets: RateUpDownMarketMap,
  network: string,
  rawAddress: string,
  knownNetworks: readonly string[],
): string | null {
  if (!knownNetworks.includes(network)) {
    return `unknown network "${network}" for ${rawAddress} (known: ${knownNetworks.join(", ")}). Entry ignored.`;
  }
  const address = normalizeAddress(rawAddress);
  if (!address) return `invalid address "${rawAddress}" for ${network}. Entry ignored.`;
  const list = (markets[network] ??= []);
  if (!list.includes(address)) list.push(address);
  return null;
}

/**
 * The RateUpDown markets the keeper looks after.
 *
 * A non-blank `envValue` (KEEPER_RATE_UPDOWN_MARKETS: comma-separated `network:0xaddress` entries) REPLACES
 * `defaults` (constants.ts RATE_UPDOWN_MARKETS) for every network. A blank or unset value keeps the defaults. Network
 * names are case-insensitive and must be in `knownNetworks`. An entry with bad syntax, an unknown network or an invalid
 * address is dropped with an error line, and the rest still apply. An override with no valid entry yields no markets.
 * It does not fall back to the defaults, because the override is the operator's stated intent and the error lines
 * say what to fix.
 */
export function resolveRateUpDownMarkets(
  envValue: string | undefined,
  defaults: Readonly<Record<string, readonly string[]>>,
  knownNetworks: readonly string[],
): ResolvedMarkets {
  const markets: RateUpDownMarketMap = {};
  const errors: string[] = [];

  if (envValue === undefined || envValue.trim() === "") {
    for (const [network, addresses] of Object.entries(defaults)) {
      for (const address of addresses) {
        const error = addMarket(markets, network, address.trim(), knownNetworks);
        if (error) errors.push(error);
      }
    }
    return { markets, source: "constants", errors };
  }

  for (const rawEntry of envValue.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue; // tolerate "a,,b" and a trailing comma
    const colon = entry.indexOf(":");
    if (colon <= 0) {
      errors.push(`"${entry}" is not <network>:<address>. Entry ignored.`);
      continue;
    }
    const network = entry.slice(0, colon).trim().toLowerCase();
    const error = addMarket(markets, network, entry.slice(colon + 1).trim(), knownNetworks);
    if (error) errors.push(error);
  }
  return { markets, source: "env", errors };
}

/**
 * The rounds whose state decides whether this hour's checkpoint is worth paying for, given `openRound` (the round
 * taking bets): the open round itself and the three before it.
 *
 * Round t's result reads the checkpoints from t to its closing checkpoint, the first at or after t + 48h (Day 1's
 * and Day 2's hourly rates, and the curve flags over the same span). At any moment that span covers the rounds at
 * openRound - 1d and openRound - 2d. From the 12:00 UTC hour it also covers openRound - 3d until its closing
 * checkpoint is recorded: normally that hour's, later when the 12:00 checkpoint is missed.
 *
 * The open round is included although its Day 1 has not begun. Checkpointing through its betting day keeps the
 * stored curve fingerprint fresh, so the curve-change flag on its first checkpoint (at lock) covers only the last
 * hour before lock and not an idle stretch before it.
 */
export function roundsToCheck(openRound: bigint): bigint[] {
  return [openRound, openRound - DAY, openRound - 2n * DAY, openRound - 3n * DAY];
}

/** How many days of older rounds the hourly sweep looks back over, beyond what dueRound() covers. */
export const SWEEP_DAYS = 7;
/** At most this many stranded rounds are settled per sweep (each is its own transaction). */
export const SWEEP_MAX_PER_RUN = 3;

/**
 * The older rounds the hourly sweep checks: openRound - 4d … openRound - (3 + SWEEP_DAYS)d.
 *
 * dueRound() returns the latest started, pending round among the latest settleable one and the six before it (the
 * contract's SETTLE_LOOKBACK = 7: about openRound - 3d … - 9d, one day earlier during 12:00-12:20 UTC). This sweep
 * overlaps that reach and adds the day beyond it, as a backstop after a long keeper outage; a pending round holds
 * its stakes until settled (claims settle it too). Every round in this list is past its settlement time: for
 * t <= openRound - 4d, t + SETTLE_DELAY_SEC <= openRound - 2d + 20 minutes, and block time >= openRound - 1d.
 */
export function sweepRounds(openRound: bigint): bigint[] {
  return Array.from({ length: SWEEP_DAYS }, (_, i) => openRound - BigInt(4 + i) * DAY);
}

/** The parts of RateUpDown.getRound(t) the decisions need. */
export interface RoundState {
  started: boolean;
  /** RateUpDown.Outcome as a number (0 = Pending). */
  outcome: number;
  /** Stake on each side (courtesy bets included: they are ordinary bets). */
  poolUp: bigint;
  poolDown: bigint;
}

/**
 * RateUpDown.READING_GRACE: a round still without its closing checkpoint this long after t + 48h refunds when
 * settled, but only while the rate source reads unusable (settle reverts AwaitingReading while it reads cleanly).
 */
export const READING_GRACE_SEC = 5n * DAY;

/**
 * Whether round t is waiting for its closing checkpoint, the first at or after t + 48h: started, still pending, Day 2
 * over at `blockTime`, and no checkpoint recorded at or after t + 48h yet (`lastHour` = RateUpDown.lastHour()). It
 * settles only once that checkpoint exists, so it needs the next one whatever its pools: a one-sided round too.
 * From 12:00 on t + 48h, not 12:20, so the keeper records the round's own t + 48h checkpoint and it settles on time.
 */
export function awaitingClosingReading(t: bigint, state: RoundState, lastHour: bigint, blockTime: bigint): boolean {
  return state.started && state.outcome === OUTCOME_PENDING && blockTime >= t + 2n * DAY && lastHour < t + 2n * DAY;
}

/**
 * Started rounds in `rounds` (from sweepRounds) that are still pending and can settle: closed (a checkpoint at or
 * after t + 48h exists, so lastHour >= t + 48h) or past t + 48h + READING_GRACE_SEC, where settle refunds if the
 * source still reads unusable (it reverts AwaitingReading if the source reads cleanly; the sweep's preflight
 * catches that). Oldest first, at most `max`. None while dueRound() is non-zero: poke() settles that one first, and
 * the sweep picks up the rest on a later run.
 */
export function strandedRounds(
  dueRound: bigint,
  rounds: readonly bigint[],
  states: readonly RoundState[],
  lastHour: bigint,
  blockTime: bigint,
  max: number = SWEEP_MAX_PER_RUN,
): bigint[] {
  if (states.length !== rounds.length) {
    throw new Error(`strandedRounds: expected ${rounds.length} round states, got ${states.length}`);
  }
  if (dueRound !== 0n) return [];
  return rounds
    .filter((t, i) => {
      if (!states[i].started || states[i].outcome !== OUTCOME_PENDING) return false;
      return lastHour >= t + 2n * DAY || blockTime > t + 2n * DAY + READING_GRACE_SEC;
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, max);
}

/** One market's on-chain state, as read at (about) one block. */
export interface UpkeepSnapshot {
  /** RateUpDown.openRound() */
  openRound: bigint;
  /** RateUpDown.checkpointDue(): the hour's window is open, its checkpoint unrecorded, and the source reads cleanly. */
  checkpointDue: boolean;
  /**
   * RateUpDown.dueRound(): a started, pending round that can settle now (past its settlement time with its closing
   * checkpoint, or past READING_GRACE with the source unusable), or 0.
   */
  dueRound: bigint;
  /** RateUpDown.lastHour(): the hour of the latest recorded checkpoint. */
  lastHour: bigint;
  /** Timestamp of the block the views ran at. */
  blockTime: bigint;
  /** getRound(t) for each t in roundsToCheck(openRound), in the same order. */
  rounds: readonly RoundState[];
  /** getRound(t) for each t in sweepRounds(openRound), in the same order. */
  older: readonly RoundState[];
}

export interface PokeDecision {
  /** Send poke(). */
  poke: boolean;
  /** The round poke() will settle (dueRound), or 0n. */
  settleRound: bigint;
  /** The hour's checkpoint is due and a live round or one waiting for its closing reading needs it. */
  checkpoint: boolean;
  /**
   * Rounds among roundsToCheck(openRound) whose Day 1 or Day 2 is still running (or not begun yet: the open round),
   * started, pending, and two-sided or still taking bets: their hourly checkpoints can still change the result.
   */
  liveRounds: bigint[];
  /**
   * Started, pending rounds whose betting closed with one side empty and whose Day 2 is still running: they can only
   * refund, so need no hourly checkpoints (only their closing one, then in closingRounds).
   */
  oneSidedRounds: bigint[];
  /** Rounds among roundsToCheck and sweepRounds waiting for their closing checkpoint (awaitingClosingReading). */
  closingRounds: bigint[];
  /** One line for the log. */
  reason: string;
}

/**
 * Whether to send poke() for a market.
 *
 * - A due round (dueRound != 0) is always worth a poke. Settling it makes claims cheaper. poke() also records the hour's checkpoint if one happens to be due.
 * - A due checkpoint is worth a poke while a round is live among roundsToCheck (started, still pending, and able to
 *   resolve), or while any round, one-sided or not, waits for its closing checkpoint: the first at or after its
 *   t + 48h, without which it cannot settle. The poke that records it also settles the round once it is past its
 *   settlement time. An idle market, with no round started, costs no gas.
 *
 * A round whose betting has closed (every round but the open one) with nothing on one side can only refund: the
 * contract refunds an empty side whatever the rates do. It needs no hourly checkpoints, but like every round it
 * needs one at or after its t + 48h. The open round stays live while betting is open, since a bet on the empty side
 * can still arrive.
 *
 * A round that has settled, or has its closing checkpoint, needs no more checkpoints. That matters for
 * openRound - 3d: during the 12:00 UTC window its closing checkpoint is due, and it is not settleable before 12:20.
 * After 12:20 it is either due (so dueRound triggers the poke), settled, or waiting for its closing reading (12:00
 * was missed), and then the next hour's window records it. The older rounds in sweepRounds wait for theirs only
 * after nobody recorded any checkpoint for more than a day.
 */
export function decidePoke(snapshot: UpkeepSnapshot): PokeDecision {
  const candidates = roundsToCheck(snapshot.openRound);
  if (snapshot.rounds.length !== candidates.length) {
    throw new Error(`decidePoke: expected ${candidates.length} round states, got ${snapshot.rounds.length}`);
  }
  const older = sweepRounds(snapshot.openRound);
  if (snapshot.older.length !== older.length) {
    throw new Error(`decidePoke: expected ${older.length} older round states, got ${snapshot.older.length}`);
  }
  const { lastHour, blockTime } = snapshot;
  const liveRounds: bigint[] = [];
  const oneSidedRounds: bigint[] = [];
  const closingRounds: bigint[] = [];
  candidates.forEach((t, i) => {
    const round = snapshot.rounds[i];
    if (!round.started || round.outcome !== OUTCOME_PENDING) return;
    if (awaitingClosingReading(t, round, lastHour, blockTime)) {
      closingRounds.push(t);
    } else if (blockTime < t + 2n * DAY) {
      // Day 1 or Day 2 still running, or not begun (the open round). Past that, a round has its closing checkpoint
      // and only waits for settlement.
      const bettingClosed = i > 0;
      if (bettingClosed && (round.poolUp === 0n || round.poolDown === 0n)) oneSidedRounds.push(t);
      else liveRounds.push(t);
    }
  });
  older.forEach((t, i) => {
    if (awaitingClosingReading(t, snapshot.older[i], lastHour, blockTime)) closingRounds.push(t);
  });
  const checkpoint = snapshot.checkpointDue && (liveRounds.length > 0 || closingRounds.length > 0);
  const settleRound = snapshot.dueRound;
  const base = { settleRound, checkpoint, liveRounds, oneSidedRounds, closingRounds };

  if (settleRound !== 0n) {
    const reason = checkpoint
      ? "a round is due for settlement and the hour's checkpoint is due"
      : "a round is due for settlement";
    return { ...base, poke: true, reason };
  }
  if (checkpoint) {
    const needs = [
      liveRounds.length > 0 ? `${liveRounds.length} round(s) are live` : null,
      closingRounds.length > 0 ? `${closingRounds.length} round(s) wait for their closing reading` : null,
    ]
      .filter(Boolean)
      .join(" and ");
    return { ...base, poke: true, reason: `the hour's checkpoint is due and ${needs}` };
  }
  let reason: string;
  if (liveRounds.length > 0 || closingRounds.length > 0) {
    reason = "nothing due (checkpoint already recorded, or the window is closed or the source unreadable)";
  } else if (snapshot.checkpointDue) {
    reason =
      oneSidedRounds.length > 0
        ? "checkpoint due but the only pending rounds are one-sided (refund only), skipping"
        : "checkpoint due but no round is live (idle market), skipping";
  } else {
    reason = "nothing due and no round is live";
  }
  return { ...base, poke: false, reason };
}

/** Start of the hour containing `seconds`. */
export function hourStart(seconds: bigint): bigint {
  return seconds - (seconds % HOUR);
}

/**
 * The start of the hour containing `blockTime` if `blockTime` lies inside that hour's checkpoint window, at least
 * `marginSec` from either edge. Otherwise null. The margin absorbs a block arriving between the reads of one
 * snapshot, so the stuck-checkpoint check never reads an hour checkpointDue() had not reached or a window it saw
 * closed.
 */
export function hourInsideCheckpointWindow(blockTime: bigint, marginSec: bigint = 60n): bigint | null {
  const hour = hourStart(blockTime);
  const intoHour = blockTime - hour;
  return intoHour >= marginSec && intoHour <= CHECKPOINT_WINDOW_SEC - marginSec ? hour : null;
}

/**
 * The hour to wait for before reading a market: non-null when the wall clock is inside a new hour's checkpoint
 * window but the chain's latest block is still in an earlier hour. The contract's views run at the latest block,
 * so at, say, 10:00:05 with the last block at 09:59:59, checkpointDue() is false and a run would skip the 10:00
 * checkpoint although a poke sent now would record it. Waiting for the hour's first block (one slot on mainnet)
 * lets the reads see it. Null when the chain has reached the clock's hour, or when the window is over anyway.
 */
export function hourToWaitFor(blockTime: bigint, nowSec: bigint): bigint | null {
  const hour = hourStart(nowSec);
  if (blockTime >= hour) return null;
  if (nowSec - hour > CHECKPOINT_WINDOW_SEC) return null;
  return hour;
}

/** RateUpDown settles rounds from 12:20:00 UTC (strictly after it): LOCK_OFFSET + CHECKPOINT_WINDOW, time of day. */
const SETTLE_TIME_OF_DAY = LOCK_OFFSET_SEC + CHECKPOINT_WINDOW_SEC;
/** How close to a boundary a gas estimate must be for the poke to risk gaining work before it is included. */
export const GAS_FLOOR_MARGIN_SEC = 120n;

/**
 * Whether a poke() or settle() estimated at `blockTime` may do more work once included than the estimate covered:
 * true within `marginSec` before an hour boundary (the next hour's checkpoint becomes due, and recording it can make
 * a round waiting for its closing reading settleable in the same call) or before 12:20:00 UTC (a round becomes
 * settleable). Anywhere else the transaction can only find less to do (another caller got there first, or a window
 * closed), so the buffered estimate is enough and no gas floor is needed.
 */
export function mayGainWorkBeforeInclusion(blockTime: bigint, marginSec: bigint = GAS_FLOOR_MARGIN_SEC): boolean {
  const toNextHour = HOUR - (blockTime % HOUR); // 1 … 3600
  if (toNextHour <= marginSec) return true;
  const toSettleTime = SETTLE_TIME_OF_DAY - (blockTime % DAY); // settleable once this is negative
  return toSettleTime >= 0n && toSettleTime < marginSec;
}

/**
 * Whether the run at wall clock `nowSec` is the first scheduled run after `eventTime`: nowSec in
 * (eventTime, eventTime + intervalSec]. Used to post once-per-event messages without state across invocations.
 */
export function isFirstRunAfter(eventTime: bigint, nowSec: bigint, intervalSec: bigint = RUN_INTERVAL_SEC): boolean {
  return nowSec > eventTime && nowSec - eventTime <= intervalSec;
}

/**
 * Whether the run at `nowSec` is the first one in which round t can settle, in the two usual cases: after 12:20 UTC
 * on t + 48h (the 12:00 closing checkpoint was recorded), or, when that checkpoint was missed, in the 13:00 window,
 * where the poke records the closing reading itself (`recordsClosing`) and settles in the same call. Keys the
 * once-per-round dry-run card; a round that closes later still settles and logs, without a card.
 */
export function isFirstRunWhenSettleable(
  t: bigint,
  recordsClosing: boolean,
  nowSec: bigint,
  intervalSec: bigint = RUN_INTERVAL_SEC,
): boolean {
  if (isFirstRunAfter(t + SETTLE_DELAY_SEC, nowSec, intervalSec)) return true;
  return recordsClosing && isFirstRunAfter(t + 2n * DAY + HOUR, nowSec, intervalSec);
}

/**
 * The hourly housekeeping slot: the first run after the hour's checkpoint window closes (prod :30, dev :21). The
 * hour's checkpoint is final by then, so the keeper checks it there, once (missed, or flagging a curve change),
 * and sweeps stranded rounds. Returns that hour, or null outside the slot.
 */
export function housekeepingHour(nowSec: bigint, intervalSec: bigint = RUN_INTERVAL_SEC): bigint | null {
  const hour = hourStart(nowSec);
  return isFirstRunAfter(hour + CHECKPOINT_WINDOW_SEC, nowSec, intervalSec) ? hour : null;
}

/**
 * Rounds whose result counts the curve flag on the checkpoint of `hour`, among `rounds`, that are started and still
 * pending: the flag refunds them. `prevHour` is the hour of the recorded checkpoint before it (hour - prevGap hours).
 * A round counts every recorded checkpoint from t up to its closing one, the first at or after t + 48h, i.e. the
 * checkpoints with t <= hour and prevHour < t + 48h. Except when it has no checkpoint in [t, t + 48h] at all
 * (prevHour < t and hour > t + 48h): it then settles as a tie on one stretch and no flag counts.
 */
export function roundsCoveringHour(
  hour: bigint,
  prevHour: bigint,
  rounds: readonly bigint[],
  states: readonly RoundState[],
): bigint[] {
  return rounds.filter((t, i) => {
    if (!states[i].started || states[i].outcome !== OUTCOME_PENDING) return false;
    const end = t + 2n * DAY;
    return t <= hour && prevHour < end && (hour <= end || prevHour >= t);
  });
}

/**
 * The rounds that needed `hour`'s checkpoint, among `rounds` (roundsToCheck and sweepRounds), when nobody recorded
 * it. Read after the hour's window closed, with lastHour (RateUpDown.lastHour()) therefore before `hour`. Only
 * started, pending rounds the keeper records for:
 * - `filled`: hour is inside the round (t <= hour < t + 48h) and both sides have stakes. The hours around it share
 *   the gap's average rate. The open round (t > hour) does not use the hour, and a one-sided round gets no hourly
 *   checkpoints from the keeper by design, so a miss there says nothing about the keeper.
 * - `closing`: the round's Day 2 is over (t + 48h <= hour) and it still has no closing checkpoint, one-sided or not:
 *   it waits for the next recorded one to settle.
 */
export function roundsMissingHour(
  hour: bigint,
  lastHour: bigint,
  rounds: readonly bigint[],
  states: readonly RoundState[],
): { filled: bigint[]; closing: bigint[] } {
  const filled: bigint[] = [];
  const closing: bigint[] = [];
  rounds.forEach((t, i) => {
    const s = states[i];
    if (!s.started || s.outcome !== OUTCOME_PENDING || t > hour) return;
    if (hour < t + 2n * DAY) {
      if (s.poolUp !== 0n && s.poolDown !== 0n) filled.push(t);
    } else if (lastHour < t + 2n * DAY) {
      closing.push(t);
    }
  });
  return { filled, closing };
}

export const READINGS_PER_DAY = 24;

/** The fields of a RoundSettled event that explain its outcome. */
export interface SettledRound {
  outcome: number;
  curveChanged: boolean;
  poolUp: bigint;
  poolDown: bigint;
  /** WAD APR; 0 when not computed (no checkpoint inside the round, or no closing checkpoint). */
  median1: bigint;
  median2: bigint;
  /** Hours of each day whose rate came from a stretch longer than an hour (a checkpoint around them was missed). */
  filled1: number;
  filled2: number;
}

/**
 * A tie settled with no checkpoint in [t, t + 48h]: one stretch covered all 48 hours, so every hour is filled and no
 * median was computed. A genuine tie can also have every hour filled (checkpoints every other hour), but then its
 * medians are real rates, and an Aave borrow rate is never exactly 0.
 */
export function isNoReadingTie(s: SettledRound): boolean {
  return (
    OUTCOMES[s.outcome] === "Tie" &&
    s.filled1 === READINGS_PER_DAY &&
    s.filled2 === READINGS_PER_DAY &&
    s.median1 === 0n &&
    s.median2 === 0n
  );
}

/**
 * Why a settled round came out as it did, in words, for the settlement log. Mirrors the order of RateUpDown._settle:
 * a refund for a curve change, a one-sided pool or a rate source that never gave the closing reading; otherwise the
 * medians decide.
 */
export function explainOutcome(s: SettledRound): string {
  const name = OUTCOMES[s.outcome] ?? `outcome ${s.outcome}`;
  if (name === "Up" || name === "Down") {
    const filled = s.filled1 + s.filled2;
    return filled > 0 ? `${name} (${filled} hour${filled === 1 ? "" : "s"} filled from gaps)` : name;
  }
  if (name === "Tie") {
    return isNoReadingTie(s)
      ? "Tie: no checkpoint inside the round (one rate for all 48 hours), everyone refunded"
      : "Tie: medians within 1bp, everyone refunded";
  }
  if (name !== "Refund") return name;
  if (s.curveChanged) return "Refund: Aave's rate curve changed during the round";
  if (s.poolUp === 0n || s.poolDown === 0n) return "Refund: one side had no stake";
  return "Refund: no usable reading from the rate source for 5 days after the round ended";
}
