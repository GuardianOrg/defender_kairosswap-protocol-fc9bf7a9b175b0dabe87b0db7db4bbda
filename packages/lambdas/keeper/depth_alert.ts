/**
 * Pool Depth Alert — warns when a watched pool's LP collateral reaches its alert level.
 *
 * Some pools become profitable to manipulate once they hold enough LP collateral: the Morpho cbBTC/USDC
 * BUY_FIXED pools at about $6k / $7k / $10k (30d / 60d / 90d), because ~$2M of borrow ratchets the
 * AdaptiveCurve anchor for the rest of the term. Deposits stay open, so this alert is the control:
 * on it, switch the market's Victory settlementGate to `enforce` (marketCreationRiskParams/
 * morpho_borrow_launch_markets.md §4.3). Read-only; the watched pools are POOL_DEPTH_ALERTS.
 */

import { ethers } from "ethers";
import { KEEPER_CONFIG } from "./config";
import { POOL_DEPTH_ALERTS, type PoolDepthAlert } from "./constants";

type Logger = (message: any, level?: "info" | "error" | "warn" | "alert" | "debug" | "success" | "dryrun") => void;

/** The alert text when `totalCollateral` has reached the pool's alert level, else null. */
export function depthAlertMessage(network: string, watch: PoolDepthAlert, totalCollateral: bigint): string | null {
  if (totalCollateral < watch.alertAt) return null;
  const fmt = (v: bigint) => ethers.formatUnits(v, watch.decimals);
  return (
    `[${network}] ${watch.label} (${watch.marketId}) holds ${fmt(totalCollateral)} of LP collateral, at or above ` +
    `its ${fmt(watch.alertAt)} alert level. ${watch.action}`
  );
}

export async function runDepthAlert(swapCoreContract: ethers.Contract, logger: Logger, network: string): Promise<void> {
  if (!KEEPER_CONFIG.depthAlert.enabled) {
    console.log("Pool depth alert is disabled, skipping");
    return;
  }
  const watched = POOL_DEPTH_ALERTS[network] ?? [];
  if (watched.length === 0) return;

  console.log("\n--- Pool Depth Alert ---");
  for (const watch of watched) {
    try {
      const [, totalCollateral] = (await swapCoreContract.getPoolMetrics(watch.marketId)) as [bigint, bigint, bigint];
      const message = depthAlertMessage(network, watch, totalCollateral);
      if (message) logger(message, "alert");
      else
        console.log(
          `  ${watch.label}: ${ethers.formatUnits(totalCollateral, watch.decimals)} / ` +
            `${ethers.formatUnits(watch.alertAt, watch.decimals)} — OK`,
        );
    } catch (err: any) {
      logger(`[${network}] Failed to read pool depth for ${watch.label} (${watch.marketId}): ${err.message}`, "error");
    }
  }
}
