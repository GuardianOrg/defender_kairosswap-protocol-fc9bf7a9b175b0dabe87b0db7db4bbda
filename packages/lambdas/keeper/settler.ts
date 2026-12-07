/**
 * Swap Settler — settles expired, unsettled swaps based on two triggers:
 *
 * 1. Pool health: if unsettled notional in a market exceeds X% of pool totalCollateral
 * 2. Age: if any individual swap has been expired for longer than Y hours
 */

import { ethers } from "ethers";
import { NonceManager, sendTransaction } from "../shared";
import { confirmTx } from "./tx_log";
import { KEEPER_CONFIG } from "./config";
import { SWAP_CORE_ABI } from "./constants";
import {
  fetchOpenSwaps,
  filterExpiredSwaps,
  groupByMarket,
  type IndexerSwap,
} from "./indexer_client";

type Logger = (message: any, level?: "info" | "error" | "warn" | "debug" | "success" | "dryrun") => void;

interface SettlementPlan {
  marketId: string;
  swapIds: string[];
  reason: string;
}

/**
 * Runs the swap settlement check and executes settlements as needed.
 */
export async function runSettler(
  swapCoreContract: ethers.Contract,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
): Promise<void> {
  const cfg = KEEPER_CONFIG.settlement;

  if (!cfg.enabled) {
    console.log("Swap settlement is disabled, skipping");
    return;
  }

  console.log("\n--- Swap Settler ---");
  console.log(`Pool health threshold: ${cfg.poolHealthThresholdPct}%`);
  console.log(`Max unsettled age: ${cfg.maxUnsettledAgeHours} hours`);

  // 1. Fetch open swaps from indexer
  let openSwaps: IndexerSwap[];
  try {
    openSwaps = await fetchOpenSwaps(cfg.indexerUrl, network);
  } catch (err: any) {
    logger(`[${network}] Failed to fetch open swaps from indexer: ${err.message}`, "error");
    return;
  }

  if (openSwaps.length === 0) {
    console.log("No open swaps found, nothing to settle");
    return;
  }

  // 2. Filter to expired swaps only
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiredSwaps = filterExpiredSwaps(openSwaps, nowSeconds);

  if (expiredSwaps.length === 0) {
    console.log(`All ${openSwaps.length} open swaps are still active (not expired)`);
    return;
  }

  console.log(`Found ${expiredSwaps.length} expired unsettled swaps out of ${openSwaps.length} open`);

  // 3. Group by market
  const byMarket = groupByMarket(expiredSwaps);

  // 4. For each market, decide which swaps to settle
  const plans: SettlementPlan[] = [];

  for (const [marketId, swaps] of byMarket) {
    const swapIds: Set<string> = new Set();
    const reasons: string[] = [];

    // Check age trigger: any swap expired > maxUnsettledAgeHours
    const ageThresholdSec = cfg.maxUnsettledAgeHours * 3600;
    for (const swap of swaps) {
      const expiryTime = swap.entryTimestamp + swap.swapTerm;
      const unsettledDuration = nowSeconds - expiryTime;
      if (unsettledDuration > ageThresholdSec) {
        swapIds.add(swap.swapId);
        const ageHours = Math.round(unsettledDuration / 3600);
        reasons.push(`swap ${swap.swapId.slice(0, 10)}... expired ${ageHours}h ago`);
      }
    }

    // Check pool health trigger: total unsettled notional vs pool collateral
    try {
      const metrics = await swapCoreContract.getPoolMetrics(marketId);
      const totalCollateral = BigInt(metrics.totalCollateral);

      if (totalCollateral > 0n) {
        let unsettledNotional = 0n;
        for (const swap of swaps) {
          unsettledNotional += BigInt(swap.notionalAmount);
        }

        const thresholdBps = BigInt(cfg.poolHealthThresholdPct * 100); // pct -> bps
        const breachAmount = (totalCollateral * thresholdBps) / 10000n;

        if (unsettledNotional >= breachAmount) {
          // Pool health breach — settle ALL expired swaps in this market
          for (const swap of swaps) {
            swapIds.add(swap.swapId);
          }
          const pct = Number((unsettledNotional * 10000n) / totalCollateral) / 100;
          reasons.push(`pool health: unsettled notional is ${pct.toFixed(1)}% of pool (threshold: ${cfg.poolHealthThresholdPct}%)`);
        }
      }
    } catch (err: any) {
      logger(`[${network}] Failed to read pool metrics for market ${marketId}: ${err.message}`, "error");
      // Fall through — age-based swaps still get settled
    }

    if (swapIds.size > 0) {
      plans.push({
        marketId,
        swapIds: Array.from(swapIds),
        reason: reasons.join("; "),
      });
    }
  }

  if (plans.length === 0) {
    console.log("No swaps meet settlement criteria");
    return;
  }

  // 5. Execute settlements
  for (const plan of plans) {
    console.log(`\nSettling ${plan.swapIds.length} swaps in market ${plan.marketId}`);
    console.log(`  Reason: ${plan.reason}`);

    // Batch into chunks of maxBatchSize
    for (let i = 0; i < plan.swapIds.length; i += cfg.maxBatchSize) {
      const batch = plan.swapIds.slice(i, i + cfg.maxBatchSize);
      console.log(`  Batch ${Math.floor(i / cfg.maxBatchSize) + 1}: ${batch.length} swaps`);

      try {
        const { tx, skipped } = await sendTransaction(swapCoreContract, "makePayment", [batch], nonceManager, {
          fallbackGas: 500000n + BigInt(batch.length) * 200000n, // scale gas with batch size
        });
        if (skipped) {
          logger(
            `[${network}] WOULD settle ${batch.length} swap(s) in market ${plan.marketId} — makePayment skipped (contract writes disabled)\nReason: ${plan.reason}`,
            "dryrun",
          );
          continue;
        }
        await confirmTx(tx, network, `Settled ${batch.length} swap(s) in market ${plan.marketId}`, swapCoreContract, logger);
      } catch (err: any) {
        logger(
          `[${network}] Failed to settle batch in market ${plan.marketId} ` +
            `(${batch.length} swaps: ${batch.join(", ")}): ${err.message}`,
          "error",
        );
      }
    }
  }

  console.log(`\nSettler complete. Processed ${plans.length} markets.`);
}
