/**
 * Order book upkeep: the series it finalizes and opens, the checkpoint backstop and the alerts (orderbook_plan.ts),
 * plus the config getters they read. Offline (no RPC, no AWS). Run from this package: `npm test`.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { KEEPER_CONFIG } from "./config";
import {
  FINALIZE_ALERT_SEC,
  FINALIZE_LOOKBACK,
  OPEN_ALERT_SEC,
  endedExpiries,
  firstExpiryAfter,
  openableExpiries,
  planBook,
  type BookState,
  type SeriesState,
  type SeriesTiming,
} from "./orderbook_plan";

const HOUR = 3_600n;
const DAY = 24n * HOUR;
const MIDNIGHT = 1_792_368_000n; // 2026-10-19 00:00:00 UTC
/** The deployed books' schedule: a daily series at 00:00 UTC, opening 24h ahead, trading until 15 min before. */
const DAILY: SeriesTiming = { spacing: DAY, offset: 0n, length: DAY, cutoff: 15n * 60n };

/** RateOrderBookCore._openSeries's conditions for `expiry` at block time `now` (series not yet open). */
function contractMayOpen(expiry: bigint, now: bigint, t: SeriesTiming): boolean {
  if (expiry < t.offset || (expiry - t.offset) % t.spacing !== 0n) return false; // MisalignedExpiry
  if (now + t.length < expiry) return false; // SeriesNotOpenYet
  if (now + t.cutoff >= expiry) return false; // TradingClosed
  return true;
}

const series = (expiry: bigint, openedAt = 0n, finalized = false): SeriesState => ({ expiry, openedAt, finalized });

function state(overrides: Partial<BookState>): BookState {
  return {
    now: MIDNIGHT + 6n * 60n,
    timing: DAILY,
    ended: [],
    openable: [],
    paused: false,
    cumulative: true,
    lastCheckpoint: MIDNIGHT,
    checkpointEverySec: 6n * HOUR,
    ...overrides,
  };
}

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

describe("series schedule", () => {
  test("firstExpiryAfter is strictly after, on the grid", () => {
    assert.equal(firstExpiryAfter(MIDNIGHT - 1n, DAILY), MIDNIGHT);
    assert.equal(firstExpiryAfter(MIDNIGHT, DAILY), MIDNIGHT + DAY);
    const offset: SeriesTiming = { ...DAILY, offset: HOUR };
    assert.equal(firstExpiryAfter(MIDNIGHT, offset), MIDNIGHT + HOUR);
    assert.equal(firstExpiryAfter(MIDNIGHT + HOUR, offset), MIDNIGHT + DAY + HOUR);
  });

  test("endedExpiries: the latest FINALIZE_LOOKBACK at or before now, newest first", () => {
    const ended = endedExpiries(MIDNIGHT, DAILY);
    assert.equal(ended.length, FINALIZE_LOOKBACK);
    assert.equal(ended[0], MIDNIGHT, "an expiry at exactly now has ended (finalize needs now >= expiry)");
    assert.equal(ended[1], MIDNIGHT - DAY);
    assert.equal(endedExpiries(MIDNIGHT + 6n * 60n, DAILY)[0], MIDNIGHT);
    assert.ok(FINALIZE_LOOKBACK * Number(DAY) > 7 * 86_400, "outlasts the 7-day ORACLE_FAILURE_GRACE");
  });

  test("endedExpiries stops at the first expiry", () => {
    assert.deepEqual(endedExpiries(DAY + 5n, DAILY), [DAY, 0n]);
  });

  for (const [name, timing] of [
    ["24h series (the deployed books)", DAILY],
    ["25h series (overlapping)", { ...DAILY, length: 25n * HOUR }],
    ["hour-offset expiries", { ...DAILY, offset: HOUR }],
  ] as const) {
    test(`openableExpiries matches the contract's openSeries rules: ${name}`, () => {
      for (let now = MIDNIGHT - 2n * DAY; now <= MIDNIGHT + 2n * DAY; now += 5n * 60n) {
        const expected: bigint[] = [];
        for (let e = timing.offset; e <= now + 3n * DAY; e += timing.spacing) {
          if (contractMayOpen(e, now, timing)) expected.push(e);
        }
        assert.deepEqual(openableExpiries(now, timing), expected, `at ${now}`);
      }
    });
  }

  test("a 24h book has nothing openable inside the cutoff, and the next series at its expiry", () => {
    assert.deepEqual(openableExpiries(MIDNIGHT - 10n * 60n, DAILY), []);
    assert.deepEqual(openableExpiries(MIDNIGHT, DAILY), [MIDNIGHT + DAY]);
  });

  test("a 25h book can open tomorrow's series an hour before today's closes", () => {
    const overlap = { ...DAILY, length: 25n * HOUR };
    assert.deepEqual(openableExpiries(MIDNIGHT - 30n * 60n, overlap), [MIDNIGHT, MIDNIGHT + DAY]);
  });
});

describe("planBook", () => {
  test("finalizes opened, unfinalized ended series only", () => {
    const plan = planBook(
      state({
        ended: [series(MIDNIGHT, 1n), series(MIDNIGHT - DAY, 1n, true), series(MIDNIGHT - 2n * DAY)],
      }),
    );
    assert.deepEqual(plan.finalize, [MIDNIGHT]);
  });

  test("opens unopened openable series, unless paused", () => {
    const openable = [series(MIDNIGHT + DAY), series(MIDNIGHT + 2n * DAY, 5n)];
    assert.deepEqual(planBook(state({ openable })).open, [MIDNIGHT + DAY]);
    assert.deepEqual(planBook(state({ openable, paused: true })).open, []);
  });

  test("a paused book still finalizes", () => {
    assert.deepEqual(planBook(state({ paused: true, ended: [series(MIDNIGHT, 1n)] })).finalize, [MIDNIGHT]);
  });

  test("checkpoint: due after the interval, on cumulative books, beside an open too", () => {
    const now = MIDNIGHT + 6n * 60n;
    assert.equal(planBook(state({ now, lastCheckpoint: now - 6n * HOUR })).checkpoint, true);
    assert.equal(planBook(state({ now, lastCheckpoint: now - 6n * HOUR + 1n })).checkpoint, false);
    assert.equal(planBook(state({ now, lastCheckpoint: 0n })).checkpoint, true, "none recorded yet");
    assert.equal(planBook(state({ now, lastCheckpoint: 0n, cumulative: false })).checkpoint, false, "funding book");
    // A fresh book's open reverts NoBandCheckpoint until it has one 12–48h old, so the checkpoint can't wait on it.
    assert.equal(
      planBook(state({ now, lastCheckpoint: 0n, openable: [series(MIDNIGHT + DAY)] })).checkpoint,
      true,
      "planned beside an open",
    );
  });

  test("open alert: once, on the first run after 30 min unopened", () => {
    const openable = [series(MIDNIGHT + DAY)];
    const at = (now: bigint) => planBook(state({ now, openable })).alerts;
    const due = MIDNIGHT + OPEN_ALERT_SEC;
    assert.deepEqual(at(due), [], "not at the threshold itself");
    assert.equal(at(due + 1n).length, 1);
    assert.equal(at(due + 15n * 60n).length, 1);
    assert.deepEqual(at(due + 15n * 60n + 1n), [], "not again on the next run");
    assert.deepEqual(planBook(state({ now: due + 60n, openable: [series(MIDNIGHT + DAY, 1n)] })).alerts, [], "opened");
    assert.deepEqual(planBook(state({ now: due + 60n, openable, paused: true })).alerts, [], "paused");
  });

  test("finalize alert: once, on the first run after 2h unfinalized", () => {
    const due = MIDNIGHT + FINALIZE_ALERT_SEC;
    const at = (now: bigint, s: SeriesState) => planBook(state({ now, ended: [s] })).alerts;
    assert.equal(at(due + 60n, series(MIDNIGHT, 1n)).length, 1);
    assert.deepEqual(at(due + 16n * 60n, series(MIDNIGHT, 1n)), []);
    assert.deepEqual(at(due + 60n, series(MIDNIGHT, 1n, true)), [], "finalized");
    assert.deepEqual(at(due + 60n, series(MIDNIGHT)), [], "never opened, nothing to finalize");
  });
});

describe("KEEPER_CONFIG.orderBooks (lazy env getters)", () => {
  test("the kill switch is on by default and fails closed on a typo", () => {
    withEnv({ KEEPER_ORDERBOOK_ENABLED: undefined }, () => assert.equal(KEEPER_CONFIG.orderBooks.enabled, true));
    withEnv({ KEEPER_ORDERBOOK_ENABLED: "false" }, () => assert.equal(KEEPER_CONFIG.orderBooks.enabled, false));
    withEnv({ KEEPER_ORDERBOOK_ENABLED: "flase" }, () => {
      assert.equal(KEEPER_CONFIG.orderBooks.enabled, false);
      assert.equal(KEEPER_CONFIG.orderBooks.enabledInvalidValue, "flase");
    });
  });

  test("checkpoint hours: 6 by default, at least 1, and a bad value falls back", () => {
    for (const [raw, hours] of [
      [undefined, 6],
      ["12", 12],
      ["1", 1],
      ["0.5", 6],
      ["nope", 6],
    ] as const) {
      withEnv({ KEEPER_ORDERBOOK_CHECKPOINT_HOURS: raw }, () =>
        assert.equal(KEEPER_CONFIG.orderBooks.checkpointEveryHours, hours, String(raw)),
      );
    }
  });

  test("the book list override is read as given", () => {
    withEnv({ KEEPER_ORDERBOOKS: "base:0xabc" }, () =>
      assert.equal(KEEPER_CONFIG.orderBooks.booksOverride, "base:0xabc"),
    );
  });
});
