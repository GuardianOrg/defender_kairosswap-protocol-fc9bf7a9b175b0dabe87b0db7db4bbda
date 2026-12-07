/**
 * Wallet Balance Alert — warns when a wallet another service pays gas from is running low.
 *
 * It runs here, not in that service, so it still fires when the service has crashed or is out of gas. Read-only;
 * the watched wallets are WALLET_BALANCE_ALERTS. Prod only, so the dev keeper does not repeat it, and on the first
 * run of each hour while the wallet stays low, so it does not post every 15 minutes until someone refills.
 */

import { ethers } from "ethers";
import type { LogLevel } from "../shared";
import { WALLET_BALANCE_ALERTS, type WalletBalanceAlert } from "./constants";
import { isFirstRunAfter } from "./rate_updown_plan";

type Logger = (message: any, level?: LogLevel) => void;

const HOUR = 3600n;

/** The networks with wallets to watch on this keeper. */
export function balanceAlertNetworks(): string[] {
  return (process.env.ENVIRONMENT || "dev") === "prod" ? Object.keys(WALLET_BALANCE_ALERTS) : [];
}

/** The alert text when `balance` is below the wallet's alert level, else null. */
export function balanceAlertMessage(network: string, watch: WalletBalanceAlert, balance: bigint): string | null {
  if (balance >= watch.alertBelow) return null;
  return (
    `[${network}] ${watch.label} wallet ${watch.address} holds ${ethers.formatEther(balance)} ETH, below its ` +
    `${ethers.formatEther(watch.alertBelow)} ETH alert level. ${watch.action}`
  );
}

/** Whether the run at `nowSec` is the hour's first. */
export const isBalanceAlertRun = (nowSec: bigint): boolean => isFirstRunAfter(nowSec - (nowSec % HOUR), nowSec);

/** `loggerFor` gives the logger that posts to a wallet's channel (its webhookKey). */
export async function runBalanceAlert(
  provider: ethers.Provider,
  loggerFor: (watch: WalletBalanceAlert) => Logger,
  network: string,
): Promise<void> {
  console.log("\n--- Wallet Balance Alert ---");
  const post = isBalanceAlertRun(BigInt(Math.floor(Date.now() / 1000)));
  for (const watch of WALLET_BALANCE_ALERTS[network] ?? []) {
    const logger = loggerFor(watch);
    try {
      const balance = await provider.getBalance(watch.address);
      const message = balanceAlertMessage(network, watch, balance);
      if (message) logger(message, post ? "alert" : "warn");
      else console.log(`  ${watch.label}: ${ethers.formatEther(balance)} ETH — OK`);
    } catch (err: any) {
      logger(`[${network}] Failed to read the balance of ${watch.label} (${watch.address}): ${err.message}`, "error");
    }
  }
}
