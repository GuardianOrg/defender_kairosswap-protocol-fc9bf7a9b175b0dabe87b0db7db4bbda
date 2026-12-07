/**
 * RateUpDown Upkeep
 *
 * RateUpDown (packages/hardhat/contracts/updown) runs daily parimutuel "will the Aave borrow rate go up or down?"
 * rounds. A round's result is the median of hourly rates read from index checkpoints, and each hour's checkpoint
 * can only be recorded during that hour's first 20 minutes (CHECKPOINT_WINDOW). The market heals itself: every bet,
 * claim, settlement and fee withdrawal records the hour's checkpoint first if it is due. This upkeep covers
 * the quiet hours and settles rounds promptly, so markets run smoothly with or without it.
 *
 * For each market configured for the chain (RATE_UPDOWN_MARKETS in constants.ts, or the KEEPER_RATE_UPDOWN_MARKETS
 * override) it reads the latest block, openRound(), checkpointDue(), dueRound(), lastHour(), and getRound() of the
 * open round, the three before it and the older rounds the sweep covers, then sends poke() when:
 *   - a round is due for settlement (dueRound() != 0), or
 *   - the hour's checkpoint is due and a round is live (started, still pending, and not a one-sided round whose
 *     betting has closed, which can only refund), or a round needs its closing reading (the first checkpoint at or
 *     after its T + 48h, without which it cannot settle; one-sided rounds too).
 * An idle market costs no gas. poke() never reverts. It records the hour's checkpoint and settles one due round,
 * whichever are due (decision logic: rate_updown_plan.ts).
 *
 * Schedule: the keeper runs every 15 minutes. That gives prod two tries per 20-minute window (:00 and :15) and dev
 * one (:06; :21 is past the window). The contract's views run at the latest block, so a run that starts just after
 * the hour, before the hour's first block, first waits for that block (up to HOUR_WAIT_MAX_MS). A missed hour never
 * voids a round: its hours take the exact average rate across the gap, so missed hours lower precision and (when
 * nobody else records) let whoever does record sway close rounds. Keep the keeper healthy; settlement waits for the
 * first checkpoint at or after T + 48h.
 *
 * Housekeeping, once an hour in the first run after the checkpoint window closes (prod :30, dev :21):
 *   - Missed hour: if nobody recorded the hour's checkpoint although a round needed it, post a warning naming the
 *     rounds whose hours around it are filled from the gap's average, and those still waiting for their closing
 *     reading. This is the defence against steering by omission: an outage gets fixed in hours, not days.
 *   - Curve check: if the hour's checkpoint, whoever recorded it, flags an Aave rate-curve change, post an error
 *     naming the rounds that will refund. Two recorded checkpoints in a row flagged mean the curve is unreadable
 *     (every round will refund until it reads again), which the message says.
 *   - Sweep: settle(t) up to SWEEP_MAX_PER_RUN started rounds older than dueRound() reaches (only after an outage
 *     longer than dueRound()'s ~1-week reach, SETTLE_LOOKBACK = 7), so the next claim is cheap.
 *
 * Logging: routine checkpoints stay in CloudWatch (info). Settlements post a Slack success with the outcome, any
 * hours filled from gaps, and the pools and fee. Failures post errors, including a checkpoint that nobody
 * can record because the index source reads invalid. A missed hour posts a Slack warning ("alert"). In
 * dry-run mode (contract writes disabled) a would-be settlement posts one dry-run card per round (in the first run
 * after it becomes settleable); would-be checkpoints and sweeps, and missed hours (the keeper records none), are
 * logged to CloudWatch only.
 */

import { ethers } from "ethers";
import { NETWORK_CONFIGS, NonceManager, sendTransaction, writesEnabled, type LogLevel } from "../shared";
import { confirmTx, txLink } from "./tx_log";
import { KEEPER_CONFIG } from "./config";
import { ERC20_METADATA_ABI, RATE_UPDOWN_ABI, RATE_UPDOWN_MARKETS } from "./constants";
import {
  HOUR,
  SWEEP_MAX_PER_RUN,
  decidePoke,
  explainOutcome,
  hourInsideCheckpointWindow,
  hourToWaitFor,
  housekeepingHour,
  isFirstRunWhenSettleable,
  mayGainWorkBeforeInclusion,
  resolveRateUpDownMarkets,
  roundsCoveringHour,
  roundsMissingHour,
  roundsToCheck,
  strandedRounds,
  sweepRounds,
  type PokeDecision,
  type RateUpDownMarketMap,
  type RoundState,
} from "./rate_updown_plan";

type Logger = (message: any, level?: LogLevel) => void;
type TokenInfo = { symbol: string; decimals: number };

/** One market's upkeep context for this run. */
interface MarketRun {
  market: ethers.Contract;
  address: string;
  nonceManager: NonceManager;
  logger: Logger;
  network: string;
}

/**
 * Gas-limit floor for a poke() or settle() estimated just before a boundary where it can gain work by the time it is
 * included (see mayGainWorkBeforeInclusion), and the fallback when estimation fails. Measured on a local chain with
 * stand-in contracts, curve check on (table in test-foundry/updown/RateUpDownMainnetFork.t.sol), plus the gap-fill
 * change's measured deltas (mock source, --isolate) until the fork table is re-measured on a real RPC: checkpoint
 * only ~96k; settlement up to ~365k depending on how the 48 hourly rates sort (worst case: rates falling all day),
 * about the same however late or idle the round (gas does not grow with history); checkpoint and settlement together
 * up to ~402k, which near any hour boundary can now include a round whose closing checkpoint the poke records. Real
 * Aave reads add ~15-30k on top. Only gas used is paid, but a node only accepts the transaction when the wallet holds
 * gasLimit x gasPrice, which is why the floor is not applied everywhere.
 */
const POKE_MIN_GAS = 800_000n;

/** How long a run that starts just after the hour waits for the hour's first block (mainnet: about 3 slots). */
const HOUR_WAIT_MAX_MS = 36_000;
const HOUR_WAIT_POLL_MS = 3_000;

/** Stake-token symbol and decimals per market, for readable logs. Cached across warm invocations (immutable). */
const tokenCache = new Map<string, TokenInfo>();

/** Wall clock, unix seconds. */
function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** "2026-10-05 12:00 UTC" for a unix timestamp in seconds. */
function utc(seconds: bigint): string {
  const iso = new Date(Number(seconds) * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** "2026-10-05 12:00:07 UTC", for block times. */
function utcSeconds(seconds: bigint): string {
  const iso = new Date(Number(seconds) * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

/** A WAD APR as a percentage. */
function pct(wad: bigint): string {
  return `${Number(ethers.formatUnits(wad, 16)).toFixed(4)}%`;
}

/** Token base units for people: "50.0 USDC", or raw units when the token's metadata could not be read. */
function amountIn(token: TokenInfo | null): (value: bigint) => string {
  return value => (token ? `${ethers.formatUnits(value, token.decimals)} ${token.symbol}` : `${value} (raw units)`);
}

function marketLabel(token: TokenInfo | null, address: string): string {
  return token ? `RateUpDown ${token.symbol} ${address}` : `RateUpDown ${address}`;
}

/** The custom error a reverted call named (decoded with RATE_UPDOWN_ABI's errors), or null. */
function revertName(err: any): string | null {
  return typeof err?.revert?.name === "string" ? err.revert.name : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * The RateUpDown markets to look after this invocation, by network (empty when the upkeep is disabled). Logs every
 * dropped config entry at error level, once per invocation, and flags networks with markets that the upkeep does
 * not run on (`chains`: KEEPER_RATE_UPDOWN_CHAINS, or KEEPER_CHAINS). In prod that is an error: it is the go-live
 * misconfiguration that leaves the markets without a keeper. In dev it is expected (dev reads the same constants
 * but runs base,sepolia), so a CloudWatch warning.
 */
export function loadRateUpDownMarkets(logger: Logger, chains: readonly string[]): RateUpDownMarketMap {
  const cfg = KEEPER_CONFIG.rateUpDown;
  const invalidSwitch = cfg.enabledInvalidValue;
  if (invalidSwitch !== null) {
    logger(
      `KEEPER_RATE_UPDOWN_ENABLED="${invalidSwitch}" is not a recognised value (true/false, 1/0, on/off, yes/no). ` +
        `The RateUpDown upkeep is OFF until it is fixed.`,
      "error",
    );
  }
  if (!cfg.enabled) return {};

  const { markets, source, errors } = resolveRateUpDownMarkets(
    cfg.marketsOverride,
    RATE_UPDOWN_MARKETS,
    Object.keys(NETWORK_CONFIGS),
  );
  const origin = source === "env" ? "KEEPER_RATE_UPDOWN_MARKETS" : "constants.ts RATE_UPDOWN_MARKETS";
  for (const error of errors) logger(`RateUpDown market config (${origin}): ${error}`, "error");

  const prod = (process.env.ENVIRONMENT || "dev") === "prod";
  for (const [network, addresses] of Object.entries(markets)) {
    if (addresses.length > 0 && !chains.includes(network)) {
      logger(
        `RateUpDown markets are configured on ${network}, but the RateUpDown upkeep does not run there ` +
          `(KEEPER_RATE_UPDOWN_CHAINS, or KEEPER_CHAINS when that is unset: ${chains.join(",") || "none"}). ` +
          `They get no checkpoints or settlements from this keeper: ${addresses.join(", ")}`,
        prod ? "error" : "warn",
      );
    }
  }
  return markets;
}

/**
 * Runs the RateUpDown upkeep for one chain: checks each market and pokes the ones with a checkpoint or settlement
 * due, plus the hourly housekeeping. Errors are contained per market.
 */
export async function runRateUpDownUpkeep(
  markets: readonly string[],
  signer: ethers.Signer,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
): Promise<void> {
  if (!KEEPER_CONFIG.rateUpDown.enabled) {
    console.log("RateUpDown upkeep is disabled, skipping");
    return;
  }

  console.log(`\n--- RateUpDown Upkeep (${network}) ---`);

  if (markets.length === 0) {
    console.log(`No RateUpDown markets configured for ${network}`);
    return;
  }
  const provider = signer.provider;
  if (!provider) throw new Error("RateUpDown upkeep: the signer has no provider");

  await waitForClockHour(provider, logger, network);
  // Read once, so slow sends for one market can't push a later market out of the hourly housekeeping slot.
  const hour = housekeepingHour(nowSeconds());

  for (const address of markets) {
    try {
      await upkeepMarket(address, signer, nonceManager, logger, network, hour);
    } catch (err: any) {
      logger(`[${network}] RateUpDown ${address}: upkeep failed: ${err.message}`, "error");
    }
  }

  console.log("RateUpDown upkeep complete.");
}

/**
 * When the wall clock is inside a new hour's checkpoint window but the chain's latest block is still in the previous
 * hour (a run that starts seconds after the hour), waits for the hour's first block so the reads see the hour's
 * checkpoint as due. Bounded by HOUR_WAIT_MAX_MS (a monotonic clock, not Date.now()); on timeout the run goes on and
 * a later run retries.
 */
async function waitForClockHour(provider: ethers.Provider, logger: Logger, network: string): Promise<void> {
  let block = await provider.getBlock("latest");
  if (!block) return;
  const target = hourToWaitFor(BigInt(block.timestamp), nowSeconds());
  if (target === null) return;

  console.log(
    `  latest block ${block.number} (${utcSeconds(BigInt(block.timestamp))}) is still before ${utc(target)}: ` +
      `waiting up to ${HOUR_WAIT_MAX_MS / 1000}s for the hour's first block`,
  );
  const started = performance.now();
  while (performance.now() - started < HOUR_WAIT_MAX_MS) {
    await sleep(HOUR_WAIT_POLL_MS);
    block = await provider.getBlock("latest");
    if (block && BigInt(block.timestamp) >= target) {
      console.log(`  reached ${utc(target)} at block ${block.number} (${utcSeconds(BigInt(block.timestamp))})`);
      return;
    }
  }
  logger(
    `[${network}] RateUpDown: the chain's latest block is still before ${utc(target)} after ` +
      `${HOUR_WAIT_MAX_MS / 1000}s (lagging RPC?). This run's checkpoint try for that hour is skipped; the next run ` +
      `retries.`,
    "warn",
  );
}

/** getRound(t), the fields the decisions need. */
async function readRound(market: ethers.Contract, t: bigint): Promise<RoundState> {
  const round = await market.getRound(t);
  return {
    started: Boolean(round.started),
    outcome: Number(round.outcome),
    poolUp: BigInt(round.poolUp),
    poolDown: BigInt(round.poolDown),
  };
}

async function upkeepMarket(
  address: string,
  signer: ethers.Signer,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
  /** This run's housekeeping hour (housekeepingHour at the start of the run), or null outside the slot. */
  hour: ReturnType<typeof housekeepingHour>,
): Promise<void> {
  const market = new ethers.Contract(address, RATE_UPDOWN_ABI, signer);
  const provider = signer.provider!;

  const [block, openRound, checkpointDue, dueRound, lastHour] = await Promise.all([
    provider.getBlock("latest"),
    market.openRound() as Promise<bigint>,
    market.checkpointDue() as Promise<boolean>,
    market.dueRound() as Promise<bigint>,
    market.lastHour() as Promise<bigint>,
  ]);
  if (!block) throw new Error("could not read the latest block");
  const blockTime = BigInt(block.timestamp);
  const checked = roundsToCheck(openRound);
  const olderRounds = sweepRounds(openRound);
  const [states, older] = await Promise.all([
    Promise.all(checked.map(t => readRound(market, t))),
    Promise.all(olderRounds.map(t => readRound(market, t))),
  ]);
  const run: MarketRun = { market, address, nonceManager, logger, network };

  const decision = decidePoke({ openRound, checkpointDue, dueRound, lastHour, blockTime, rounds: states, older });
  const live = decision.liveRounds.map(utc).join(", ") || "none";
  const oneSided = decision.oneSidedRounds.length
    ? `; one-sided, refund only: ${decision.oneSidedRounds.map(utc).join(", ")}`
    : "";
  const closing = decision.closingRounds.length
    ? `; waiting for the closing reading: ${decision.closingRounds.map(utc).join(", ")}`
    : "";
  console.log(
    `  ${address} at block ${block.number} (${utcSeconds(blockTime)}): betting on ${utc(openRound)}; ` +
      `live rounds: ${live}${oneSided}${closing}; checkpoint due: ${checkpointDue}; ` +
      `due round: ${dueRound !== 0n ? utc(dueRound) : "none"} -> ` +
      `${decision.poke ? "poke" : "skip"} (${decision.reason})`,
  );

  let sent = false;
  if (decision.poke) {
    sent = await pokeMarket(run, blockTime, dueRound);
  } else if ((decision.liveRounds.length > 0 || decision.closingRounds.length > 0) && !checkpointDue) {
    await alertIfCheckpointStuck(run, blockTime, decision);
  }

  if (hour !== null) {
    const rounds = [...checked, ...olderRounds];
    const roundStates = [...states, ...older];
    await checkHourCheckpoint(run, hour, lastHour, rounds, roundStates);
    // A poke this run may have settled one of the older rounds (by recording its closing checkpoint).
    const sweepStates = sent ? await Promise.all(olderRounds.map(t => readRound(market, t))) : older;
    await sweepStrandedRounds(run, olderRounds, sweepStates, dueRound, lastHour, blockTime);
  }
}

/** Preflights and sends poke(), then reports what it recorded. Returns whether a transaction was sent. */
async function pokeMarket(run: MarketRun, blockTime: bigint, dueRound: bigint): Promise<boolean> {
  // Preflight: poke() never reverts, so this is not about reverts. It skips a poke that would do nothing (another
  // caller got there first, or the window closed since the reads) and says what the poke will do.
  const [checkpointed, settledRound]: [boolean, bigint] = await run.market.poke.staticCall();
  if (!checkpointed && settledRound === 0n) {
    console.log(`  ${run.address}: poke would do nothing now (already done by another caller), skipping`);
    return false;
  }

  // A round that was not due at the reads but that this poke settles: the checkpoint it records is its closing one.
  const recordsClosing = checkpointed && settledRound !== 0n && settledRound !== dueRound;
  const what = [
    checkpointed ? `record this hour's checkpoint${recordsClosing ? " (its closing reading)" : ""}` : null,
    settledRound !== 0n ? `settle round ${utc(settledRound)}` : null,
  ]
    .filter(Boolean)
    .join(" and ");
  // One dry-run card per round: in the first run in which it can settle, not in every run while it stays due (in
  // dry-run nothing ever settles it). Hourly checkpoints would flood the channel, so they stay in CloudWatch.
  const dryRunLevel =
    settledRound !== 0n && isFirstRunWhenSettleable(settledRound, recordsClosing, nowSeconds()) ? "dryrun" : "info";
  return sendAndReport(run, "poke", [], what, blockTime, dryRunLevel, null);
}

/**
 * Sends `method(args)` on the market, waits for it, and reports its events. `what` completes "<label>: <method> to
 * <what>". `dryRunLevel` is the log level of the "WOULD …" line when contract writes are disabled. Returns whether a
 * transaction was sent (the market's state may then have changed).
 */
async function sendAndReport(
  run: MarketRun,
  method: "poke" | "settle",
  args: unknown[],
  what: string,
  blockTime: bigint,
  dryRunLevel: "dryrun" | "info",
  note: string | null,
): Promise<boolean> {
  const { market, address, nonceManager, logger, network } = run;
  const token = await tokenInfo(market, network, address);
  const label = marketLabel(token, address);

  // The estimate runs at the latest block. Just before an hour boundary or 12:20 UTC the transaction can land after
  // it and do more (record the new hour's checkpoint, and settle a round that it closes or that just became due), so
  // floor the limit.
  const minGas = mayGainWorkBeforeInclusion(blockTime) ? POKE_MIN_GAS : undefined;
  const { tx, skipped } = await sendTransaction(market, method, args, nonceManager, {
    fallbackGas: POKE_MIN_GAS,
    minGas,
  });
  if (skipped) {
    logger(
      `[${network}] WOULD call ${method}() on ${label} to ${what}. Skipped (contract writes disabled).`,
      dryRunLevel,
    );
    return false;
  }

  const receipt = await confirmTx(tx, network, `${label}: ${method}() to ${what}`, market, logger, {
    successLevel: "info",
  });
  if (!receipt) return true; // confirmTx already logged the revert or timeout at error level

  reportEvents(run, receipt, label, token, note);
  return true;
}

/**
 * Logs what a confirmed transaction recorded, from its events: a Checkpointed line to CloudWatch, and per settled
 * round a Slack summary built from RoundSettled.
 */
function reportEvents(
  { market, logger, network }: MarketRun,
  receipt: ethers.TransactionReceipt,
  label: string,
  token: TokenInfo | null,
  note: string | null,
): void {
  const marketAddress = (market.target as string).toLowerCase();
  const amount = amountIn(token);
  const events: ethers.LogDescription[] = [];
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== marketAddress) continue;
    try {
      const parsed = market.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed) events.push(parsed);
    } catch {
      continue;
    }
  }
  let recorded = false;

  for (const parsed of events) {
    if (parsed.name === "Checkpointed") {
      recorded = true;
      const curveChanged = Boolean(parsed.args.curveChanged);
      // A flagged checkpoint gets its Slack error from the hourly curve check (alertIfCurveFlagged), which also
      // sees checkpoints that bets and claims recorded. Here it stays in CloudWatch.
      logger(
        `[${network}] ${label}: recorded the ${utc(parsed.args.hour)} checkpoint (index ${parsed.args.index})` +
          (curveChanged ? ". Aave's rate curve CHANGED: every round counting this checkpoint will refund" : ""),
        curveChanged ? "warn" : "info",
      );
    } else if (parsed.name === "RoundSettled") {
      recorded = true;
      const a = parsed.args;
      const filled1 = Number(a.filled1);
      const filled2 = Number(a.filled2);
      const median1 = a.median1 as bigint;
      const median2 = a.median2 as bigint;
      const moveBp = (Number(median2 - median1) / 1e14).toFixed(1);
      const lines = [
        `[${network}] ✅ ${label}: settled round ${utc(a.round)}. ${explainOutcome({
          outcome: Number(a.outcome),
          curveChanged: Boolean(a.curveChanged),
          poolUp: a.poolUp,
          poolDown: a.poolDown,
          median1,
          median2,
          filled1,
          filled2,
        })}`,
        median1 === 0n && median2 === 0n
          ? "Medians: not computed"
          : `Day 1 median ${pct(median1)}, Day 2 median ${pct(median2)} (${Number(moveBp) >= 0 ? "+" : ""}${moveBp}bp)`,
        `Pools: up ${amount(a.poolUp)}, down ${amount(a.poolDown)}; fee ${amount(a.fee)}`,
        filled1 + filled2 > 0
          ? `⚠️ Hours filled from gaps: Day 1 ${filled1}/24, Day 2 ${filled2}/24 (no checkpoint recorded in those ` +
            `hours' windows: check that the keeper runs)`
          : "Hours filled from gaps: none",
        ...(note ? [note] : []),
        txLink(network, receipt.hash),
      ];
      logger(lines.join("\n"), "success");
    }
  }

  if (!recorded) {
    logger(
      `[${network}] ${label}: transaction confirmed but recorded nothing (another caller got there first)`,
      "warn",
    );
  }
}

/**
 * Alerts when a live round, or one waiting for its closing reading, is missing the current hour's checkpoint and
 * checkpointDue() says it cannot be recorded: the window is open and the hour unrecorded, so the index source must
 * be reading invalid (or below the last checkpoint). Nobody can record the hour, keeper or user. The hour comes from
 * the block the snapshot was read at, not the wall clock, so a lagging RPC cannot make a healthy source look stuck.
 */
async function alertIfCheckpointStuck(
  { market, address, logger, network }: MarketRun,
  blockTime: bigint,
  decision: PokeDecision,
): Promise<void> {
  const hour = hourInsideCheckpointWindow(blockTime);
  if (hour === null) return;
  const checkpoint = await market.checkpoints(hour);
  if (BigInt(checkpoint.timestamp) !== 0n) return; // recorded
  const effects = [
    decision.liveRounds.length > 0
      ? `Live rounds (${decision.liveRounds.map(utc).join(", ")}) will have this hour filled from the average ` +
        `across the gap.`
      : null,
    decision.closingRounds.length > 0
      ? `Rounds waiting for their closing reading (${decision.closingRounds.map(utc).join(", ")}) keep waiting.`
      : null,
  ].filter(Boolean);
  logger(
    `[${network}] RateUpDown ${address}: the ${utc(hour)} checkpoint is unrecorded and cannot be recorded ` +
      `(checkpointDue() is false inside the window at block time ${utcSeconds(blockTime)}, so the index source ` +
      `reads invalid or below the last checkpoint). ${effects.join(" ")} A round refunds only if the source stays ` +
      `unusable for 5 days past its end.`,
    "error",
  );
}

/**
 * Once an hour (housekeeping slot), on the hour's checkpoint, whoever recorded it: a warning when nobody did although
 * a round needed it (alertIfHourMissed), or an error when it flags an Aave rate-curve change (alertIfCurveFlagged).
 * `rounds`/`states`: roundsToCheck and sweepRounds with their getRound states.
 */
async function checkHourCheckpoint(
  run: MarketRun,
  hour: bigint,
  lastHour: bigint,
  rounds: readonly bigint[],
  states: readonly RoundState[],
): Promise<void> {
  const current = await run.market.checkpoints(hour);
  if (BigInt(current.timestamp) === 0n) alertIfHourMissed(run, hour, lastHour, rounds, states);
  else await alertIfCurveFlagged(run, hour, current, rounds, states);
}

/**
 * Warns (Slack) when the hour's checkpoint was not recorded although a round needed it: its hours around the gap
 * take the gap's average rate, which costs precision and, if nobody else records, lets whoever records sway close
 * rounds. A round never refunds for it. This is the defence the backtests point to (keep the keeper healthy), and it
 * covers what alertIfCheckpointStuck does not: a keeper that did not run, or whose pokes failed. In dry-run the
 * keeper records nothing, so a miss is expected and stays in CloudWatch.
 */
function alertIfHourMissed(
  { address, logger, network }: MarketRun,
  hour: bigint,
  lastHour: bigint,
  rounds: readonly bigint[],
  states: readonly RoundState[],
): void {
  const { filled, closing } = roundsMissingHour(hour, lastHour, rounds, states);
  if (filled.length === 0 && closing.length === 0) return;
  const effects = [
    filled.length > 0
      ? `Live rounds (${filled.map(utc).join(", ")}) will have the hours around it filled from the gap's average ` +
        `(they still resolve).`
      : null,
    closing.length > 0
      ? `Rounds ${closing.map(utc).join(", ")} still wait for their closing reading and settle once the next ` +
        `checkpoint is recorded.`
      : null,
  ].filter(Boolean);
  const text =
    `[${network}] RateUpDown ${address}: the ${utc(hour)} checkpoint was not recorded. ${effects.join(" ")} ` +
    `Check the keeper: it should record every hour a round is live (if a "cannot be recorded" error was posted for ` +
    `this hour, the rate source is the cause).`;
  if (writesEnabled()) logger(text, "alert");
  else logger(`${text} (Dry run: this keeper records nothing, so CloudWatch only.)`, "warn");
}

/**
 * Posts an error when the hour's checkpoint flags an Aave rate-curve change. Every round counting it will refund
 * (roundsCoveringHour). When the recorded checkpoint before it is flagged too, the curve is most likely unreadable
 * (an Aave upgrade the contract's reads do not understand), and the contract then flags every checkpoint: every
 * round refunds until it reads again, and new bets go into rounds that cannot resolve.
 */
async function alertIfCurveFlagged(
  { market, address, logger, network }: MarketRun,
  hour: bigint,
  current: any,
  rounds: readonly bigint[],
  states: readonly RoundState[],
): Promise<void> {
  if (!Boolean(current.curveChanged)) return;
  const prevGap = BigInt(current.prevGap); // 0 only on the deploy-time genesis checkpoint, which is never flagged
  const prevHour = hour - prevGap * HOUR;
  const affected = roundsCoveringHour(hour, prevHour, rounds, states);
  const refunds = affected.length
    ? `Rounds ${affected.map(utc).join(", ")} will refund.`
    : "No started round counts it.";
  const previous = prevGap > 0n ? await market.checkpoints(prevHour) : null;
  if (previous && Boolean(previous.curveChanged)) {
    logger(
      `[${network}] RateUpDown ${address}: the ${utc(prevHour)} and ${utc(hour)} checkpoints (two recorded in a ` +
        `row) BOTH flag an Aave rate-curve change. The curve is probably unreadable (Aave pool or strategy ` +
        `upgrade?): the contract then flags every checkpoint, so every round refunds until it reads again. ` +
        `${refunds} Consider pausing new bets (owner: pause()) until the curve reads cleanly.`,
      "error",
    );
  } else {
    logger(
      `[${network}] RateUpDown ${address}: the ${utc(hour)} checkpoint flags an Aave rate-curve change ` +
        `(governance or a risk steward retuned the curve). ${refunds}`,
      "error",
    );
  }
}

/**
 * Once an hour (housekeeping slot), when nothing is due: settles up to SWEEP_MAX_PER_RUN started rounds older than
 * dueRound() reaches, oldest first, that can settle (closed, or past READING_GRACE). They are left pending only
 * after an outage longer than dueRound()'s ~1-week reach. settle(t) needs no checkpoint window. Returns whether a
 * transaction was sent.
 */
async function sweepStrandedRounds(
  run: MarketRun,
  older: readonly bigint[],
  states: readonly RoundState[],
  dueRound: bigint,
  lastHour: bigint,
  blockTime: bigint,
): Promise<boolean> {
  const { market, address, logger, network } = run;
  const stranded = strandedRounds(dueRound, older, states, lastHour, blockTime);
  if (stranded.length === 0) return false;

  console.log(
    `  ${address}: stranded rounds (older than dueRound() reaches, still pending): ${stranded.map(utc).join(", ")}` +
      ` (settling up to ${SWEEP_MAX_PER_RUN} this run)`,
  );
  let sent = false;
  for (const t of stranded) {
    try {
      await market.settle.staticCall(t); // never send a guaranteed revert
    } catch (err: any) {
      if (revertName(err) === "AwaitingReading") {
        // Past READING_GRACE without a closing checkpoint, but the source reads cleanly: it settles (normally) once
        // the next checkpoint is recorded, which the keeper does while it waits.
        console.log(`  ${address}: stranded round ${utc(t)} waits for its closing reading (the source reads cleanly)`);
        continue;
      }
      logger(
        `[${network}] RateUpDown ${address}: settle(${t}) for stranded round ${utc(t)} would revert: ${err.message}`,
        "error",
      );
      continue;
    }
    const note =
      "Stranded round: dueRound() no longer reached it (nothing settled it for over a week), so the keeper's " +
      "hourly sweep settled it.";
    sent =
      (await sendAndReport(run, "settle", [t], `settle stranded round ${utc(t)}`, blockTime, "info", note)) || sent;
  }
  return sent;
}

/** The market's stake-token symbol and decimals, or null if they cannot be read (logs then show raw amounts). */
async function tokenInfo(market: ethers.Contract, network: string, address: string): Promise<TokenInfo | null> {
  const key = `${network}:${address.toLowerCase()}`;
  const cached = tokenCache.get(key);
  if (cached) return cached;
  try {
    const tokenAddress: string = await market.TOKEN();
    const token = new ethers.Contract(tokenAddress, ERC20_METADATA_ABI, market.runner);
    const [symbol, decimals] = await Promise.all([token.symbol() as Promise<string>, token.decimals()]);
    const info = { symbol, decimals: Number(decimals) };
    tokenCache.set(key, info);
    return info;
  } catch (err: any) {
    console.warn(`  ${address}: could not read the stake token's symbol/decimals: ${err.message}`);
    return null; // not cached: a transient RPC error should not stick
  }
}
