/**
 * Keeper Lambda — protocol upkeep on a schedule.
 *
 * First, for every chain the RateUpDown upkeep runs on (KEEPER_RATE_UPDOWN_CHAINS, default
 * KEEPER_CHAINS) that has markets:
 *   RateUpDown markets: record the hourly index checkpoint while a round is live or waits for
 *   its closing reading, settle rounds once they are due (poke()), and the hourly checks
 *   (missed hour, curve change) and sweep (rate_updown.ts).
 *   It goes before any SwapCore work so a slow chain or a Lambda timeout cannot starve it:
 *   its checkpoints only land in the first 20 minutes of the hour.
 * Then, per chain in KEEPER_CHAINS, in order:
 * 1. Poke base-rate observation rings as soon as they accept an advance (poke_checker.ts)
 * 2. Settle expired, unsettled swaps based on pool health and age thresholds (settler.ts)
 * 3. Detect and update stale rate indexes as a safety net (stale_index.ts)
 * 4. Alert when a watched pool's LP collateral reaches its alert level (depth_alert.ts)
 * These need the chain's SwapCore.
 * Last, per network with order books listed (KEEPER_ORDERBOOKS): finalize ended series, record band
 * checkpoints and open the next series (orderbook.ts), so it can never delay settlement.
 * Then alert when a wallet another service pays gas from runs low (balance_alert.ts).
 *
 * Signs with an isolated AWS KMS key (separate from the crank_oracles lambda).
 * Scheduled via EventBridge every 15 minutes (prod :00/:15/:30/:45, dev :06/:21/:36/:51).
 * RateUpDown checkpoints must land in the first 20 minutes of each hour, so prod gets
 * two tries per hour (the :00 run waits for the hour's first block) and dev one.
 */

import * as dotenv from "dotenv";
import { ethers } from "ethers";
import {
  createLogger,
  flushSlack,
  NonceManager,
  initializeSecrets,
  NETWORK_CONFIGS,
  pickHealthyRpcUrl,
  resolveWritesEnabled,
  setWritesEnabled,
  writesEnabled,
} from "../shared";
import { KmsSigner } from "./kms_signer";
import { KEEPER_CONFIG } from "./config";
import { SWAP_CORE_ABI, SWAP_CORE_CONTRACTS, VIEWS_CONTRACTS } from "./constants";
import { runSettler } from "./settler";
import { runStaleIndexChecker } from "./stale_index";
import { runPokeChecker } from "./poke_checker";
import { runDepthAlert } from "./depth_alert";
import { balanceAlertNetworks, runBalanceAlert } from "./balance_alert";
import { loadRateUpDownMarkets, runRateUpDownUpkeep } from "./rate_updown";
import { loadOrderBooks, runOrderBookUpkeep } from "./orderbook";

// ethers batches concurrent calls into one JSON-RPC array (default up to 100). QuikNode counts
// every element of a batch against the per-second cap, so a 100-call array is a 100-request burst
// in one instant. 20 keeps a tick's reads spread over a few round-trips instead of one spike
// (2026-09-17 shared-endpoint 429 storm).
const RPC_BATCH_MAX_COUNT = 20;

dotenv.config();

const SECRET_NAME = process.env.SECRET_NAME || "kairos/lambda/keeper/dev";
process.env.SECRET_NAME = SECRET_NAME;
process.env.SERVICE_NAME = "keeper";
// Route keeper errors (and RPC-fallback warnings) to the dedicated keeper channel.
process.env.SLACK_WEBHOOK_KEY = "KEEPER_SLACK_WEBHOOK_URL";
const logger = createLogger("keeper", process.env.ENVIRONMENT || "dev", SECRET_NAME, "KEEPER_SLACK_WEBHOOK_URL");

/** A chain connected for this invocation: shared by the RateUpDown pass and the SwapCore tasks. */
interface ChainContext {
  provider: ethers.JsonRpcProvider;
  signer: ethers.Signer;
  /** One per chain for the whole invocation (one KMS key = the same address on every chain). */
  nonceManager: NonceManager;
}

/**
 * Connect to a chain: pick an RPC, connect the signer, check the wallet balance. Returns null
 * (after logging) when the chain cannot run this invocation.
 */
async function connectChain(network: string, kmsSigner: KmsSigner): Promise<ChainContext | null> {
  console.log(`\n======== Chain: ${network} (connect) ========`);

  const networkConfig = NETWORK_CONFIGS[network];
  if (!networkConfig?.chainId) {
    logger(`[${network}] No NETWORK_CONFIGS entry / chainId — skipping chain`, "error");
    return null;
  }
  console.log(`[${network}] chainId: ${networkConfig.chainId}`);

  const { url: rpcUrl } = await pickHealthyRpcUrl(network);
  const provider = new ethers.JsonRpcProvider(rpcUrl, networkConfig.chainId, { staticNetwork: true, batchMaxCount: RPC_BATCH_MAX_COUNT });

  // One KMS key = same address on every chain, so isolate the nonce per chain.
  const signer = kmsSigner.connect(provider);

  const walletBalance = await provider.getBalance(signer.address);
  console.log(`[${network}] Keeper wallet: ${signer.address}`);
  console.log(`[${network}] Wallet balance: ${ethers.formatEther(walletBalance)} ETH`);

  if (walletBalance === 0n) {
    logger(`[${network}] Keeper wallet ${signer.address} has zero balance — transactions will fail`, "error");
    return null;
  }

  const lowBalanceEth = KEEPER_CONFIG.lowBalanceThresholdEthFor(network);
  // toFixed: String() would give "1e-7" for tiny values, which parseEther rejects.
  const lowBalanceWei = ethers.parseEther(lowBalanceEth.toFixed(18));
  if (walletBalance < lowBalanceWei) {
    // Alert on-call, but keep running — a low balance can still fund txs.
    logger(
      `[${network}] Keeper wallet ${signer.address} balance ${ethers.formatEther(walletBalance)} ETH ` +
        `is below the ${lowBalanceEth} ETH alert threshold — please refill`,
      "error",
    );
  }

  return { provider, signer, nonceManager: new NonceManager() };
}

/**
 * Run the SwapCore tasks against a single chain. Errors are contained per task.
 */
async function runSwapCoreTasks(network: string, swapCoreAddress: string, chain: ChainContext): Promise<void> {
  console.log(`\n======== Chain: ${network} (SwapCore tasks) ========`);
  const { provider, signer, nonceManager } = chain;

  if (!VIEWS_CONTRACTS[network]) {
    console.warn(`[${network}] No Views address configured — stale-index check will use per-market fallback`);
  }

  const swapCoreContract = new ethers.Contract(swapCoreAddress, SWAP_CORE_ABI, signer);

  // Run the tasks sequentially (they share this chain's nonce manager).
  // Ring pokes go FIRST: base-rate liveness must not lose a race against a
  // long settlement run (or a Lambda timeout mid-settlement), and the poke
  // check is by far the cheapest of the SwapCore tasks.
  try {
    await runPokeChecker(swapCoreContract, provider, nonceManager, logger, network);
  } catch (err: any) {
    logger(`[${network}] Poke checker failed: ${err.message}\n${err.stack}`, "error");
  }

  try {
    await runSettler(swapCoreContract, nonceManager, logger, network);
  } catch (err: any) {
    logger(`[${network}] Settler failed: ${err.message}\n${err.stack}`, "error");
  }

  try {
    await runStaleIndexChecker(swapCoreContract, provider, nonceManager, logger, network);
  } catch (err: any) {
    logger(`[${network}] Stale index checker failed: ${err.message}\n${err.stack}`, "error");
  }

  try {
    await runDepthAlert(swapCoreContract, logger, network);
  } catch (err: any) {
    logger(`[${network}] Pool depth alert failed: ${err.message}\n${err.stack}`, "error");
  }
}

async function handlerInner(event: any, context: any): Promise<void> {
  await initializeSecrets(SECRET_NAME);

  // Set unconditionally every invocation — warm containers reuse module state.
  setWritesEnabled(resolveWritesEnabled(event));

  const startTime = new Date();

  const instanceId = process.env.AWS_LAMBDA_LOG_STREAM_NAME || process.env.HOSTNAME || "local";
  console.log(`\n========================================`);
  console.log(`Starting keeper`);
  console.log(`Instance: ${instanceId}`);
  console.log(`Time: ${startTime.toISOString()}`);
  console.log(`Contract writes: ${writesEnabled() ? "ENABLED" : "DISABLED (no-op mode)"}`);
  const rateUpDownChains = KEEPER_CONFIG.rateUpDown.chains;
  console.log(`Chains: ${KEEPER_CONFIG.chains.join(", ")}`);
  console.log(`RateUpDown chains: ${rateUpDownChains.join(", ")}`);
  console.log(`Remaining Lambda time: ${context?.getRemainingTimeInMillis?.() || "N/A"}ms`);
  console.log(`========================================\n`);

  // Resolved once per invocation, like the RateUpDown markets. The upkeep runs on each network with a book listed.
  const orderBooks = loadOrderBooks(logger);
  const orderBookWork = Object.keys(orderBooks).filter(network => orderBooks[network].length > 0);
  console.log(
    `Order books: ${
      KEEPER_CONFIG.orderBooks.enabled
        ? orderBookWork.map(network => `${network}: ${orderBooks[network].length}`).join(", ") || "none listed"
        : "upkeep disabled"
    }`,
  );

  if (KEEPER_CONFIG.chains.length === 0 && rateUpDownChains.length === 0 && orderBookWork.length === 0) {
    logger("No chains configured (KEEPER_CHAINS is empty) — nothing to do", "error");
    return;
  }

  // Resolved once per invocation, so a bad KEEPER_RATE_UPDOWN_MARKETS entry alerts once, not once per chain.
  const rateUpDownMarkets = loadRateUpDownMarkets(logger, rateUpDownChains);
  // The chains the RateUpDown pass covers: those it runs on that have markets.
  const rateUpDownWork = rateUpDownChains.filter(network => (rateUpDownMarkets[network] ?? []).length > 0);
  console.log(
    `RateUpDown markets: ${
      KEEPER_CONFIG.rateUpDown.enabled
        ? rateUpDownWork.map(network => `${network}: ${rateUpDownMarkets[network].length}`).join(", ") ||
          `none on ${rateUpDownChains.join(",") || "no chains"}`
        : "upkeep disabled"
    }`,
  );

  // Derive the KMS-backed address once, before the chain loop.
  const keyId = process.env.KMS_KEEPER_SIGNER_KEY_ID;
  if (!keyId) {
    logger("KMS_KEEPER_SIGNER_KEY_ID not set; cannot create keeper signer", "error");
    return;
  }

  const kmsSigner = new KmsSigner(keyId);
  try {
    await kmsSigner.init();
  } catch (err: any) {
    logger(`Failed to initialize KMS signer: ${err.message}\n${err.stack}`, "error");
    return;
  }

  // Each chain is connected once (RPC pick, balance check, nonce manager) and shared by both passes.
  const chains = new Map<string, Promise<ChainContext | null>>();
  const chain = (network: string): Promise<ChainContext | null> => {
    let pending = chains.get(network);
    if (!pending) {
      pending = connectChain(network, kmsSigner).catch((err: any) => {
        logger(`[${network}] chain setup failed: ${err.message}\n${err.stack}`, "error");
        return null;
      });
      chains.set(network, pending);
    }
    return pending;
  };

  // Pass 1: RateUpDown on every chain first (time-critical, a few reads per market).
  for (const network of rateUpDownWork) {
    const ctx = await chain(network);
    if (!ctx) continue;
    try {
      await runRateUpDownUpkeep(rateUpDownMarkets[network], ctx.signer, ctx.nonceManager, logger, network);
    } catch (err: any) {
      logger(`[${network}] RateUpDown upkeep failed: ${err.message}\n${err.stack}`, "error");
    }
  }

  // Pass 2: SwapCore tasks, each chain independently — one chain's failure never blocks the others.
  for (const network of KEEPER_CONFIG.chains) {
    try {
      const swapCoreAddress = SWAP_CORE_CONTRACTS[network];
      if (!swapCoreAddress) {
        if (rateUpDownWork.includes(network)) {
          // A chain listed only for its RateUpDown markets: the SwapCore tasks have nothing to act on.
          console.log(`[${network}] No SwapCore address configured — RateUpDown upkeep only (done above)`);
        } else {
          logger(`[${network}] No SwapCore address and no RateUpDown markets configured — skipping chain`, "error");
        }
        continue;
      }
      const ctx = await chain(network);
      if (!ctx) continue;
      await runSwapCoreTasks(network, swapCoreAddress, ctx);
    } catch (err: any) {
      logger(`[${network}] chain run failed: ${err.message}\n${err.stack}`, "error");
    }
  }

  // Pass 3: rate order books, after the SwapCore tasks so they can never delay settlement.
  for (const network of orderBookWork) {
    const ctx = await chain(network);
    if (!ctx) continue;
    try {
      await runOrderBookUpkeep(orderBooks[network], ctx.signer, ctx.nonceManager, logger, network);
    } catch (err: any) {
      logger(`[${network}] Order book upkeep failed: ${err.message}\n${err.stack}`, "error");
    }
  }

  // Pass 4: other services' gas wallets, read-only, so last, and with no signer: an empty keeper wallet can't silence it.
  for (const network of balanceAlertNetworks()) {
    try {
      const { url } = await pickHealthyRpcUrl(network);
      await runBalanceAlert(
        new ethers.JsonRpcProvider(url, NETWORK_CONFIGS[network].chainId, { staticNetwork: true }),
        watch => createLogger("keeper", process.env.ENVIRONMENT || "dev", SECRET_NAME, watch.webhookKey),
        network,
      );
    } catch (err: any) {
      logger(`[${network}] Wallet balance alert failed: ${err.message}\n${err.stack}`, "error");
    }
  }

  const elapsed = Date.now() - startTime.getTime();
  console.log(`\n========================================`);
  console.log(`Keeper complete in ${elapsed}ms`);
  console.log(`========================================\n`);
}

export const lambdaHandler = async (event: any, context: any) => {
  try {
    await handlerInner(event, context);
  } catch (err: any) {
    logger(`Unhandled error in keeper handler: ${err.message}\n${err.stack}`, "error");
    throw err;
  } finally {
    // The sandbox freezes as soon as the handler returns — without this,
    // in-flight Slack posts (incl. the error above) are silently dropped.
    // Bounded by an internal timeout, so a hung Slack can't stall the keeper.
    await flushSlack();
  }
};
