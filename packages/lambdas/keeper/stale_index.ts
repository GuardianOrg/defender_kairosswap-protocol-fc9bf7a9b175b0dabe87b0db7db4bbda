/**
 * Stale Rate Index Checker
 *
 * Uses the Views.viewAllOracleIndexes() contract to efficiently batch-read
 * all unique oracle index lastUpdate timestamps. If any are staler than the
 * configured threshold, calls updateMarketRateIndex on the relevant markets.
 *
 * Whitelist/blacklist filtering is applied to oracle addresses.
 */

import { ethers } from "ethers";
import { NonceManager, sendTransaction, assertViewsBoundToCore } from "../shared";
import { confirmTx } from "./tx_log";
import { KEEPER_CONFIG } from "./config";
import { SWAP_CORE_ABI, VIEWS_ABI, VIEWS_CONTRACTS } from "./constants";

type Logger = (message: any, level?: "info" | "error" | "warn" | "debug" | "success" | "dryrun") => void;

interface OracleIndexInfo {
  oracle: string;
  currentIndex: bigint;
  lastUpdate: bigint;
  convention: number;
  cumulativeRateTime: bigint;
}

interface MarketOracle {
  marketId: string;
  referenceRateOracle: string;
  terminated: boolean;
}

/**
 * Runs the stale index check and updates stale oracles.
 */
export async function runStaleIndexChecker(
  swapCoreContract: ethers.Contract,
  provider: ethers.AbstractProvider,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
): Promise<void> {
  const cfg = KEEPER_CONFIG.staleIndex;

  if (!cfg.enabled) {
    console.log("Stale index check is disabled, skipping");
    return;
  }

  console.log("\n--- Stale Rate Index Checker ---");
  console.log(`Max stale age: ${cfg.maxStaleHours} hours`);
  if (cfg.oracleWhitelist.length > 0) {
    console.log(`Oracle whitelist: ${cfg.oracleWhitelist.join(", ")}`);
  }
  if (cfg.oracleBlacklist.length > 0) {
    console.log(`Oracle blacklist: ${cfg.oracleBlacklist.join(", ")}`);
  }

  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));
  const staleThreshold = BigInt(cfg.maxStaleHours * 3600);

  // Strategy: try Views contract first (batch), fall back to per-market RPC calls
  const viewsAddress = VIEWS_CONTRACTS[network];

  let oracleInfos: OracleIndexInfo[] | null = null;

  if (viewsAddress) {
    const viewsContract = new ethers.Contract(viewsAddress, VIEWS_ABI, provider);

    // Fail loud if this Views is bound to a different SwapCore than the one we send
    // updateMarketRateIndex to. Reading staleness from an orphaned Views (a redeploy
    // that re-pointed SwapCore but not Views) freezes lastUpdate and makes the keeper
    // hammer the index every run. Kept OUTSIDE the try/catch below so a mismatch throws
    // (→ error-level Slack alert in keeper.ts) instead of silently degrading to the
    // per-market fallback, which would mask the misconfiguration.
    const boundCore: string = await viewsContract.core();
    assertViewsBoundToCore(network, swapCoreContract.target as string, boundCore);

    try {
      const [infos] = await viewsContract.viewAllOracleIndexes(0, 200);
      oracleInfos = infos.map((info: any) => ({
        oracle: info.oracle,
        currentIndex: BigInt(info.currentIndex),
        lastUpdate: BigInt(info.lastUpdate),
        convention: Number(info.convention),
        cumulativeRateTime: BigInt(info.cumulativeRateTime),
      }));
      console.log(`Views contract returned ${oracleInfos!.length} unique oracle indexes`);
    } catch (err: any) {
      console.warn(`Views contract call failed, falling back to per-market: ${err.message}`);
    }
  }

  // Regardless of approach, we need the market->oracle mapping for updateMarketRateIndex
  const allMarketIds: string[] = await swapCoreContract.getAllMarketIds();
  const marketOracles: MarketOracle[] = [];

  for (const marketId of allMarketIds) {
    try {
      const market = await swapCoreContract.markets(marketId);
      if (!market.exists || market.terminated) continue;
      marketOracles.push({
        marketId,
        referenceRateOracle: market.referenceRateOracle.toLowerCase(),
        terminated: market.terminated,
      });
    } catch (err: any) {
      console.warn(`Failed to read market ${marketId}: ${err.message}`);
    }
  }

  // Fall back to per-market getOracleIndexData if Views didn't work
  if (!oracleInfos) {
    console.log("Using per-market getOracleIndexData fallback");
    const seen = new Set<string>();
    oracleInfos = [];

    for (const mo of marketOracles) {
      if (seen.has(mo.referenceRateOracle)) continue;
      seen.add(mo.referenceRateOracle);

      try {
        const data = await swapCoreContract.getOracleIndexData(mo.referenceRateOracle);
        oracleInfos.push({
          oracle: mo.referenceRateOracle,
          currentIndex: BigInt(data.currentIndex),
          lastUpdate: BigInt(data.lastUpdate),
          convention: Number(data.convention),
          cumulativeRateTime: BigInt(data.cumulativeRateTime),
        });
      } catch (err: any) {
        console.warn(`Failed to read index data for oracle ${mo.referenceRateOracle}: ${err.message}`);
      }
    }
  }

  // Apply whitelist/blacklist and find stale oracles
  const staleOracles: string[] = [];

  for (const info of oracleInfos) {
    const oracleLower = info.oracle.toLowerCase();

    // Blacklist check
    if (cfg.oracleBlacklist.includes(oracleLower)) {
      console.log(`  Oracle ${oracleLower} is blacklisted, skipping`);
      continue;
    }

    // Whitelist check (if whitelist is set, only check those)
    if (cfg.oracleWhitelist.length > 0 && !cfg.oracleWhitelist.includes(oracleLower)) {
      continue;
    }

    // Not initialized
    if (info.lastUpdate === 0n) {
      console.log(`  Oracle ${oracleLower} has never been updated (lastUpdate=0), skipping`);
      continue;
    }

    const age = nowSeconds - info.lastUpdate;
    const ageHours = Number(age) / 3600;

    if (age > staleThreshold) {
      console.log(`  Oracle ${oracleLower} is STALE: ${ageHours.toFixed(1)}h old (threshold: ${cfg.maxStaleHours}h)`);
      staleOracles.push(oracleLower);
    } else {
      console.log(`  Oracle ${oracleLower}: ${ageHours.toFixed(1)}h old — OK`);
    }
  }

  if (staleOracles.length === 0) {
    console.log("No stale oracles found");
    return;
  }

  console.log(`\nFound ${staleOracles.length} stale oracle(s). Updating rate indexes...`);

  // Find markets that use stale oracles and call updateMarketRateIndex.
  // Deduplicate: once an oracle is updated via one market, skip the rest that share it.
  const updatedOracles = new Set<string>();

  for (const mo of marketOracles) {
    if (!staleOracles.includes(mo.referenceRateOracle)) continue;
    if (updatedOracles.has(mo.referenceRateOracle)) {
      console.log(`  Oracle ${mo.referenceRateOracle} already updated via another market, skipping market ${mo.marketId}`);
      continue;
    }

    try {
      const { tx, skipped } = await sendTransaction(swapCoreContract, "updateMarketRateIndex", [mo.marketId], nonceManager, {
        fallbackGas: 300000n,
      });
      if (skipped) {
        logger(
          `[${network}] WOULD update rate index for market ${mo.marketId} (stale oracle ${mo.referenceRateOracle}) — updateMarketRateIndex skipped (contract writes disabled)`,
          "dryrun",
        );
        updatedOracles.add(mo.referenceRateOracle);
        continue;
      }
      await confirmTx(
        tx,
        network,
        `Updated rate index for market ${mo.marketId} (oracle ${mo.referenceRateOracle})`,
        swapCoreContract,
        logger,
      );
      updatedOracles.add(mo.referenceRateOracle);
    } catch (err: any) {
      logger(
        `[${network}] Failed to update rate index for market ${mo.marketId} ` +
          `(oracle ${mo.referenceRateOracle}): ${err.message}`,
        "error",
      );
    }
  }

  console.log(`\nStale index check complete. Updated ${updatedOracles.size} oracle(s).`);
}
