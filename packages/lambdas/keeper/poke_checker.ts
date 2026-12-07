/**
 * Base-Rate Ring Poke Checker
 *
 * The base-rate oracles (IndexBaseRateV1 family) build their TWAR from an
 * on-chain observation ring that only advances when someone calls poke().
 * The only protocol path that pokes is SwapCore.updateMarketRateIndex — and
 * the stale-index checker only calls that when the REFERENCE index is stale,
 * a signal that every non-poking entry point (buySwap, supplyCollateral,
 * withdrawCollateral, liquidateSwap, early exit) refreshes. Organic activity
 * therefore starves the ring of pokes exactly when the protocol is busiest.
 *
 * This checker watches the ring itself instead of the reference-index proxy:
 * for every active market it resolves the base oracle's shared ring
 * (ISharedRingBaseRate.baseRateRing() — the fixed wrapper and its raw twin
 * both resolve to the same IndexBaseRateV1), dedupes, and pokes each ring
 * directly as soon as the ring accepts an advancing poke
 * (block.timestamp ≥ lastAdvanceTimestamp + minSpacingSec, see
 * IndexBaseRateV1.poke). Poking the ring directly — not through
 * updateMarketRateIndex — sidesteps the staleness proxy, the
 * Admin.pokeMinSpacingSec dedup, and the wrappers (a raw twin's wrapper
 * reverts DownstreamNotPokeable).
 *
 * Non-ring base oracles (mocks, legacy TWAP oracles, Chainlink-fed) expose no
 * baseRateRing() and are skipped.
 */

import { ethers } from "ethers";
import { NonceManager, sendTransaction } from "../shared";
import { confirmTx } from "./tx_log";
import { KEEPER_CONFIG } from "./config";

type Logger = (message: any, level?: "info" | "error" | "warn" | "alert" | "debug" | "success" | "dryrun") => void;

/**
 * Freshness of a ring last advanced `age` seconds ago:
 * - "invalid": reads go isValid=false once the left anchor sits more than maxLiveGapSec past the TWAR boundary,
 *   i.e. no advance for more than twarWindowSec + maxLiveGapSec.
 * - "missed": two spacings without an advance, so a poke that was due went missing. Rings with spacing == window
 *   are always just past the window when they become pokeable, so the window alone can't mean a miss.
 * - "degraded": older than the TWAR window, accuracy degrading.
 */
export function ringHealth(
  age: bigint,
  minSpacing: bigint,
  twarWindow: bigint,
  maxLiveGap: bigint,
): "ok" | "degraded" | "missed" | "invalid" {
  if (age > twarWindow + maxLiveGap) return "invalid";
  if (age > 2n * minSpacing) return "missed";
  if (age > twarWindow) return "degraded";
  return "ok";
}

const RING_RESOLVER_ABI = ["function baseRateRing() view returns (address)"];

const RING_ABI = [
  "function poke()",
  "function lastAdvanceTimestamp() view returns (uint64)",
  "function minSpacingSec() view returns (uint256)",
  "function twarWindowSec() view returns (uint256)",
  "function maxLiveGapSec() view returns (uint256)",
];

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Resolves the shared base-rate ring behind a market's base oracle, or null
 * when the oracle advertises none (non-ring oracle families).
 */
async function resolveRing(provider: ethers.AbstractProvider, baseOracle: string): Promise<string | null> {
  try {
    const resolver = new ethers.Contract(baseOracle, RING_RESOLVER_ABI, provider);
    const ring: string = await resolver.baseRateRing();
    if (!ring || ring.toLowerCase() === ZERO_ADDRESS) return null;
    return ring.toLowerCase();
  } catch {
    return null; // no baseRateRing() — nothing to poke
  }
}

/**
 * Runs the base-rate ring poke check: resolves every active market's ring and
 * pokes each ring whose advance window has opened.
 */
export async function runPokeChecker(
  swapCoreContract: ethers.Contract,
  provider: ethers.AbstractProvider,
  nonceManager: NonceManager,
  logger: Logger,
  network: string,
): Promise<void> {
  const cfg = KEEPER_CONFIG.poke;

  if (!cfg.enabled) {
    console.log("Base-rate ring poke check is disabled, skipping");
    return;
  }

  console.log("\n--- Base-Rate Ring Poke Checker ---");

  const allMarketIds: string[] = await swapCoreContract.getAllMarketIds();

  // base oracle (lowercased) → one marketId using it, for log context.
  const baseOracles = new Map<string, string>();
  for (const marketId of allMarketIds) {
    try {
      const market = await swapCoreContract.markets(marketId);
      if (!market.exists || market.terminated) continue;
      const base = (market.baseSwapRateOracle as string).toLowerCase();
      if (base !== ZERO_ADDRESS && !baseOracles.has(base)) baseOracles.set(base, marketId);
    } catch (err: any) {
      console.warn(`Failed to read market ${marketId}: ${err.message}`);
    }
  }

  if (baseOracles.size === 0) {
    console.log("No active markets with base oracles found");
    return;
  }

  // ring (lowercased) → the base oracles that resolve to it. The fixed wrapper
  // and its raw twin share one ring, so this dedup halves the work per stack.
  const rings = new Map<string, string[]>();
  for (const [base] of baseOracles) {
    const ring = await resolveRing(provider, base);
    if (!ring) {
      console.log(`  Base oracle ${base} advertises no ring — skipping`);
      continue;
    }
    const existing = rings.get(ring) ?? [];
    existing.push(base);
    rings.set(ring, existing);
  }

  if (rings.size === 0) {
    console.log("No ring-based base oracles found");
    return;
  }
  console.log(`Found ${rings.size} unique base-rate ring(s) across ${baseOracles.size} base oracle(s)`);

  const runner = swapCoreContract.runner;
  const nowSeconds = BigInt(Math.floor(Date.now() / 1000));

  for (const [ring, bases] of rings) {
    try {
      const ringContract = new ethers.Contract(ring, RING_ABI, runner);
      const [lastAdvance, minSpacing, twarWindow, maxLiveGap] = await Promise.all([
        ringContract.lastAdvanceTimestamp() as Promise<bigint>,
        ringContract.minSpacingSec() as Promise<bigint>,
        ringContract.twarWindowSec() as Promise<bigint>,
        ringContract.maxLiveGapSec() as Promise<bigint>,
      ]);

      const age = nowSeconds - lastAdvance;
      const ageHours = Number(age) / 3600;

      const health = ringHealth(age, minSpacing, twarWindow, maxLiveGap);
      if (health === "invalid") {
        logger(
          `[${network}] Base-rate ring ${ring} last advanced ${ageHours.toFixed(1)}h ago — reads are likely ` +
            `INVALID (limit ${(Number(twarWindow + maxLiveGap) / 3600).toFixed(1)}h); recovery takes up to ` +
            `${(Number(twarWindow) / 3600).toFixed(1)}h of resumed pokes`,
          "error",
        );
      } else if (health === "missed") {
        logger(
          `[${network}] Base-rate ring ${ring} last advanced ${ageHours.toFixed(1)}h ago — at least one poke ` +
            `missed (spacing ${(Number(minSpacing) / 3600).toFixed(1)}h); reads go INVALID at ` +
            `${(Number(twarWindow + maxLiveGap) / 3600).toFixed(1)}h`,
          "alert",
        );
      } else if (health === "degraded") {
        logger(
          `[${network}] Base-rate ring ${ring} last advanced ${ageHours.toFixed(1)}h ago — older than the ` +
            `TWAR window (${(Number(twarWindow) / 3600).toFixed(1)}h), accuracy degrading`,
          "warn",
        );
      }

      // Poke as soon as the ring accepts an advancing poke, with a buffer so the
      // mined block.timestamp is safely past the threshold (otherwise TooEarly).
      const buffer = BigInt(cfg.advanceBufferSec);
      const nextAdvance = lastAdvance + minSpacing;
      if (nowSeconds < nextAdvance + buffer) {
        console.log(
          `  Ring ${ring}: last advance ${ageHours.toFixed(1)}h ago, next poke in ` +
            `${Number(nextAdvance + buffer - nowSeconds)}s — OK`,
        );
        continue;
      }

      // Preflight so a race (another poker landed first, or the source reads
      // invalid) is skipped instead of submitted as a guaranteed revert —
      // sendTransaction falls back to a fixed gas limit when estimation fails,
      // which would burn gas on a TooEarly/SourceInvalid revert.
      try {
        await ringContract.poke.staticCall();
      } catch (err: any) {
        logger(
          `[${network}] Ring ${ring} poke preflight reverted (${err.reason || err.message}) — skipping this run`,
          "warn",
        );
        continue;
      }

      const { tx, skipped } = await sendTransaction(ringContract, "poke", [], nonceManager, {
        fallbackGas: 300000n,
      });
      if (skipped) {
        logger(
          `[${network}] WOULD poke base-rate ring ${ring} (last advance ${ageHours.toFixed(1)}h ago, ` +
            `bases: ${bases.join(", ")}) — poke skipped (contract writes disabled)`,
          "dryrun",
        );
        continue;
      }
      await confirmTx(
        tx,
        network,
        `Poked base-rate ring ${ring} (last advance ${ageHours.toFixed(1)}h ago)`,
        swapCoreContract,
        logger,
      );
    } catch (err: any) {
      logger(`[${network}] Failed to check/poke base-rate ring ${ring}: ${err.message}`, "error");
    }
  }

  console.log("Base-rate ring poke check complete.");
}
