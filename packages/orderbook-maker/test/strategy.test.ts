import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_STRATEGY,
  PAY_FIXED,
  RECEIVE_FIXED,
  type SizedLevel,
  expectedSettlement,
  fitToRoom,
  planLadder,
} from "../src/strategy";

const BP = 1e-4;
const range = { min: 0.0572, max: 0.0872 };
const sigma = 78.2 * BP;
const near = (actual: number, expected: number, tolerance: number) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

describe("expectedSettlement", () => {
  it("is the forecast mid-band, where the band barely binds", () => {
    near(expectedSettlement(0.0722, sigma, range), 0.0722, 1e-9);
    near(expectedSettlement(0.073, 10 * BP, range), 0.073, 1e-9);
  });

  it("sits about 0.4σ inside an end the forecast is on", () => {
    // E[min(X, max)] for X ~ N(max, σ) is max − σ/√(2π); the far end is 3.8σ off and barely counts.
    near(expectedSettlement(range.max, sigma, range), range.max - sigma / Math.sqrt(2 * Math.PI), 0.1 * BP);
    near(expectedSettlement(range.min, sigma, range), range.min + sigma / Math.sqrt(2 * Math.PI), 0.1 * BP);
  });

  it("prices a forecast past the band inside it, not at it", () => {
    // 2026-10-29's Compound open: forecast 8.86% against an 8.72% cap.
    const fair = expectedSettlement(0.0886, sigma, range);
    assert.ok(fair < 0.0855 && fair > 0.084, `${fair}`);
  });

  it("rises with the forecast and stays inside the band", () => {
    let last = -Infinity;
    for (let f = 0.03; f <= 0.12; f += 5 * BP) {
      const fair = expectedSettlement(f, sigma, range);
      assert.ok(fair > last && fair >= range.min && fair <= range.max, `${f}: ${fair}`);
      last = fair;
    }
    near(expectedSettlement(0.5, sigma, range), range.max, 1e-9);
  });

  it("clamps with no spread or no band left", () => {
    assert.equal(expectedSettlement(0.0886, 0, range), range.max);
    assert.equal(expectedSettlement(0.05, 0.01, { min: 0.06, max: 0.06 }), 0.06);
  });
});

describe("planLadder at the band's top", () => {
  it("bids at or under the expected settlement, well inside the cap, when the forecast is past it", () => {
    const tickSize = 1 * BP;
    const minRate = -0.1;
    const fair = expectedSettlement(0.0886, sigma, range);
    const plan = planLadder({
      strategy: DEFAULT_STRATEGY,
      forecast: fair,
      sigma,
      position: 0,
      dailyPnl: 0,
      tickSize,
      minRate,
      maxTick: 10_000,
      range,
    });
    const topBid = Math.max(...plan.levels.filter(l => l.side === PAY_FIXED).map(l => l.tick)) * tickSize + minRate;
    // A clamped forecast bid a tick under the cap; σ/4 leaves room for the tick rounding.
    assert.ok(topBid <= fair + 1e-12, `top bid ${topBid} is above the expected settlement ${fair}`);
    assert.ok(range.max - topBid >= sigma / 4, `top bid ${topBid} is within σ/4 of the ${range.max} cap`);
  });
});

describe("fitToRoom", () => {
  const usd = (n: number) => BigInt(n) * 10n ** 6n;
  const UNBOUNDED = 2n ** 128n - 1n; // sizeLevels' size for a level that cannot lose
  const MIN = usd(10_000);
  const SERIES_CAP = usd(100_000_000);
  const level = (side: SizedLevel["side"], tick: number, notional: bigint): SizedLevel => ({
    side,
    tick,
    weight: 1,
    collateral: 0n,
    notional,
  });
  const bids = (out: SizedLevel[]) => out.filter(l => l.side === PAY_FIXED);
  const room = (bid: bigint, ask = usd(1_000_000)) => ({ [PAY_FIXED]: bid, [RECEIVE_FIXED]: ask });

  it("keeps a level that can lose beside levels that cannot", () => {
    // 2026-11-09's Compound series: a bid above the band's floor, four below it.
    const levels = [
      level(PAY_FIXED, 862, usd(1_008_516)),
      ...[835, 800, 754, 701].map(tick => level(PAY_FIXED, tick, UNBOUNDED)),
    ];
    const out = bids(fitToRoom(levels, room(usd(743_804)), MIN, SERIES_CAP));
    assert.deepEqual(
      out.map(l => l.tick),
      [862, 835, 800, 754, 701],
    );
    for (const l of out) assert.ok(l.notional / 10n ** 6n === 148_760n, `${l.tick}: ${l.notional}`);
  });

  it("sizes levels that cannot lose to the largest level beside them, on their own side only", () => {
    const out = fitToRoom(
      [
        level(PAY_FIXED, 500, usd(20_000)),
        level(PAY_FIXED, 490, usd(50_000)),
        level(PAY_FIXED, 480, UNBOUNDED),
        level(RECEIVE_FIXED, 520, usd(900_000)),
      ],
      room(usd(1_000_000)),
      MIN,
      SERIES_CAP,
    );
    assert.deepEqual(
      out.map(l => l.notional),
      [usd(20_000), usd(50_000), usd(50_000), usd(900_000)],
    );
  });

  it("shares the room equally when no level on the side can lose", () => {
    const levels = [level(PAY_FIXED, 500, UNBOUNDED), level(PAY_FIXED, 490, UNBOUNDED)];
    const out = fitToRoom(levels, room(usd(300_000)), MIN, SERIES_CAP);
    assert.deepEqual(
      out.map(l => l.notional),
      [usd(150_000), usd(150_000)],
    );
  });

  it("leaves a ladder that can lose throughout as it was", () => {
    const levels = [level(PAY_FIXED, 500, usd(100_000)), level(PAY_FIXED, 490, usd(300_000))];
    const out = fitToRoom(levels, room(usd(200_000)), MIN, SERIES_CAP);
    assert.deepEqual(
      out.map(l => l.notional),
      [usd(50_000), usd(150_000)],
    );
  });
});
