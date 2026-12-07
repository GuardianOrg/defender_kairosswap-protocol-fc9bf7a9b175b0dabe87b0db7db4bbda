/**
 * Pool depth alert: the alert decision and message (depth_alert.ts) and the POOL_DEPTH_ALERTS table. Offline (no RPC,
 * no AWS). Run from this package: `npm test`.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { depthAlertMessage } from "./depth_alert";
import { MORPHO_BUY_FIXED_ALERT_AT, POOL_DEPTH_ALERTS, morphoBuyFixedAlert } from "./constants";

const ID = "0x" + "ab".repeat(32);
const USDC = 10n ** 6n;

describe("depthAlertMessage", () => {
  const watch = morphoBuyFixedAlert(ID, 30);

  test("stays quiet below the alert level", () => {
    assert.equal(depthAlertMessage("mainnet", watch, 0n), null);
    assert.equal(depthAlertMessage("mainnet", watch, 6_000n * USDC - 1n), null);
  });

  test("alerts at and above the alert level, naming the pool, the amounts and the action", () => {
    for (const collateral of [6_000n * USDC, 25_000n * USDC]) {
      const message = depthAlertMessage("mainnet", watch, collateral);
      assert.ok(message);
      assert.match(message, /USDC-MORPHO-CBBTC-30D BUY_FIXED/);
      assert.ok(message.includes(ID));
      assert.match(message, /6000\.0 alert level/);
      assert.match(message, /no settlementGate yet: wire it on 30\/60\/90d in `enforce`/);
    }
  });
});

describe("Morpho BUY_FIXED alert levels", () => {
  test("match morpho_borrow_launch_markets.md §4.3: $6k / $7k / $10k at 30d / 60d / 90d", () => {
    assert.deepEqual(MORPHO_BUY_FIXED_ALERT_AT, { 30: 6_000n * USDC, 60: 7_000n * USDC, 90: 10_000n * USDC });
  });
});

describe("POOL_DEPTH_ALERTS", () => {
  test("every entry is a bytes32 market id, listed once per network, with a positive level", () => {
    for (const [network, watches] of Object.entries(POOL_DEPTH_ALERTS)) {
      const ids = watches.map(w => w.marketId.toLowerCase());
      assert.equal(new Set(ids).size, ids.length, `${network}: duplicate market id`);
      for (const w of watches) {
        assert.match(w.marketId, /^0x[0-9a-fA-F]{64}$/, `${network}: ${w.label}`);
        assert.ok(w.alertAt > 0n, `${network}: ${w.label}`);
      }
    }
  });
});
