/**
 * RateUpDown upkeep: market-list parsing, the poke decision, the sweep, the hourly checks (missed hour, curve flag)
 * and the time arithmetic (rate_updown_plan.ts), plus the config getters they read and the ABI fragments
 * the keeper calls. Offline (no RPC, no AWS). Run from this package: `npm test` (tsx --test, Node's built-in
 * runner); CI runs it from the repo root (.github/workflows/lint.yaml).
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";

import { KEEPER_CONFIG, parseKillSwitch } from "./config";
import { RATE_UPDOWN_ABI } from "./constants";
// The contract's full ABI, copied from the Forge artifact for the /bet page (regenerated whenever the contract changes).
import { RATE_UP_DOWN_ABI } from "../../nextjs/utils/rateUpDown/abi";
import {
  CHECKPOINT_WINDOW_SEC,
  DAY,
  HOUR,
  LOCK_OFFSET_SEC,
  READING_GRACE_SEC,
  SETTLE_DELAY_SEC,
  SWEEP_DAYS,
  SWEEP_MAX_PER_RUN,
  awaitingClosingReading,
  decidePoke,
  explainOutcome,
  hourInsideCheckpointWindow,
  hourStart,
  hourToWaitFor,
  housekeepingHour,
  isFirstRunAfter,
  isFirstRunWhenSettleable,
  isNoReadingTie,
  mayGainWorkBeforeInclusion,
  resolveRateUpDownMarkets,
  roundsCoveringHour,
  roundsMissingHour,
  roundsToCheck,
  strandedRounds,
  sweepRounds,
  type RoundState,
  type SettledRound,
  type UpkeepSnapshot,
} from "./rate_updown_plan";

/** Runs `fn` with the given env vars set (undefined = unset), restoring them afterwards. */
function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** RateUpDown.openRound() at block time `now`: the next 12:00 UTC strictly after it. */
function contractOpenRound(now: bigint): bigint {
  let t = now - (now % DAY) + LOCK_OFFSET_SEC;
  if (t <= now) t += DAY;
  return t;
}

/** The rounds RateUpDown.dueRound() considers at block time `now`: the latest settleable one and the six before it
 *  (SETTLE_LOOKBACK = 7). */
function contractDueCandidates(now: bigint): bigint[] {
  const latest = now - SETTLE_DELAY_SEC - 1n;
  const t = latest - ((latest - LOCK_OFFSET_SEC) % DAY);
  return Array.from({ length: 7 }, (_, i) => t - BigInt(i) * DAY);
}

const KNOWN = ["sepolia", "mainnet", "base", "arbitrum", "optimism"];

// Real checksummed mainnet addresses (USDC, USDT, WETH), used only as well-formed address fixtures.
const A = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const B = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const C = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

describe("resolveRateUpDownMarkets", () => {
  const defaults = { mainnet: [A] };

  test("unset or blank override keeps the constants", () => {
    for (const env of [undefined, "", "   ", " \t "]) {
      const r = resolveRateUpDownMarkets(env, defaults, KNOWN);
      assert.equal(r.source, "constants");
      assert.deepEqual(r.markets, { mainnet: [A] });
      assert.deepEqual(r.errors, []);
    }
  });

  test("empty constants give no markets and no errors", () => {
    const r = resolveRateUpDownMarkets(undefined, { mainnet: [] }, KNOWN);
    assert.deepEqual(r.markets, {});
    assert.deepEqual(r.errors, []);
  });

  test("override replaces the constants and checksums lowercase addresses", () => {
    const r = resolveRateUpDownMarkets(`mainnet:${B.toLowerCase()}`, defaults, KNOWN);
    assert.equal(r.source, "env");
    assert.deepEqual(r.markets, { mainnet: [B] });
    assert.deepEqual(r.errors, []);
  });

  test("several entries across networks, with whitespace, case and a trailing comma", () => {
    const r = resolveRateUpDownMarkets(` MAINNET : ${A} ,mainnet:${B},, Sepolia:${C}, `, defaults, KNOWN);
    assert.deepEqual(r.markets, { mainnet: [A, B], sepolia: [C] });
    assert.deepEqual(r.errors, []);
  });

  test("duplicates are dropped whatever their case, keeping first-seen order", () => {
    const r = resolveRateUpDownMarkets(`mainnet:${B},mainnet:${A},mainnet:${B.toLowerCase()}`, {}, KNOWN);
    assert.deepEqual(r.markets, { mainnet: [B, A] });
    assert.deepEqual(r.errors, []);
  });

  test("an unknown network is ignored with an error; the rest still apply", () => {
    const r = resolveRateUpDownMarkets(`polygon:${A},mainnet:${B}`, defaults, KNOWN);
    assert.deepEqual(r.markets, { mainnet: [B] });
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /unknown network "polygon"/);
  });

  test("invalid addresses are ignored with an error each", () => {
    const badChecksum = A.replace("A0b8", "a0B8"); // mixed case with a wrong checksum
    const bad = [
      "0x1234", // too short
      `${A}00`, // too long
      "0xZZb86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // not hex
      badChecksum,
      "XE7338O073KYGTWWZN0F2WZ0R8PX5ZPPZS", // ICAP, which ethers.getAddress would accept
      "0x0000000000000000000000000000000000000000",
      A.slice(2), // no 0x
      "", // "mainnet:" with nothing after it
    ];
    const env = [...bad.map(x => `mainnet:${x}`), `mainnet:${C}`].join(",");
    const r = resolveRateUpDownMarkets(env, defaults, KNOWN);
    assert.deepEqual(r.markets, { mainnet: [C] });
    assert.equal(r.errors.length, bad.length);
    for (const e of r.errors) assert.match(e, /invalid address/);
  });

  test("an entry without network:address syntax is ignored with an error", () => {
    const r = resolveRateUpDownMarkets(`${A},:${B},mainnet:${C}`, defaults, KNOWN);
    assert.deepEqual(r.markets, { mainnet: [C] });
    assert.equal(r.errors.length, 2);
    for (const e of r.errors) assert.match(e, /not <network>:<address>/);
  });

  test("an override with no valid entry yields no markets (no silent fallback to constants)", () => {
    const r = resolveRateUpDownMarkets("mainnet:0xnope", defaults, KNOWN);
    assert.equal(r.source, "env");
    assert.deepEqual(r.markets, {});
    assert.equal(r.errors.length, 1);
  });

  test("bad entries in the constants are reported too", () => {
    const r = resolveRateUpDownMarkets(undefined, { mainnet: [A, "0xdead"], polygon: [B] }, KNOWN);
    assert.deepEqual(r.markets, { mainnet: [A] });
    assert.equal(r.errors.length, 2);
  });
});

describe("parseKillSwitch / KEEPER_RATE_UPDOWN_ENABLED", () => {
  test("unset, blank and the usual 'on' spellings enable", () => {
    for (const raw of [undefined, "", "  ", "true", "TRUE", " True ", "1", "on", "yes", "enabled"]) {
      assert.deepEqual(parseKillSwitch(raw), { enabled: true, invalid: null }, String(raw));
    }
  });

  test("the usual 'off' spellings disable, whatever their case or surrounding whitespace", () => {
    for (const raw of ["false", "False", "FALSE", "false ", " false\n", "0", "off", "OFF", "no", "disabled"]) {
      assert.deepEqual(parseKillSwitch(raw), { enabled: false, invalid: null }, raw);
    }
  });

  test("anything else fails closed (off) and is reported", () => {
    for (const raw of ["flase", "disable", "nope", "2"]) {
      assert.deepEqual(parseKillSwitch(raw), { enabled: false, invalid: raw }, raw);
    }
  });

  test("the config getters read it at access time", () => {
    withEnv({ KEEPER_RATE_UPDOWN_ENABLED: undefined }, () => {
      assert.equal(KEEPER_CONFIG.rateUpDown.enabled, true);
      assert.equal(KEEPER_CONFIG.rateUpDown.enabledInvalidValue, null);
    });
    withEnv({ KEEPER_RATE_UPDOWN_ENABLED: "FALSE" }, () => assert.equal(KEEPER_CONFIG.rateUpDown.enabled, false));
    withEnv({ KEEPER_RATE_UPDOWN_ENABLED: "flase" }, () => {
      assert.equal(KEEPER_CONFIG.rateUpDown.enabled, false);
      assert.equal(KEEPER_CONFIG.rateUpDown.enabledInvalidValue, "flase");
    });
  });
});

describe("KEEPER_CONFIG chain lists and thresholds (lazy env getters)", () => {
  test("rateUpDown.chains defaults to KEEPER_CHAINS; KEEPER_RATE_UPDOWN_CHAINS replaces it", () => {
    withEnv({ KEEPER_CHAINS: "base, Mainnet", KEEPER_NETWORK: undefined, KEEPER_RATE_UPDOWN_CHAINS: undefined }, () => {
      assert.deepEqual(KEEPER_CONFIG.chains, ["base", "mainnet"]);
      assert.deepEqual(KEEPER_CONFIG.rateUpDown.chains, ["base", "mainnet"]);
    });
    withEnv({ KEEPER_CHAINS: "base", KEEPER_RATE_UPDOWN_CHAINS: "  " }, () => {
      assert.deepEqual(KEEPER_CONFIG.rateUpDown.chains, ["base"]);
    });
    withEnv({ KEEPER_CHAINS: "base", KEEPER_RATE_UPDOWN_CHAINS: " MAINNET " }, () => {
      assert.deepEqual(KEEPER_CONFIG.chains, ["base"]);
      assert.deepEqual(KEEPER_CONFIG.rateUpDown.chains, ["mainnet"]);
    });
    withEnv({ KEEPER_CHAINS: undefined, KEEPER_NETWORK: undefined, KEEPER_RATE_UPDOWN_CHAINS: undefined }, () => {
      assert.deepEqual(KEEPER_CONFIG.rateUpDown.chains, ["base", "sepolia"]); // the KEEPER_CHAINS code default
    });
  });

  test("lowBalanceThresholdEthFor: per-network value, else the shared one, else 0.01", () => {
    withEnv({ KEEPER_LOW_BALANCE_ETH: undefined, KEEPER_LOW_BALANCE_ETH_MAINNET: undefined }, () => {
      assert.equal(KEEPER_CONFIG.lowBalanceThresholdEthFor("mainnet"), 0.01);
    });
    withEnv({ KEEPER_LOW_BALANCE_ETH: "0.02", KEEPER_LOW_BALANCE_ETH_MAINNET: undefined }, () => {
      assert.equal(KEEPER_CONFIG.lowBalanceThresholdEthFor("mainnet"), 0.02);
    });
    withEnv({ KEEPER_LOW_BALANCE_ETH: "0.02", KEEPER_LOW_BALANCE_ETH_MAINNET: "0.1" }, () => {
      assert.equal(KEEPER_CONFIG.lowBalanceThresholdEthFor("mainnet"), 0.1);
      assert.equal(KEEPER_CONFIG.lowBalanceThresholdEthFor("base"), 0.02);
    });
    withEnv({ KEEPER_LOW_BALANCE_ETH: "0.02", KEEPER_LOW_BALANCE_ETH_MAINNET: " " }, () => {
      assert.equal(KEEPER_CONFIG.lowBalanceThresholdEthFor("mainnet"), 0.02);
    });
  });

  test("marketsOverride is read at access time (after secrets load), not at import", () => {
    const saved = process.env.KEEPER_RATE_UPDOWN_MARKETS;
    try {
      delete process.env.KEEPER_RATE_UPDOWN_MARKETS;
      assert.equal(KEEPER_CONFIG.rateUpDown.marketsOverride, undefined);
      process.env.KEEPER_RATE_UPDOWN_MARKETS = `mainnet:${A}`;
      assert.equal(KEEPER_CONFIG.rateUpDown.marketsOverride, `mainnet:${A}`);
    } finally {
      if (saved === undefined) delete process.env.KEEPER_RATE_UPDOWN_MARKETS;
      else process.env.KEEPER_RATE_UPDOWN_MARKETS = saved;
    }
  });
});

// Round O locks 2026-10-08 12:00 UTC; betting on it is open during [O - 1d, O).
const O = 1_791_460_800n;
/** 14:05 UTC on O's betting day, inside the 14:00 window; the 13:00 checkpoint is the latest recorded. */
const MID_DAY = O - DAY + 2n * HOUR + 5n * 60n;
const idle: RoundState = { started: false, outcome: 0, poolUp: 0n, poolDown: 0n };
const live: RoundState = { started: true, outcome: 0, poolUp: 150n, poolDown: 80n };
const onlyUp: RoundState = { started: true, outcome: 0, poolUp: 100n, poolDown: 0n };
const onlyDown: RoundState = { started: true, outcome: 0, poolUp: 0n, poolDown: 100n };
const settledUp: RoundState = { started: true, outcome: 1, poolUp: 150n, poolDown: 80n };

describe("decidePoke", () => {
  /** rounds = [O, O-1d, O-2d, O-3d]; older = sweepRounds(O) = [O-4d … O-10d]. Default: 14:05, 13:00 recorded. */
  const snap = (over: Partial<UpkeepSnapshot> = {}): UpkeepSnapshot => ({
    openRound: O,
    checkpointDue: false,
    dueRound: 0n,
    lastHour: hourStart(MID_DAY) - HOUR,
    blockTime: MID_DAY,
    rounds: [idle, idle, idle, idle],
    older: sweepRounds(O).map(() => idle),
    ...over,
  });
  /** 12:05 on O's betting day: the 12:00 window, with 11:00 the latest checkpoint (12:00 not recorded yet). */
  const noonWindow = { blockTime: O - DAY + 5n * 60n, lastHour: O - DAY - HOUR };

  test("roundsToCheck is the open round and the three before it", () => {
    assert.deepEqual(roundsToCheck(O), [O, O - DAY, O - 2n * DAY, O - 3n * DAY]);
  });

  test("idle market: checkpoint due but no round started, so no poke (costs no gas)", () => {
    const d = decidePoke(snap({ checkpointDue: true }));
    assert.equal(d.poke, false);
    assert.equal(d.checkpoint, false);
    assert.deepEqual(d.liveRounds, []);
    assert.deepEqual(d.closingRounds, []);
    assert.match(d.reason, /idle/);
  });

  test("nothing due at all: no poke", () => {
    assert.equal(decidePoke(snap()).poke, false);
  });

  test("a live round but no checkpoint due (recorded already, or window closed): no poke", () => {
    const d = decidePoke(snap({ rounds: [live, live, idle, idle] }));
    assert.equal(d.poke, false);
    assert.deepEqual(d.liveRounds, [O, O - DAY]);
  });

  for (const [i, name] of [
    [0, "the open round (betting day keeps the curve fingerprint fresh)"],
    [1, "openRound - 1d (Day 1 running)"],
    [2, "openRound - 2d (Day 2 running)"],
  ] as const) {
    test(`checkpoint due while ${name} is live: poke`, () => {
      const rounds = [idle, idle, idle, idle];
      rounds[i] = live;
      const d = decidePoke(snap({ checkpointDue: true, rounds }));
      assert.equal(d.poke, true);
      assert.equal(d.checkpoint, true);
      assert.equal(d.settleRound, 0n);
      assert.deepEqual(d.liveRounds, [O - BigInt(i) * DAY]);
      assert.deepEqual(d.closingRounds, []);
    });
  }

  test("12:00-12:20 on t + 48h: openRound - 3d needs its closing checkpoint, one-sided or not", () => {
    for (const round of [live, onlyUp, onlyDown]) {
      const d = decidePoke(snap({ ...noonWindow, checkpointDue: true, rounds: [idle, idle, idle, round] }));
      assert.equal(d.poke, true);
      assert.equal(d.checkpoint, true);
      assert.deepEqual(d.closingRounds, [O - 3n * DAY]);
      assert.deepEqual(d.liveRounds, []);
      assert.deepEqual(d.oneSidedRounds, []);
      assert.match(d.reason, /1 round\(s\) wait for their closing reading/);
    }
  });

  test("12:00 missed: openRound - 3d still waits, and the 13:00 window records its closing checkpoint", () => {
    const at1305 = { blockTime: O - DAY + HOUR + 5n * 60n, lastHour: O - DAY - HOUR };
    const d = decidePoke(snap({ ...at1305, checkpointDue: true, rounds: [idle, idle, idle, onlyUp] }));
    assert.equal(d.poke, true);
    assert.deepEqual(d.closingRounds, [O - 3n * DAY]);
    // Outside a window nothing can record it yet: no poke, but the round is still listed as waiting.
    const at1230 = { blockTime: O - DAY + 30n * 60n, lastHour: O - DAY - HOUR };
    const e = decidePoke(snap({ ...at1230, rounds: [idle, idle, idle, onlyUp] }));
    assert.equal(e.poke, false);
    assert.deepEqual(e.closingRounds, [O - 3n * DAY]);
    assert.match(e.reason, /nothing due/);
  });

  test("a closed round (closing checkpoint recorded, settlement pending) needs nothing", () => {
    // 12:05 with the 12:00 checkpoint recorded: openRound - 3d only waits for 12:20.
    const closed = { blockTime: O - DAY + 5n * 60n, lastHour: O - DAY };
    const d = decidePoke(snap({ ...closed, checkpointDue: false, rounds: [idle, idle, idle, live] }));
    assert.equal(d.poke, false);
    assert.deepEqual(d.liveRounds, []);
    assert.deepEqual(d.closingRounds, []);
    // Later the same day it is the same: nothing for it until dueRound() names it.
    const e = decidePoke(snap({ checkpointDue: true, rounds: [idle, idle, idle, live] }));
    assert.equal(e.poke, false);
    assert.deepEqual(e.closingRounds, []);
  });

  test("an older round (sweep range) waiting for its closing reading with nothing live: checkpoint", () => {
    const older = sweepRounds(O).map(() => idle);
    older[0] = onlyDown; // O - 4d; nothing recorded since before its t + 48h (O - 2d)
    const stale = { lastHour: O - 2n * DAY - 3n * HOUR };
    const d = decidePoke(snap({ ...stale, checkpointDue: true, older }));
    assert.equal(d.poke, true);
    assert.equal(d.checkpoint, true);
    assert.deepEqual(d.closingRounds, [O - 4n * DAY]);
    assert.deepEqual(d.liveRounds, []);
    // Once it has its closing checkpoint, it is not waiting any more.
    const e = decidePoke(snap({ checkpointDue: true, older }));
    assert.equal(e.poke, false);
    assert.deepEqual(e.closingRounds, []);
  });

  test("a settled round needs no more checkpoints", () => {
    const d = decidePoke(snap({ ...noonWindow, checkpointDue: true, rounds: [idle, idle, idle, settledUp] }));
    assert.equal(d.poke, false);
    assert.deepEqual(d.liveRounds, []);
    assert.deepEqual(d.closingRounds, []);
  });

  test("a due round is always poked, even with nothing live and no checkpoint due", () => {
    const due = O - 3n * DAY;
    const d = decidePoke(snap({ dueRound: due }));
    assert.equal(d.poke, true);
    assert.equal(d.settleRound, due);
    assert.equal(d.checkpoint, false);
  });

  test("due round and a due checkpoint with live rounds: one poke does both", () => {
    const due = O - 4n * DAY;
    const d = decidePoke(snap({ dueRound: due, checkpointDue: true, rounds: [live, idle, live, idle] }));
    assert.equal(d.poke, true);
    assert.equal(d.settleRound, due);
    assert.equal(d.checkpoint, true);
    assert.deepEqual(d.liveRounds, [O, O - 2n * DAY]);
  });

  test("due round with a due checkpoint but nothing live: still poked for the settlement", () => {
    const d = decidePoke(snap({ dueRound: O - 3n * DAY, checkpointDue: true }));
    assert.equal(d.poke, true);
    assert.equal(d.checkpoint, false);
  });

  test("a round whose betting closed with one side empty can only refund: no hourly checkpoints for it", () => {
    for (const i of [1, 2]) {
      for (const oneSided of [onlyUp, onlyDown]) {
        const rounds = [idle, idle, idle, idle];
        rounds[i] = oneSided;
        const d = decidePoke(snap({ checkpointDue: true, rounds }));
        assert.equal(d.poke, false, `index ${i}`);
        assert.deepEqual(d.liveRounds, []);
        assert.deepEqual(d.oneSidedRounds, [O - BigInt(i) * DAY]);
        assert.match(d.reason, /one-sided/);
      }
    }
  });

  test("the open round stays live while one-sided: a bet on the empty side can still arrive", () => {
    const d = decidePoke(snap({ checkpointDue: true, rounds: [onlyUp, idle, idle, idle] }));
    assert.equal(d.poke, true);
    assert.deepEqual(d.liveRounds, [O]);
    assert.deepEqual(d.oneSidedRounds, []);
  });

  test("live, one-sided and closing rounds together: the checkpoint is recorded", () => {
    const d = decidePoke(snap({ ...noonWindow, checkpointDue: true, rounds: [idle, onlyDown, live, onlyUp] }));
    assert.equal(d.poke, true);
    assert.deepEqual(d.liveRounds, [O - 2n * DAY]);
    assert.deepEqual(d.oneSidedRounds, [O - DAY]);
    assert.deepEqual(d.closingRounds, [O - 3n * DAY]);
    assert.match(d.reason, /1 round\(s\) are live and 1 round\(s\) wait for their closing reading/);
  });

  test("a one-sided round that is due is still settled (dueRound pokes regardless)", () => {
    const d = decidePoke(snap({ dueRound: O - 3n * DAY, rounds: [idle, idle, idle, onlyUp] }));
    assert.equal(d.poke, true);
    assert.equal(d.settleRound, O - 3n * DAY);
  });

  test("wrong number of round states throws instead of guessing", () => {
    assert.throws(() => decidePoke(snap({ rounds: [live, live, live] })), /expected 4 round states/);
    assert.throws(() => decidePoke(snap({ older: [live] })), /expected 7 older round states/);
  });
});

describe("awaitingClosingReading (settlement waits for the first checkpoint at or after t + 48h)", () => {
  const t = O - 3n * DAY;
  const end = t + 2n * DAY; // 12:00 on O - 1d

  test("from 12:00 on t + 48h (not 12:20) until a checkpoint at or after it is recorded", () => {
    assert.equal(awaitingClosingReading(t, live, end - HOUR, end - 1n), false); // Day 2 still running
    assert.equal(awaitingClosingReading(t, live, end - HOUR, end), true);
    assert.equal(awaitingClosingReading(t, live, end - HOUR, end + 5n * HOUR), true);
    assert.equal(awaitingClosingReading(t, live, end, end + 60n), false); // its 12:00 checkpoint is recorded
    assert.equal(awaitingClosingReading(t, live, end + 3n * HOUR, end + 3n * HOUR + 60n), false); // a later one
  });

  test("one-sided rounds wait too; unstarted and settled rounds do not", () => {
    assert.equal(awaitingClosingReading(t, onlyUp, end - HOUR, end + 60n), true);
    assert.equal(awaitingClosingReading(t, idle, end - HOUR, end + 60n), false);
    assert.equal(awaitingClosingReading(t, settledUp, end - HOUR, end + 60n), false);
  });
});

describe("sweep of stranded rounds", () => {
  test("sweepRounds is openRound - 4d … openRound - (3 + SWEEP_DAYS)d", () => {
    const r = sweepRounds(O);
    assert.equal(r.length, SWEEP_DAYS);
    assert.equal(r[0], O - 4n * DAY);
    assert.equal(r[r.length - 1], O - BigInt(3 + SWEEP_DAYS) * DAY);
  });

  test("every swept round is past its settlement time, at any block time", () => {
    // Every 10 minutes over two days, plus the edges of the 12:00-12:20 window.
    const start = O - 2n * DAY;
    const times = Array.from({ length: 2 * 144 }, (_, i) => start + BigInt(i) * 600n);
    const day = start - (start % DAY);
    times.push(day + LOCK_OFFSET_SEC, day + LOCK_OFFSET_SEC + CHECKPOINT_WINDOW_SEC, day + LOCK_OFFSET_SEC + 1201n);
    for (const now of times) {
      for (const t of sweepRounds(contractOpenRound(now))) {
        assert.ok(now > t + SETTLE_DELAY_SEC, `round ${t} not settleable at ${now}`);
      }
    }
  });

  test("dueRound()'s seven rounds plus the sweep reach every settleable round back to openRound - (3 + SWEEP_DAYS)d", () => {
    const start = O - 2n * DAY;
    for (let i = 0n; i < 288n; i++) {
      const now = start + i * 600n;
      const open = contractOpenRound(now);
      const reached = new Set([...contractDueCandidates(now), ...sweepRounds(open)]);
      for (let k = 3n; k <= BigInt(3 + SWEEP_DAYS); k++) {
        const t = open - k * DAY;
        if (now > t + SETTLE_DELAY_SEC) assert.ok(reached.has(t), `round ${t} unreachable at ${now}`);
      }
    }
  });

  const recent = hourStart(MID_DAY) - HOUR; // every swept round has its closing checkpoint

  test("strandedRounds: started and pending, oldest first, capped", () => {
    const rounds = sweepRounds(O); // newest first
    const states = rounds.map(() => idle);
    states[0] = live; // O - 4d
    states[2] = onlyUp; // O - 6d (one-sided rounds still need settling: it refunds and returns the stake)
    states[3] = settledUp; // O - 7d
    states[5] = live; // O - 9d
    states[6] = live; // O - 10d
    assert.deepEqual(strandedRounds(0n, rounds, states, recent, MID_DAY), [O - 10n * DAY, O - 9n * DAY, O - 6n * DAY]);
    assert.equal(SWEEP_MAX_PER_RUN, 3);
    assert.deepEqual(strandedRounds(0n, rounds, states, recent, MID_DAY, 5), [
      O - 10n * DAY,
      O - 9n * DAY,
      O - 6n * DAY,
      O - 4n * DAY,
    ]);
  });

  test("strandedRounds keeps only rounds that can settle: closed, or past READING_GRACE", () => {
    const rounds = sweepRounds(O);
    const states = rounds.map(() => live);
    // Nothing recorded since 15:00 on O - 7d: closed are the rounds with t + 48h <= then (O - 9d, O - 10d).
    const lastHour = O - 7n * DAY + 3n * HOUR;
    // Past the grace at block time MID_DAY: t + 48h + 5d < MID_DAY, i.e. O - 8d and older.
    assert.deepEqual(strandedRounds(0n, rounds, states, lastHour, MID_DAY, 7), [
      O - 10n * DAY,
      O - 9n * DAY,
      O - 8n * DAY,
    ]);
    // The grace is strict, as in the contract: block time must be past t + 48h + READING_GRACE.
    const t = O - 7n * DAY;
    const grace = t + 2n * DAY + READING_GRACE_SEC;
    assert.equal(strandedRounds(0n, rounds, states, lastHour, grace, 7).includes(t), false);
    assert.equal(strandedRounds(0n, rounds, states, lastHour, grace + 1n, 7).includes(t), true);
  });

  test("strandedRounds waits while dueRound() has a round for poke() to settle", () => {
    const rounds = sweepRounds(O);
    assert.deepEqual(
      strandedRounds(
        O - 3n * DAY,
        rounds,
        rounds.map(() => live),
        recent,
        MID_DAY,
      ),
      [],
    );
  });

  test("strandedRounds rejects mismatched inputs", () => {
    assert.throws(() => strandedRounds(0n, sweepRounds(O), [live], recent, MID_DAY), /expected 7 round states/);
  });
});

describe("hourInsideCheckpointWindow", () => {
  const H = 1_791_464_400n; // an exact hour (2026-10-08 13:00 UTC), block time

  test("inside the window, a minute from either edge", () => {
    assert.equal(hourInsideCheckpointWindow(H + 60n), H);
    assert.equal(hourInsideCheckpointWindow(H + 600n), H);
    assert.equal(hourInsideCheckpointWindow(H + 19n * 60n), H);
  });

  test("too close to an edge, or outside the window", () => {
    assert.equal(hourInsideCheckpointWindow(H), null); // the chain may not have reached the hour yet
    assert.equal(hourInsideCheckpointWindow(H + 59n), null);
    assert.equal(hourInsideCheckpointWindow(H + 19n * 60n + 1n), null); // the chain may already be past :20
    assert.equal(hourInsideCheckpointWindow(H + 30n * 60n), null);
    assert.equal(hourInsideCheckpointWindow(H - 1n), null);
  });

  test("custom margin", () => {
    assert.equal(hourInsideCheckpointWindow(H + 5n, 0n), H);
    assert.equal(hourInsideCheckpointWindow(H + 20n * 60n, 0n), H);
    assert.equal(hourInsideCheckpointWindow(H + 20n * 60n + 1n, 0n), null);
  });
});

describe("hourToWaitFor (a run that starts just after the hour, before the hour's first block)", () => {
  const H = 1_791_464_400n; // 13:00 UTC

  test("clock in the new hour's window, chain still in the previous hour: wait for the hour", () => {
    assert.equal(hourToWaitFor(H - 3n, H + 5n), H);
    assert.equal(hourToWaitFor(H - 2n, H + 75n), H); // lagging RPC
    assert.equal(hourToWaitFor(H - 3600n, H + CHECKPOINT_WINDOW_SEC), H);
  });

  test("chain already in the clock's hour: no wait", () => {
    assert.equal(hourToWaitFor(H, H + 5n), null);
    assert.equal(hourToWaitFor(H + 7n, H + 9n), null);
    assert.equal(hourToWaitFor(H + 7n, H + 3n), null); // clock slightly behind the chain
  });

  test("clock past the window: nothing to wait for", () => {
    assert.equal(hourToWaitFor(H - 3n, H + CHECKPOINT_WINDOW_SEC + 1n), null);
    assert.equal(hourToWaitFor(H + 10n * 60n, H + 30n * 60n), null);
  });
});

describe("mayGainWorkBeforeInclusion (gas floor only where the estimate can fall short)", () => {
  const D = 1_791_417_600n; // 2026-10-08 00:00 UTC
  const settleTime = D + LOCK_OFFSET_SEC + CHECKPOINT_WINDOW_SEC; // 12:20:00, settleable strictly after

  test("just before an hour boundary: the next hour's checkpoint may become due", () => {
    assert.equal(mayGainWorkBeforeInclusion(D + 10n * HOUR - 1n), true);
    assert.equal(mayGainWorkBeforeInclusion(D + 10n * HOUR - 120n), true);
    assert.equal(mayGainWorkBeforeInclusion(D + 10n * HOUR - 121n), false);
  });

  test("just before 12:20:00 UTC: a round may become settleable", () => {
    assert.equal(mayGainWorkBeforeInclusion(settleTime), true); // not yet settleable at 12:20:00 itself
    assert.equal(mayGainWorkBeforeInclusion(settleTime - 119n), true);
    assert.equal(mayGainWorkBeforeInclusion(settleTime - 120n), false);
    assert.equal(mayGainWorkBeforeInclusion(settleTime + 1n), false); // already settleable: the estimate saw it
    assert.equal(mayGainWorkBeforeInclusion(D + 13n * HOUR + 20n * 60n - 10n), false); // 13:20 settles nothing
  });

  test("everywhere else the transaction can only find less to do", () => {
    for (const t of [D, D + 10n * HOUR, D + 10n * HOUR + 5n, D + 10n * HOUR + 30n * 60n, D + 12n * HOUR + 1n]) {
      assert.equal(mayGainWorkBeforeInclusion(t), false, `${t}`);
    }
  });

  test("covers every estimate whose inclusion (within the margin) crosses into new work", () => {
    for (let b = D + 11n * HOUR; b < D + 13n * HOUR; b += 7n) {
      for (const delay of [1n, 12n, 36n, 119n]) {
        const included = b + delay;
        const newHour = included / HOUR !== b / HOUR;
        const becomesSettleable = b <= settleTime && included > settleTime;
        if (newHour || becomesSettleable) assert.ok(mayGainWorkBeforeInclusion(b), `estimate at ${b}, +${delay}s`);
      }
    }
  });
});

describe("once-per-event timing (no state across invocations)", () => {
  const H = 1_791_464_400n; // 13:00 UTC, wall clock

  test("isFirstRunAfter: the run in (event, event + 15 min]", () => {
    assert.equal(isFirstRunAfter(H, H), false);
    assert.equal(isFirstRunAfter(H, H + 1n), true);
    assert.equal(isFirstRunAfter(H, H + 15n * 60n), true);
    assert.equal(isFirstRunAfter(H, H + 15n * 60n + 1n), false);
    assert.equal(isFirstRunAfter(H, H - 60n), false);
  });

  test("dry-run settlement card: the first run in which the round can settle, once", () => {
    const round = O - 2n * DAY; // closing checkpoint at 12:00 on O; settleable after O + 20 min
    // 12:00 recorded: prod's :30 run and dev's :21 run after 12:20, not the later ones.
    assert.equal(isFirstRunWhenSettleable(round, false, O + 30n * 60n + 4n), true); // prod 12:30
    assert.equal(isFirstRunWhenSettleable(round, false, O + 45n * 60n + 4n), false); // prod 12:45
    assert.equal(isFirstRunWhenSettleable(round, false, O + 21n * 60n + 4n), true); // dev 12:21
    assert.equal(isFirstRunWhenSettleable(round, false, O + 36n * 60n + 4n), false); // dev 12:36
    // 12:00 missed: the 13:00 window's poke records the closing reading and settles (prod 13:00, dev 13:06)...
    assert.equal(isFirstRunWhenSettleable(round, true, O + HOUR + 4n), true);
    assert.equal(isFirstRunWhenSettleable(round, true, O + HOUR + 6n * 60n + 4n), true);
    // ...but not again at 14:00 (in dry-run the reading is never recorded, so every window would offer it)...
    assert.equal(isFirstRunWhenSettleable(round, true, O + 2n * HOUR + 6n * 60n + 4n), false);
    // ...nor at 13:06 for a round that was already settleable at 12:21.
    assert.equal(isFirstRunWhenSettleable(round, false, O + HOUR + 6n * 60n + 4n), false);
  });

  test("housekeepingHour: exactly one run per hour on any 15-minute schedule", () => {
    assert.equal(housekeepingHour(H + 20n * 60n), null); // window still open at :20:00
    assert.equal(housekeepingHour(H + 20n * 60n + 1n), H);
    assert.equal(housekeepingHour(H + 35n * 60n), H);
    assert.equal(housekeepingHour(H + 35n * 60n + 1n), null);
    for (let offset = 0n; offset < 15n * 60n; offset += 30n) {
      // a run every 15 minutes, starting `offset` into the hour, reaching the step 3 s late
      const runs = [0n, 1n, 2n, 3n].map(k => H + offset + k * 15n * 60n + 3n);
      assert.equal(runs.filter(r => housekeepingHour(r) === H).length, 1, `offset ${offset}`);
    }
  });
});

describe("roundsCoveringHour (who a curve-change flag refunds)", () => {
  const rounds = roundsToCheck(O); // [O, O-1d, O-2d, O-3d]

  test("every checkpoint recorded: started, pending rounds with t <= hour <= t + 48h", () => {
    const states = [live, live, onlyUp, live];
    // 13:00 the day before O: covered by O-1d (Day 1) and O-2d (Day 2), not O (not locked yet) nor O-3d (ended).
    assert.deepEqual(roundsCoveringHour(O - DAY + HOUR, O - DAY, rounds, states), [O - DAY, O - 2n * DAY]);
    // 12:00 the day before O: also O-3d's closing checkpoint (t + 48h).
    assert.deepEqual(roundsCoveringHour(O - DAY, O - DAY - HOUR, rounds, states), [
      O - DAY,
      O - 2n * DAY,
      O - 3n * DAY,
    ]);
    // Settled and unstarted rounds are left out.
    assert.deepEqual(roundsCoveringHour(O - DAY, O - DAY - HOUR, rounds, [idle, settledUp, live, idle]), [
      O - 2n * DAY,
    ]);
  });

  test("t + 48h missed: the closing checkpoint after it counts; one after a recorded t + 48h does not", () => {
    const t = O - 3n * DAY;
    const end = t + 2n * DAY;
    assert.deepEqual(roundsCoveringHour(end + HOUR, end - HOUR, [t], [live]), [t]); // 13:00 closes it
    assert.deepEqual(roundsCoveringHour(end + 5n * HOUR, end - 2n * HOUR, [t], [live]), [t]); // a later closing one
    assert.deepEqual(roundsCoveringHour(end + HOUR, end, [t], [live]), []); // 12:00 was recorded: already closed
  });

  test("t missed: the first checkpoint after it counts, the one before it does not", () => {
    const t = O - DAY;
    assert.deepEqual(roundsCoveringHour(t + HOUR, t - HOUR, [t], [live]), [t]);
    assert.deepEqual(roundsCoveringHour(t - HOUR, t - 2n * HOUR, [t], [live]), []);
  });

  test("no checkpoint inside the round at all: it ties on one stretch, and no flag counts", () => {
    const t = O - 3n * DAY;
    const end = t + 2n * DAY;
    assert.deepEqual(roundsCoveringHour(end + HOUR, t - HOUR, [t], [live]), []);
    // A checkpoint at t + 48h or at t is inside the round, though.
    assert.deepEqual(roundsCoveringHour(end, t - HOUR, [t], [live]), [t]);
    assert.deepEqual(roundsCoveringHour(end + HOUR, t, [t], [live]), [t]);
  });
});

describe("roundsMissingHour (who the missed-hour warning names)", () => {
  const rounds = [...roundsToCheck(O), ...sweepRounds(O)];
  const statesWith = (over: Record<number, RoundState>) => rounds.map((_, i) => over[i] ?? idle);

  test("a missed hour inside two-sided rounds fills their hours; the open round does not use it", () => {
    const h = O - DAY + 2n * HOUR; // 14:00 on O's betting day, after 13:00 was recorded
    const r = roundsMissingHour(h, h - HOUR, rounds, statesWith({ 0: live, 1: live, 2: live, 3: live }));
    // O-3d ended at 12:00 and has its closing checkpoint; O has not locked.
    assert.deepEqual(r, { filled: [O - DAY, O - 2n * DAY], closing: [] });
  });

  test("the keeper records no hourly checkpoint for a one-sided round, so a miss inside one is not its fault", () => {
    const h = O - DAY + 2n * HOUR;
    const r = roundsMissingHour(h, h - HOUR, rounds, statesWith({ 1: onlyUp, 2: onlyDown }));
    assert.deepEqual(r, { filled: [], closing: [] });
  });

  test("the lock hour counts (the round's first stretch then starts before it), and so does a round's t + 48h", () => {
    const h = O - DAY; // 12:00 missed, 11:00 the latest
    const r = roundsMissingHour(h, h - HOUR, rounds, statesWith({ 1: live, 2: live, 3: onlyUp }));
    assert.deepEqual(r, { filled: [O - DAY, O - 2n * DAY], closing: [O - 3n * DAY] });
  });

  test("a round waiting for its closing reading is named each missed hour until one is recorded", () => {
    const at = (h: bigint) => roundsMissingHour(h, O - DAY - HOUR, rounds, statesWith({ 3: live, 4: onlyDown }));
    // 12:00 and 13:00 both missed: O-3d still waits. O-4d's closing (12:00 on O - 2d) was recorded before 11:00.
    assert.deepEqual(at(O - DAY + HOUR), { filled: [], closing: [O - 3n * DAY] });
    // If nothing at all was recorded since O - 2d, the older round waits too.
    const r = roundsMissingHour(O - DAY + HOUR, O - 2n * DAY - HOUR, rounds, statesWith({ 3: live, 4: onlyDown }));
    assert.deepEqual(r, { filled: [], closing: [O - 3n * DAY, O - 4n * DAY] });
  });

  test("idle market, or only settled rounds: nothing to report", () => {
    const h = O - DAY + 2n * HOUR;
    assert.deepEqual(roundsMissingHour(h, h - HOUR, rounds, statesWith({})), { filled: [], closing: [] });
    assert.deepEqual(roundsMissingHour(h, h - HOUR, rounds, statesWith({ 1: settledUp, 2: settledUp })), {
      filled: [],
      closing: [],
    });
  });
});

describe("explainOutcome", () => {
  const base: Omit<SettledRound, "outcome"> = {
    curveChanged: false,
    poolUp: 100n,
    poolDown: 100n,
    median1: 40_000_000_000_000_000n, // 4%
    median2: 41_000_000_000_000_000n,
    filled1: 0,
    filled2: 0,
  };

  test("Up and Down, with the number of hours filled from gaps", () => {
    assert.equal(explainOutcome({ ...base, outcome: 1 }), "Up");
    assert.equal(explainOutcome({ ...base, outcome: 2 }), "Down");
    assert.equal(explainOutcome({ ...base, outcome: 1, filled1: 1, filled2: 2 }), "Up (3 hours filled from gaps)");
    assert.equal(explainOutcome({ ...base, outcome: 2, filled2: 1 }), "Down (1 hour filled from gaps)");
  });

  test("Tie: medians within 1bp, or no checkpoint inside the round", () => {
    assert.equal(explainOutcome({ ...base, outcome: 3 }), "Tie: medians within 1bp, everyone refunded");
    // Checkpoints every other hour also fill all 24/24 hours, but the medians are real rates.
    const everyOtherHour = { ...base, outcome: 3, filled1: 24, filled2: 24 };
    assert.equal(isNoReadingTie(everyOtherHour), false);
    assert.equal(explainOutcome(everyOtherHour), "Tie: medians within 1bp, everyone refunded");
    // No checkpoint in [t, t + 48h]: one stretch for all 48 hours, no medians.
    const noReading = { ...base, outcome: 3, median1: 0n, median2: 0n, filled1: 24, filled2: 24 };
    assert.equal(isNoReadingTie(noReading), true);
    assert.equal(
      explainOutcome(noReading),
      "Tie: no checkpoint inside the round (one rate for all 48 hours), everyone refunded",
    );
    assert.equal(isNoReadingTie({ ...noReading, outcome: 4 }), false);
  });

  test("Refund reasons, in the contract's order: curve change, one-sided pool, then the rate source's outage", () => {
    assert.match(explainOutcome({ ...base, outcome: 4, curveChanged: true, poolUp: 0n }), /rate curve changed/);
    assert.match(explainOutcome({ ...base, outcome: 4, poolDown: 0n }), /one side had no stake/);
    const outage = { ...base, outcome: 4, median1: 0n, median2: 0n, filled1: 0, filled2: 3 };
    assert.equal(
      explainOutcome(outage),
      "Refund: no usable reading from the rate source for 5 days after the round ended",
    );
  });
});

describe("RATE_UPDOWN_ABI matches the contract (the /bet page's copy of the Forge artifact)", () => {
  const keeper = new ethers.Interface(RATE_UPDOWN_ABI);
  const contract = new ethers.Interface(RATE_UP_DOWN_ABI as unknown as ethers.InterfaceAbi);

  test("functions: selector, mutability, and output names and types (the keeper reads fields by name)", () => {
    keeper.forEachFunction(f => {
      const c = contract.getFunction(f.selector);
      assert.ok(c, `${f.format()} is not in the contract`);
      assert.equal(f.stateMutability, c.stateMutability, f.name);
      assert.deepEqual(
        f.outputs.map(o => o.format("full")),
        c.outputs.map(o => o.format("full")),
        f.name,
      );
    });
  });

  test("events and errors: the same signature, indexed fields and names", () => {
    keeper.forEachEvent(e => {
      const c = contract.getEvent(e.topicHash);
      assert.ok(c, `${e.format()} is not in the contract`);
      assert.equal(e.format("full"), c.format("full"));
    });
    keeper.forEachError(e => assert.ok(contract.getError(e.selector), `${e.format()} is not in the contract`));
  });
});
