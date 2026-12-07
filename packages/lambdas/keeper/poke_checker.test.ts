/**
 * Base-rate ring freshness (poke_checker.ts ringHealth): which age is a routine wait, a missed poke or an invalid ring,
 * for both ring shapes in prod. Offline (no RPC, no AWS). Run from this package: `npm test`.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { ringHealth } from "./poke_checker";

const H = 3600n;

describe("ringHealth", () => {
  test("12h window, 12h spacing (IndexBaseRateV1): a routine poke wait is degraded, never an alert", () => {
    const [spacing, window, gap] = [12n * H, 12n * H, 12n * H];
    assert.equal(ringHealth(11n * H, spacing, window, gap), "ok");
    // Pokeable at spacing + buffer, plus up to a 15-minute run interval: past the window by design.
    assert.equal(ringHealth(12n * H + 60n + 900n, spacing, window, gap), "degraded");
    assert.equal(ringHealth(24n * H, spacing, window, gap), "degraded");
    assert.equal(ringHealth(24n * H + 1n, spacing, window, gap), "invalid");
  });

  test("24h window, 4h spacing (MorphoBaseRateV1): a missed poke alerts long before the ring goes invalid", () => {
    const [spacing, window, gap] = [4n * H, 24n * H, 24n * H];
    assert.equal(ringHealth(4n * H + 960n, spacing, window, gap), "ok");
    assert.equal(ringHealth(8n * H + 1n, spacing, window, gap), "missed");
    assert.equal(ringHealth(30n * H, spacing, window, gap), "missed");
    assert.equal(ringHealth(48n * H + 1n, spacing, window, gap), "invalid");
  });
});
