/**
 * Wallet balance alert: the alert decision and message (balance_alert.ts) and the WALLET_BALANCE_ALERTS table.
 * Offline (no RPC, no AWS). Run from this package: `npm test`.
 */

import { afterEach, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import type { LogLevel } from "../shared";

import { balanceAlertMessage, balanceAlertNetworks, isBalanceAlertRun, runBalanceAlert } from "./balance_alert";
import { WALLET_BALANCE_ALERTS, type WalletBalanceAlert } from "./constants";

const watch: WalletBalanceAlert = {
  address: "0x792487c2960cCF2841597F91eb87fc3A6268fa11",
  label: "Order book maker",
  alertBelow: ethers.parseEther("0.02"),
  action: "Send it Base ETH.",
  webhookKey: "TEST_WEBHOOK_URL",
};

describe("balanceAlertMessage", () => {
  test("stays quiet at and above the alert level", () => {
    assert.equal(balanceAlertMessage("base", watch, ethers.parseEther("0.02")), null);
    assert.equal(balanceAlertMessage("base", watch, ethers.parseEther("1")), null);
  });

  test("alerts below the alert level, naming the wallet, the amounts and the action", () => {
    for (const balance of [0n, ethers.parseEther("0.02") - 1n]) {
      const message = balanceAlertMessage("base", watch, balance);
      assert.ok(message);
      assert.match(message, /^\[base\] Order book maker/);
      assert.ok(message.includes(watch.address));
      assert.ok(message.includes(`${ethers.formatEther(balance)} ETH`));
      assert.match(message, /0\.02 ETH alert level/);
      assert.match(message, /Send it Base ETH\.$/);
    }
  });
});

describe("isBalanceAlertRun", () => {
  const hour = 1_800_000_000n - (1_800_000_000n % 3600n);

  test("is the hour's first scheduled run only", () => {
    assert.equal(isBalanceAlertRun(hour + 5n), true);
    assert.equal(isBalanceAlertRun(hour + 900n), true);
    assert.equal(isBalanceAlertRun(hour + 905n), false);
    assert.equal(isBalanceAlertRun(hour + 2705n), false);
    assert.equal(isBalanceAlertRun(hour + 3605n), true);
  });
});

describe("runBalanceAlert", () => {
  const hour = 1_800_000_000 - (1_800_000_000 % 3600);
  const wallet = (balance: bigint) => ({ getBalance: async () => balance }) as unknown as ethers.Provider;
  const entry = WALLET_BALANCE_ALERTS.base[0];

  /** Runs the alert at `nowSec`, returning what each channel's logger was given. */
  const run = async (t: TestContext, provider: ethers.Provider, nowSec: number) => {
    t.mock.timers.enable({ apis: ["Date"], now: nowSec * 1000 });
    const logged: { key: string; message: any; level?: LogLevel }[] = [];
    await runBalanceAlert(provider, w => (message, level) => logged.push({ key: w.webhookKey, message, level }), "base");
    return logged;
  };

  test("posts a low wallet to its own channel on the hour's first run", async t => {
    const logged = await run(t, wallet(0n), hour + 5);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].key, entry.webhookKey);
    assert.equal(logged[0].level, "alert");
  });

  test("keeps later runs that hour out of Slack", async t => {
    const logged = await run(t, wallet(0n), hour + 905);
    assert.equal(logged[0].level, "warn");
  });

  test("sends a failed balance read to the wallet's channel too", async t => {
    const failing = {
      getBalance: async () => {
        throw new Error("rpc down");
      },
    } as unknown as ethers.Provider;
    const logged = await run(t, failing, hour + 5);
    assert.equal(logged[0].key, entry.webhookKey);
    assert.equal(logged[0].level, "error");
  });

  test("says nothing to any channel while the wallet is funded", async t => {
    assert.deepEqual(await run(t, wallet(entry.alertBelow), hour + 5), []);
  });
});

describe("balanceAlertNetworks", () => {
  const environment = process.env.ENVIRONMENT;
  afterEach(() => {
    if (environment === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = environment;
  });

  test("watches on prod only", () => {
    process.env.ENVIRONMENT = "prod";
    assert.deepEqual(balanceAlertNetworks(), Object.keys(WALLET_BALANCE_ALERTS));
    process.env.ENVIRONMENT = "dev";
    assert.deepEqual(balanceAlertNetworks(), []);
    delete process.env.ENVIRONMENT;
    assert.deepEqual(balanceAlertNetworks(), []);
  });
});

describe("WALLET_BALANCE_ALERTS", () => {
  test("every entry is a checksummed address, listed once per network, with a positive level", () => {
    for (const [network, watches] of Object.entries(WALLET_BALANCE_ALERTS)) {
      const addresses = watches.map(w => w.address);
      assert.equal(new Set(addresses).size, addresses.length, `${network}: duplicate wallet`);
      for (const w of watches) {
        assert.equal(ethers.getAddress(w.address), w.address, `${network}: ${w.label}`);
        assert.ok(w.alertBelow > 0n, `${network}: ${w.label}`);
      }
    }
  });

  test("the order book maker alerts below 0.02 ETH on Base, in its own channel", () => {
    const maker = WALLET_BALANCE_ALERTS.base.find(w => w.label === "Order book maker");
    assert.equal(maker?.alertBelow, ethers.parseEther("0.02"));
    assert.equal(maker?.webhookKey, "ORDERBOOK_MAKER_SLACK_WEBHOOK_URL");
  });
});
