import { task, types } from "hardhat/config";
import { Contract, JsonRpcProvider } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import * as readline from "readline/promises";
import * as chains from "wagmi/chains";
import { AaveV3Base, AaveV3Ethereum } from "@bgd-labs/aave-address-book";
import {
  CometContract,
  MorphoBlueContract,
  MorphoMainnetMarketIds,
  MorphoBaseMarketIds,
} from "../deploy/dev/04_deploy_pool_rate_oracles";
import generateTsAbis from "../scripts/generateTsAbis";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
const TWELVE_HOURS = 12 * 60 * 60;
const ONE_DAY = 24 * 60 * 60;

/// Freshness gate written to every IndexBaseRateV1 this task deploys, unless the
/// stack overrides it. Every stack that takes this default is 12h window / 12h spacing,
/// where the constructor's initial `maxLiveGapSec = twarWindowSec` is exactly
/// `minSpacingSec` — and `poke()` refuses to advance a new ring slot before
/// `minSpacingSec` has elapsed, so the left anchor necessarily ages a full spacing period
/// between advances. The gate then expires at the very moment the next poke becomes legal:
/// any keeper lag at all (block time, a gas spike, a retry) leaves reads `isValid=false`
/// until the poke lands, which shows up as gaps in the rate. 24h gives those stacks a full
/// spacing period of headroom instead of zero. The 24h rings space below their window and
/// set their own gate (`2 × ONE_DAY`), so they never reach this default.
const DEFAULT_MAX_LIVE_GAP_SEC = ONE_DAY;

/// Ring-buffer slot count — mirrors `IndexBaseRateV1.N` (fixed at 8 in the
/// contract). Used to enforce the same ring-retention invariant the constructor
/// checks (audit L-18), so a misconfigured stack fails before the seed read.
const RING_BUFFER_SLOTS = 8;

/// Default tenor stored on the per-stack `UpgradableTenorRateOracle` wrapper.
/// SwapCore always reads via `getRateByTenor(market.swapTerm)`, so this default
/// only affects callers that hit the plain `getRate()` view (indexers, scripts).
const WRAPPER_DEFAULT_TENOR_SEC = ONE_DAY;

/// Types.RateConvention.Cumulative — the numeric-domain profile of every wrapper this
/// task deploys (audit L-08).
const RATE_CONVENTION_CUMULATIVE = 0;

/// Safety buffer subtracted from the target seed timestamp so the seed lands
/// solidly older than `block.timestamp − twarWindowSec` at deploy time. The
/// IndexBaseRateV1 constructor enforces `seedTimestamp ≤ block.timestamp − W`;
/// without slack, any clock skew between the archive RPC (where we fetched the
/// seed) and the hardhat RPC (where the deploy tx mines) can flip the
/// comparison and revert. 5 minutes covers RPC sync lag, gas-estimation
/// timing, and modest delays between fetch and tx inclusion.
const SEED_SAFETY_MARGIN_SEC = 5 * 60;

// ─── Config ────────────────────────────────────────────────────────────────
// Each entry in STACKS[chainId] describes one oracle stack to deploy on that chain.
// Use `--id <id>` to deploy a single stack; omit to deploy all configured stacks.

type CommonStack = {
  /** Stable label. Used for the --id filter and as the suffix on every artifact name. */
  id: string;
  twarWindowSec: number;
  minSpacingSec: number;
  /**
   * Left-anchor freshness gate, written post-deploy via `setMaxLiveGapSec`.
   * Defaults to `DEFAULT_MAX_LIVE_GAP_SEC` (24h). Must sit in
   * `[minSpacingSec, 2 × twarWindowSec]` — below the spacing it invalidates reads on a
   * recurring schedule no keeper can cure; above the cap the setter reverts.
   */
  maxLiveGapSec?: number;
  /**
   * Reuse another stack's source adapter and minimum (by that stack's `id`) instead of deploying
   * new ones. For a second ring over the SAME reserve (e.g. a 24h window next to the 12h one) the
   * adapters are stateless and already serve as the markets' referenceRateOracle, so the new ring
   * should read the very accumulator settlement reads. Both artifacts must exist on the network.
   */
  adaptersFrom?: string;
  /** On-chain description for the cumulativeIndex/* adapter. */
  cumulativeIndexDescription: string;
  /** On-chain description for the IndexBaseRateV1 oracle. */
  description: string;
};

type AaveBorrowStack = CommonStack & {
  family: "aave-borrow";
  pool: string;
  asset: string;
  /** Aave ProtocolDataProvider — used to deploy `AaveBaseBorrowRateMinimum`. */
  dataProvider: string;
  /** Wire an AaveBaseBorrowRateMinimum into the oracle. Set false to skip. */
  withMinimum: boolean;
};

type AaveSupplyStack = CommonStack & {
  family: "aave-supply";
  pool: string;
  asset: string;
};

type CompoundBorrowStack = CommonStack & {
  family: "compound-borrow";
  comet: string;
};

type CompoundSupplyStack = CommonStack & {
  family: "compound-supply";
  comet: string;
};

type MorphoBorrowStack = CommonStack & {
  family: "morpho-borrow";
  morpho: string;
  /**
   * Morpho Blue marketId (bytes32 hex). Skeleton entries use ZERO_BYTES32;
   * the task refuses to deploy those until a real id is set.
   */
  marketId: string;
  /**
   * L-10 exposure floors: raw side totals below which the adapter reports isValid=false
   * (share ratio is virtual-offset/dust-dominated, not an accumulator). Size to the
   * smallest economically meaningful side: minAssets ≈ one whole loan-token unit,
   * minShares = minAssets × 1e6 (Morpho's VIRTUAL_SHARES).
   */
  minAssets: bigint;
  minShares: bigint;
};

type MorphoSupplyStack = CommonStack & {
  family: "morpho-supply";
  morpho: string;
  marketId: string;
  /** L-10 exposure floors — see MorphoBorrowStack. */
  minAssets: bigint;
  minShares: bigint;
};

type OracleStackConfig =
  | AaveBorrowStack
  | AaveSupplyStack
  | CompoundBorrowStack
  | CompoundSupplyStack
  | MorphoBorrowStack
  | MorphoSupplyStack;

// Aave V3 USDC borrow + supply on Mainnet
const MAINNET_AAVE_BORROW: AaveBorrowStack = {
  id: "aave_v3_usdc_borrow",
  family: "aave-borrow",
  pool: AaveV3Ethereum.POOL,
  asset: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
  dataProvider: AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
  withMinimum: true,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Aave V3 Ethereum USDC variable borrow index",
  description: "Aave V3 Ethereum USDC index-TWAR base rate (12h, ring buffer)",
};

const MAINNET_AAVE_SUPPLY: AaveSupplyStack = {
  id: "aave_v3_usdc_supply",
  family: "aave-supply",
  pool: AaveV3Ethereum.POOL,
  asset: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Aave V3 Ethereum USDC liquidity (supply) index",
  description: "Aave V3 Ethereum USDC index-TWAR supply rate (12h, ring buffer)",
};

// Aave V3 USDT borrow on Mainnet. Same pool and data provider as the USDC stack — only the
// reserve differs — so the family, window and spacing are identical. Priced by the Victory
// `aaveUsdtBorrow` model (its own calibrated table, #1240); the reserve's live IRM differs
// from USDC's (kink 0.94 / slope1 0.044), which is why it gets its own premium table and
// its own `acknowledgedIrm` in the Victory schedules.
const MAINNET_AAVE_USDT_BORROW: AaveBorrowStack = {
  id: "aave_v3_usdt_borrow",
  family: "aave-borrow",
  pool: AaveV3Ethereum.POOL,
  asset: AaveV3Ethereum.ASSETS.USDT.UNDERLYING,
  dataProvider: AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
  withMinimum: true,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Aave V3 Ethereum USDT variable borrow index",
  description: "Aave V3 Ethereum USDT index-TWAR base rate (12h, ring buffer)",
};

/// 24h-window rings over the same mainnet reserves, deployed as complete stacks (own wrappers) so
/// new markets can be created against a 24h TWAR. Spacing is HALF the window, not equal to it:
/// with spacing == window the freshness gate (`maxLiveGapSec`, ≥ spacing) expires at the very
/// moment the next poke becomes legal, so any keeper lag reads `isValid=false` until the poke
/// lands. At 12h spacing the keeper (15-min cadence, +60s buffer) lays an anchor every ~12h01m,
/// the ring holds 7 × 12h = 84h ≥ 24h of history (L-18), and the 48h gate (the 2×window cap)
/// tolerates three missed pokes. Adapters come from the 12h stacks — same reserve, same
/// referenceRateOracle the markets settle on.
const MAINNET_AAVE_BORROW_24H: AaveBorrowStack = {
  ...MAINNET_AAVE_BORROW,
  id: "aave_v3_usdc_borrow_24h",
  adaptersFrom: MAINNET_AAVE_BORROW.id,
  twarWindowSec: ONE_DAY,
  minSpacingSec: TWELVE_HOURS,
  maxLiveGapSec: 2 * ONE_DAY,
  description: "Aave V3 Ethereum USDC index-TWAR base rate (24h, 12h spacing, ring buffer)",
};

const MAINNET_AAVE_USDT_BORROW_24H: AaveBorrowStack = {
  ...MAINNET_AAVE_USDT_BORROW,
  id: "aave_v3_usdt_borrow_24h",
  adaptersFrom: MAINNET_AAVE_USDT_BORROW.id,
  twarWindowSec: ONE_DAY,
  minSpacingSec: TWELVE_HOURS,
  maxLiveGapSec: 2 * ONE_DAY,
  description: "Aave V3 Ethereum USDT index-TWAR base rate (24h, 12h spacing, ring buffer)",
};

const BASE_AAVE_BORROW: AaveBorrowStack = {
  id: "aave_v3_usdc_borrow",
  family: "aave-borrow",
  pool: AaveV3Base.POOL,
  asset: AaveV3Base.ASSETS.USDC.UNDERLYING,
  dataProvider: AaveV3Base.AAVE_PROTOCOL_DATA_PROVIDER,
  withMinimum: true,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Aave V3 Base USDC variable borrow index",
  description: "Aave V3 Base USDC index-TWAR base rate (12h, ring buffer)",
};

const BASE_AAVE_SUPPLY: AaveSupplyStack = {
  id: "aave_v3_usdc_supply",
  family: "aave-supply",
  pool: AaveV3Base.POOL,
  asset: AaveV3Base.ASSETS.USDC.UNDERLYING,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Aave V3 Base USDC liquidity (supply) index",
  description: "Aave V3 Base USDC index-TWAR supply rate (12h, ring buffer)",
};

const MAINNET_COMPOUND_BORROW: CompoundBorrowStack = {
  id: "compound_v3_usdc_borrow",
  family: "compound-borrow",
  comet: CometContract[chains.mainnet.id],
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Compound V3 Ethereum USDC borrow index",
  description: "Compound V3 Ethereum USDC index-TWAR borrow rate (12h, ring buffer)",
};

const MAINNET_COMPOUND_SUPPLY: CompoundSupplyStack = {
  id: "compound_v3_usdc_supply",
  family: "compound-supply",
  comet: CometContract[chains.mainnet.id],
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Compound V3 Ethereum USDC supply index",
  description: "Compound V3 Ethereum USDC index-TWAR supply rate (12h, ring buffer)",
};

const BASE_COMPOUND_BORROW: CompoundBorrowStack = {
  id: "compound_v3_usdc_borrow",
  family: "compound-borrow",
  comet: CometContract[chains.base.id],
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Compound V3 Base USDC borrow index",
  description: "Compound V3 Base USDC index-TWAR borrow rate (12h, ring buffer)",
};

const BASE_COMPOUND_SUPPLY: CompoundSupplyStack = {
  id: "compound_v3_usdc_supply",
  family: "compound-supply",
  comet: CometContract[chains.base.id],
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Compound V3 Base USDC supply index",
  description: "Compound V3 Base USDC index-TWAR supply rate (12h, ring buffer)",
};

// Morpho Blue: USDC/CBBTC markets on both chains.
// Market IDs come from `deploy/dev/04_deploy_pool_rate_oracles.ts` so they stay in sync
// with the rest of the codebase. To launch additional Morpho markets (ETH, WBTC, etc.),
// add more entries here keyed by collateral suffix in the `id`.
// L-10 exposure floors for the USDC-loan-token markets: 1 whole USDC (6 decimals) of
// assets and the matching share amount (× 1e6 Morpho VIRTUAL_SHARES).
const MORPHO_USDC_MIN_ASSETS = 10n ** 6n;
const MORPHO_USDC_MIN_SHARES = 10n ** 12n;

const MAINNET_MORPHO_CBBTC_BORROW: MorphoBorrowStack = {
  id: "morpho_blue_usdc_cbbtc_borrow",
  family: "morpho-borrow",
  morpho: MorphoBlueContract[chains.mainnet.id],
  marketId: MorphoMainnetMarketIds.CBBTC,
  minAssets: MORPHO_USDC_MIN_ASSETS,
  minShares: MORPHO_USDC_MIN_SHARES,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Morpho Blue Ethereum USDC/cbBTC borrow index",
  description: "Morpho Blue Ethereum USDC/cbBTC index-TWAR borrow rate (12h, ring buffer)",
};

const BASE_MORPHO_CBBTC_BORROW: MorphoBorrowStack = {
  id: "morpho_blue_usdc_cbbtc_borrow",
  family: "morpho-borrow",
  morpho: MorphoBlueContract[chains.base.id],
  marketId: MorphoBaseMarketIds.CBBTC,
  minAssets: MORPHO_USDC_MIN_ASSETS,
  minShares: MORPHO_USDC_MIN_SHARES,
  twarWindowSec: TWELVE_HOURS,
  minSpacingSec: TWELVE_HOURS,
  cumulativeIndexDescription: "Morpho Blue Base USDC/cbBTC borrow index",
  description: "Morpho Blue Base USDC/cbBTC index-TWAR borrow rate (12h, ring buffer)",
};

const STACKS: Record<number, OracleStackConfig[]> = {
  [chains.mainnet.id]: [
    MAINNET_AAVE_BORROW,
    MAINNET_AAVE_SUPPLY,
    MAINNET_AAVE_USDT_BORROW,
    MAINNET_AAVE_BORROW_24H,
    MAINNET_AAVE_USDT_BORROW_24H,
    MAINNET_COMPOUND_BORROW,
    MAINNET_COMPOUND_SUPPLY,
    MAINNET_MORPHO_CBBTC_BORROW,
  ],
  [chains.base.id]: [
    BASE_AAVE_BORROW,
    BASE_AAVE_SUPPLY,
    BASE_COMPOUND_BORROW,
    BASE_COMPOUND_SUPPLY,
    BASE_MORPHO_CBBTC_BORROW,
  ],
};

// ─── Helpers ───────────────────────────────────────────────────────────────

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);
const isBytes32 = (s: string): boolean => /^0x[a-fA-F0-9]{64}$/.test(s);

function requireAddress(value: string, label: string): string {
  if (!isAddress(value)) throw new Error(`${label} is not a valid 0x-address: "${value}"`);
  return value;
}

function requireBytes32(value: string, label: string): string {
  if (!isBytes32(value)) throw new Error(`${label} is not a valid bytes32 hex: "${value}"`);
  return value;
}

function requirePositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer (got ${value})`);
  }
  return value;
}

async function getDeploymentIfExists(hre: HardhatRuntimeEnvironment, name: string) {
  try {
    return await hre.deployments.get(name);
  } catch {
    return null;
  }
}

/** Per-chain env var name for the archive RPC URL used to seed historical reads. */
function archiveEnvVar(chainId: number): string {
  switch (chainId) {
    case 1:
      return "ETH_NODE_URL_MAINNET";
    case 8453:
      return "ETH_NODE_URL_BASE";
    default:
      return `ETH_NODE_URL_${chainId}`;
  }
}

/** Alchemy archive-capable RPC URL for a chain, built from `ALCHEMY_API_KEY`. */
function alchemyArchiveUrl(chainId: number, apiKey: string): string | null {
  switch (chainId) {
    case 1:
      return `https://eth-mainnet.g.alchemy.com/v2/${apiKey}`;
    case 8453:
      return `https://base-mainnet.g.alchemy.com/v2/${apiKey}`;
    default:
      return null;
  }
}

/**
 * Resolve an archive-capable RPC URL for `chainId`. Precedence:
 *   1. Dedicated env var (e.g. `ETH_NODE_URL_BASE`) — typically a QuickNode endpoint.
 *      Used by the lambdas; if you've set this in your environment it wins.
 *   2. `ALCHEMY_API_KEY` — Alchemy's hosted nodes support archive reads. The hardhat
 *      config already consumes this var to build provider URLs, so it's the natural
 *      fallback for local deploys.
 * Throws with a clear message if neither is available.
 */
function resolveArchiveUrl(chainId: number): { url: string; source: string } {
  const envName = archiveEnvVar(chainId);
  const explicit = process.env[envName];
  if (explicit) return { url: explicit, source: envName };

  const alchemyKey = process.env.ALCHEMY_API_KEY;
  if (alchemyKey) {
    const url = alchemyArchiveUrl(chainId, alchemyKey);
    if (url) return { url, source: `ALCHEMY_API_KEY (Alchemy archive RPC for chainId ${chainId})` };
  }

  throw new Error(
    `No archive RPC URL available for chainId ${chainId}. Either:\n` +
      `  • set ${envName} to a QuickNode/Alchemy/other archive-capable endpoint, or\n` +
      `  • set ALCHEMY_API_KEY (Alchemy serves archive reads on its hosted nodes for chainId 1 and 8453).\n` +
      `Required for the constructor seed read.`,
  );
}

/** Binary-search for the highest block whose timestamp is ≤ targetTimestamp. */
async function findBlockAtOrBefore(
  provider: JsonRpcProvider,
  targetTimestamp: number,
): Promise<{ number: number; timestamp: number }> {
  const latest = await provider.getBlock("latest");
  if (!latest) throw new Error("archive RPC: could not fetch latest block");
  if (latest.timestamp <= targetTimestamp) {
    throw new Error(`archive RPC: latest block ts ${latest.timestamp} is already ≤ target ${targetTimestamp}`);
  }

  let lo = 1;
  let hi = latest.number;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    const block = await provider.getBlock(mid);
    if (!block) throw new Error(`archive RPC: getBlock(${mid}) returned null`);
    if (block.timestamp <= targetTimestamp) lo = mid;
    else hi = mid - 1;
  }
  const seedBlock = await provider.getBlock(lo);
  if (!seedBlock) throw new Error(`archive RPC: getBlock(${lo}) returned null on confirm`);
  return { number: seedBlock.number, timestamp: Number(seedBlock.timestamp) };
}

/** Prompt the user [y/N]. Default (anything other than y/yes, case-insensitive) is false. */
async function promptYesNo(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

/**
 * Force a redeploy by removing the existing deployment through hardhat-deploy's
 * public API. `hre.deployments.delete(name)` clears both the on-disk artifact AND
 * the in-memory cache in the DeploymentsManager — important because
 * `getDeploymentIfExists` warmed the cache, and a subsequent `deploy()` call
 * would otherwise see the stale cached entry, compare args + bytecode, and
 * short-circuit without actually redeploying.
 */
async function deleteDeployment(hre: HardhatRuntimeEnvironment, name: string): Promise<void> {
  await hre.deployments.delete(name);
}

/**
 * Compare two constructor-arg lists for "identity" equality. Strings (addresses,
 * bytes32) compare case-insensitively; numeric values get coerced through
 * `BigInt` so number/string/bigint encodings of the same value compare equal.
 * Indices in `ignore` are skipped — used by the oracle deploy to exclude the
 * seed args (which are re-fetched fresh on every run) from the match check.
 */
function deploymentArgsMatch(
  existing: readonly unknown[],
  desired: readonly unknown[],
  ignore: readonly number[] = [],
): { match: boolean; firstMismatchIndex: number | null } {
  if (existing.length !== desired.length) {
    return { match: false, firstMismatchIndex: Math.min(existing.length, desired.length) };
  }
  const skip = new Set(ignore);
  for (let i = 0; i < existing.length; i++) {
    if (skip.has(i)) continue;
    if (!sameArg(existing[i], desired[i])) return { match: false, firstMismatchIndex: i };
  }
  return { match: true, firstMismatchIndex: null };
}

function sameArg(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") {
    return a.toLowerCase() === b.toLowerCase();
  }
  if (typeof a === "boolean" || typeof b === "boolean") {
    return a === b;
  }
  // Hardhat-deploy round-trips constructor args through JSON, so a uint can come
  // back as number, string, or bigint depending on origin. Coerce both through
  // BigInt for a uniform numeric comparison; fall back to strict equality for
  // anything that can't be coerced (structs, arrays — not currently used here).
  try {
    return BigInt(a as string | number | bigint) === BigInt(b as string | number | bigint);
  } catch {
    return a === b;
  }
}

/**
 * If a deployment exists, prompt the user; otherwise just deploy. Returns the
 * resolved address and a flag indicating whether a new deploy actually happened.
 *
 * Args-mismatch detection runs BEFORE the prompt and BEFORE `--yes`/`--dry-run`
 * short-circuits: if the existing deployment was created with different
 * constructor args than the current run wants (e.g., config changed pool/asset/
 * comet/marketId/etc.), the task force-redeploys without asking — reusing it
 * would yield a stack that silently wires stale addresses while the summary
 * advertises the new ones. The caller passes `ignoreArgIndices` to exempt args
 * that legitimately vary between runs (the oracle's seed indices 4 and 5).
 */
async function deployOrReuse(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  name: string,
  contractName: string,
  args: unknown[],
  yes: boolean,
  dryRun: boolean,
  ignoreArgIndices: number[] = [],
  gas?: number,
): Promise<{ address: string; redeployed: boolean }> {
  const existing = await getDeploymentIfExists(hre, name);
  if (existing) {
    const existingArgs = (existing.args ?? []) as unknown[];
    const { match, firstMismatchIndex } = deploymentArgsMatch(existingArgs, args, ignoreArgIndices);
    if (!match) {
      console.log(
        `   ⚠️  ${name} exists at ${existing.address} but its recorded constructor args don't match this run (` +
          `first mismatch at index ${firstMismatchIndex}: existing=${JSON.stringify(existingArgs[firstMismatchIndex!])}, ` +
          `desired=${JSON.stringify(args[firstMismatchIndex!])}). Forcing redeploy.`,
      );
      if (dryRun) {
        console.log(`   (dry-run) would force redeploy ${name} due to args mismatch`);
        return { address: existing.address, redeployed: true };
      }
      await deleteDeployment(hre, name);
      // fall through to deploy
    } else {
      // Args match → existing deployment is a valid candidate for reuse.
      // Dry-run and --yes both bypass the prompt and reuse the existing artifact.
      // Dry-run mirrors the default (No) answer so the output stays deterministic
      // and CI-safe — never blocks on stdin.
      if (dryRun || yes) {
        const reason = dryRun ? "dry-run" : "--yes";
        console.log(`🔁 ${name} already at ${existing.address} — reusing (${reason}).`);
        return { address: existing.address, redeployed: false };
      }
      const confirm = await promptYesNo(
        `🔁 ${name} is already deployed at ${existing.address}\n   Do you want to redeploy this contract? [y/N]: `,
      );
      if (!confirm) {
        console.log(`   Reusing existing deployment.`);
        return { address: existing.address, redeployed: false };
      }
      await deleteDeployment(hre, name);
    }
  }

  if (dryRun) {
    console.log(`   (dry-run) would deploy ${name} (${contractName}) with args ${JSON.stringify(args)}`);
    return { address: "0xDryRun", redeployed: true };
  }

  console.log(`🚀 Deploying ${name}…`);
  const dep = await deployWithRetry(hre, deployer, name, contractName, args, gas);
  if (dep.transactionHash) console.log(`   tx: ${dep.transactionHash}`);
  return { address: dep.address, redeployed: true };
}

/**
 * Wraps `hre.deployments.deploy(...)` with backoff-retry for transient RPC
 * propagation races. The common case: a deploy submits the source contract,
 * waits one confirmation, then immediately attempts to deploy a dependent
 * contract whose constructor calls into the source. If the RPC handling the
 * dependent's gas estimation hasn't propagated the source's code yet, the
 * constructor's external call returns no data and the EVM reverts —
 * surfaced as UNPREDICTABLE_GAS_LIMIT. Retrying after a brief wait usually
 * succeeds. Same pattern catches REPLACEMENT_UNDERPRICED from racing nonces
 * across hardhat-deploy's internal retries.
 */
async function deployWithRetry(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  name: string,
  contractName: string,
  args: unknown[],
  gas?: number,
): Promise<{ address: string; transactionHash?: string }> {
  const maxAttempts = 4;
  const baseDelayMs = 3000;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const dep = await hre.deployments.deploy(name, {
        from: deployer,
        contract: contractName,
        args,
        log: true,
        autoMine: true,
        waitConfirmations: 1,
        proxy: false,
        ...(gas !== undefined ? { gasLimit: gas } : {}),
      });
      return { address: dep.address, transactionHash: dep.transactionHash };
    } catch (err) {
      lastError = err;
      const code = (err as { code?: string })?.code;
      const message = err instanceof Error ? err.message : String(err);
      const isTransient =
        code === "UNPREDICTABLE_GAS_LIMIT" ||
        code === "REPLACEMENT_UNDERPRICED" ||
        code === "NONCE_EXPIRED" ||
        code === "TIMEOUT" ||
        code === "NETWORK_ERROR" ||
        /execution reverted|server error|bad gateway|service unavailable/i.test(message);
      if (!isTransient || attempt === maxAttempts) throw err;
      const waitMs = baseDelayMs * 2 ** (attempt - 1);
      console.log(`   ⚠️  ${name} deploy attempt ${attempt} failed (${code ?? "transient"}); retrying in ${waitMs}ms…`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
      // After a failed estimateGas, the source contract may have just become
      // visible to the RPC. Force hardhat-deploy to re-fetch the deployment
      // pointer in case it cached anything stale.
      await deleteDeployment(hre, name).catch(() => {
        // No deployment to delete if the failure happened during estimateGas
        // before any artifact was written. Ignore.
      });
    }
  }
  throw lastError;
}

// ─── Per-family ABI fragments + seed readers ──────────────────────────────

const AAVE_POOL_ABI = [
  "function getReserveNormalizedVariableDebt(address asset) view returns (uint256)",
  "function getReserveNormalizedIncome(address asset) view returns (uint256)",
  // DataTypes.ReserveDataLegacy — the shape getReserveData has returned since Aave V3.0.
  "function getReserveData(address asset) view returns (tuple(tuple(uint256 data) configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt) reserve)",
];

const AAVE_DEBT_TOKEN_ABI = ["function scaledTotalSupply() view returns (uint256)"];

const COMET_ABI = [
  "function totalsBasic() view returns (tuple(uint64 baseSupplyIndex, uint64 baseBorrowIndex, uint64 trackingSupplyIndex, uint64 trackingBorrowIndex, uint104 totalSupplyBase, uint104 totalBorrowBase, uint40 lastAccrualTime, uint8 pauseFlags))",
  "function getUtilization() view returns (uint256)",
  "function getBorrowRate(uint256 utilization) view returns (uint256)",
  "function getSupplyRate(uint256 utilization) view returns (uint256)",
];

/** `IPokeable` has a single method, so its ERC-165 id is the `poke()` selector. */
const IPOKEABLE_INTERFACE_ID = "0x18178358";

const MORPHO_SUPPLY_ADAPTER_ABI = [
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
  "function getCumulativeIndex() view returns (uint256 cumulativeIndex, bool isValid)",
  "function liveShareRatio() view returns (uint256 ratio, bool isValid)",
];

const MORPHO_ABI = [
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function idToMarketParams(bytes32 id) view returns (tuple(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv))",
];

const MORPHO_IRM_ABI = [
  "function borrowRateView(tuple(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, tuple(uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee) market) view returns (uint256)",
];

// Morpho's VIRTUAL_ASSETS = 1 and VIRTUAL_SHARES = 1e6 — see AbstractCumulativeIndexMorpho.
const MORPHO_VIRTUAL_ASSETS = 1n;
const MORPHO_VIRTUAL_SHARES = 10n ** 6n;
const COMPOUND_SCALE_FACTOR = 10n ** 12n; // BASE_INDEX_SCALE (1e15) → RAY (1e27)
const COMPOUND_FACTOR_SCALE = 10n ** 18n;
const WAD = 10n ** 18n;

/** 3-term Taylor series of `e^x - 1`, mirrors Morpho's MathLib._wTaylorCompounded. */
function wTaylorCompounded(x: bigint): bigint {
  const firstTerm = x;
  const secondTerm = (x * x) / 2n / WAD;
  const thirdTerm = (secondTerm * x) / 3n / WAD;
  return firstTerm + secondTerm + thirdTerm;
}

/**
 * Read the cumulative index at `blockNumber` AS THE SOURCE ADAPTER WOULD REPORT IT.
 * For each family this matches the on-chain adapter's projection logic so the seed
 * agrees with `source.getCumulativeIndex()` evaluated at the same block:
 *
 *   - Aave: `getReserveNormalizedVariableDebt` / `getReserveNormalizedIncome` already
 *     project internally; one read is sufficient — except that the borrow adapter reports the
 *     STORED `variableBorrowIndex` while the reserve's scaled variable debt is zero (Aave never
 *     persists the projection in that state), so the borrow seed mirrors that branch.
 *   - Compound: `baseBorrowIndex` / `baseSupplyIndex` are stored as of `lastAccrualTime`.
 *     Project forward via `index += index * rate * elapsed / FACTOR_SCALE`, matching
 *     `CumulativeIndex{Borrow,Supply}Compound._tryProject`.
 *   - Morpho: `market()` returns stored totals as of `lastUpdate`. Project via the IRM's
 *     `borrowRateView` + Morpho's 3-term Taylor (`_wTaylorCompounded`), and for supply
 *     also apply fee-share dilution. Matches `CumulativeIndex{Borrow,Supply}Morpho._tryProject`.
 */
async function fetchHistoricalIndex(
  provider: JsonRpcProvider,
  cfg: OracleStackConfig,
  blockNumber: number,
): Promise<bigint> {
  const block = await provider.getBlock(blockNumber);
  if (!block) throw new Error(`archive RPC: getBlock(${blockNumber}) returned null while fetching seed`);
  const blockTs = BigInt(block.timestamp);

  switch (cfg.family) {
    case "aave-borrow": {
      const pool = new Contract(cfg.pool, AAVE_POOL_ABI, provider);
      const reserve = await pool.getReserveData(cfg.asset, { blockTag: blockNumber });
      const debtToken = new Contract(reserve.variableDebtTokenAddress, AAVE_DEBT_TOKEN_ABI, provider);
      const scaledDebt: bigint = await debtToken.scaledTotalSupply({ blockTag: blockNumber });
      if (scaledDebt === 0n) return BigInt(reserve.variableBorrowIndex);
      return await pool.getReserveNormalizedVariableDebt(cfg.asset, { blockTag: blockNumber });
    }
    case "aave-supply": {
      const pool = new Contract(cfg.pool, AAVE_POOL_ABI, provider);
      return await pool.getReserveNormalizedIncome(cfg.asset, { blockTag: blockNumber });
    }
    case "compound-borrow":
    case "compound-supply": {
      const comet = new Contract(cfg.comet, COMET_ABI, provider);
      const totals = await comet.totalsBasic({ blockTag: blockNumber });
      const stored = BigInt(cfg.family === "compound-borrow" ? totals.baseBorrowIndex : totals.baseSupplyIndex);
      const lastAccrualTime = BigInt(totals.lastAccrualTime);
      let projected = stored;
      if (blockTs > lastAccrualTime) {
        const elapsed = blockTs - lastAccrualTime;
        const utilization: bigint = await comet.getUtilization({ blockTag: blockNumber });
        const rate: bigint =
          cfg.family === "compound-borrow"
            ? await comet.getBorrowRate(utilization, { blockTag: blockNumber })
            : await comet.getSupplyRate(utilization, { blockTag: blockNumber });
        projected = stored + (stored * rate * elapsed) / COMPOUND_FACTOR_SCALE;
      }
      return projected * COMPOUND_SCALE_FACTOR;
    }
    case "morpho-borrow":
    case "morpho-supply": {
      const morpho = new Contract(cfg.morpho, MORPHO_ABI, provider);
      const m = await morpho.market(cfg.marketId, { blockTag: blockNumber });
      let totalSupplyAssets = BigInt(m.totalSupplyAssets);
      let totalSupplyShares = BigInt(m.totalSupplyShares);
      let totalBorrowAssets = BigInt(m.totalBorrowAssets);
      const totalBorrowShares = BigInt(m.totalBorrowShares);
      const lastUpdate = BigInt(m.lastUpdate);
      const fee = BigInt(m.fee);
      if (lastUpdate === 0n) {
        throw new Error(
          `${cfg.id}: Morpho market ${cfg.marketId} has lastUpdate=0 at block ${blockNumber} (market does not exist?)`,
        );
      }
      // Mirror the on-chain adapter's L-10 exposure floor: a below-floor side reads
      // isValid=false on-chain, so it must never be accepted as a seed either.
      const [floorAssets, floorShares] =
        cfg.family === "morpho-borrow"
          ? [totalBorrowAssets, totalBorrowShares]
          : [totalSupplyAssets, totalSupplyShares];
      if (floorAssets < cfg.minAssets || floorShares < cfg.minShares) {
        throw new Error(
          `${cfg.id}: Morpho ${cfg.family === "morpho-borrow" ? "borrow" : "supply"} side at block ` +
            `${blockNumber} is below the configured exposure floors (assets=${floorAssets} < ` +
            `${cfg.minAssets} or shares=${floorShares} < ${cfg.minShares}) — the share ratio there ` +
            `is dust-dominated and unusable as a seed.`,
        );
      }

      // Mirror AbstractCumulativeIndexMorpho-based projection: borrow accrual from
      // wTaylorCompounded(rate × elapsed), then for supply add interest to assets and
      // mint fee shares that dilute supply shareholders. Failures fall back to the
      // stale stored value, same as the on-chain adapter's try/catch.
      if (blockTs > lastUpdate && totalBorrowAssets > 0n) {
        try {
          const params = await morpho.idToMarketParams(cfg.marketId, { blockTag: blockNumber });
          if (params.irm && params.irm !== ZERO_ADDRESS) {
            const irm = new Contract(params.irm, MORPHO_IRM_ABI, provider);
            try {
              const rate: bigint = await irm.borrowRateView(params, m, { blockTag: blockNumber });
              const elapsed = blockTs - lastUpdate;
              const interest = (totalBorrowAssets * wTaylorCompounded(rate * elapsed)) / WAD;
              totalBorrowAssets += interest;
              if (cfg.family === "morpho-supply") {
                totalSupplyAssets += interest;
                if (fee > 0n && interest > 0n) {
                  const feeAmount = (interest * fee) / WAD;
                  const feeShares =
                    (feeAmount * (totalSupplyShares + MORPHO_VIRTUAL_SHARES)) /
                    (totalSupplyAssets - feeAmount + MORPHO_VIRTUAL_ASSETS);
                  totalSupplyShares += feeShares;
                }
              }
            } catch {
              // IRM call failed — fall back to stale totals, same as the on-chain adapter.
            }
          }
        } catch {
          // idToMarketParams failed — fall back to stale totals.
        }
      }

      if (cfg.family === "morpho-borrow") {
        return ((totalBorrowAssets + MORPHO_VIRTUAL_ASSETS) * 10n ** 27n) / (totalBorrowShares + MORPHO_VIRTUAL_SHARES);
      } else {
        return ((totalSupplyAssets + MORPHO_VIRTUAL_ASSETS) * 10n ** 27n) / (totalSupplyShares + MORPHO_VIRTUAL_SHARES);
      }
    }
  }
}

/** Contract name for the source adapter of a given family. */
function sourceContractName(family: OracleStackConfig["family"]): string {
  switch (family) {
    case "aave-borrow":
      return "CumulativeIndexBorrowAave";
    case "aave-supply":
      return "CumulativeIndexSupplyAave";
    case "compound-borrow":
      return "CumulativeIndexBorrowCompound";
    case "compound-supply":
      return "CumulativeIndexSupplyCompound";
    case "morpho-borrow":
      return "CumulativeIndexBorrowMorpho";
    case "morpho-supply":
      return "CumulativeIndexSupplyMorpho";
  }
}

/** Constructor args for the source adapter. */
function sourceContractArgs(cfg: OracleStackConfig): unknown[] {
  switch (cfg.family) {
    case "aave-borrow":
    case "aave-supply":
      return [cfg.pool, cfg.asset, cfg.cumulativeIndexDescription];
    case "compound-borrow":
    case "compound-supply":
      return [cfg.comet, cfg.cumulativeIndexDescription];
    case "morpho-borrow":
    case "morpho-supply":
      return [cfg.morpho, cfg.marketId, cfg.minAssets, cfg.minShares, cfg.cumulativeIndexDescription];
  }
}

/** Freshness gate this run will write to the stack's oracle. */
function resolveMaxLiveGapSec(cfg: OracleStackConfig): number {
  return cfg.maxLiveGapSec ?? DEFAULT_MAX_LIVE_GAP_SEC;
}

/** Per-family pre-deploy validation. Throws with a clear message on bad config. */
function validateStack(cfg: OracleStackConfig): void {
  // Morpho supply markets do not belong on `IndexBaseRateV1`. It is a plain CC-TWAR with no
  // knowledge of the AdaptiveCurve, so away from target utilization its quotes drift from what
  // the market actually pays, and at long tenors it quotes fully trailing spot where the
  // IRM-aware oracle quotes mostly target. The supply leg now lives in
  // `deployMorphoBaseRateV1.ts` on `MorphoSupplyBaseRateV1`.
  //
  // The `morpho-supply` family below is dead as of that move; this guard is here so re-adding
  // a stack config fails loudly rather than silently deploying the wrong oracle. The
  // `morpho-borrow` family is equally dead — superseded by the same task — but its configs are
  // still wired into STACKS and are being removed separately, so it is deliberately not
  // covered here: guarding it would break this task before that cleanup lands.
  if (cfg.family === "morpho-supply") {
    throw new Error(
      `${cfg.id}: Morpho supply stacks must be deployed with the deployMorphoBaseRateV1 task, ` +
        `not this one — IndexBaseRateV1 is IRM-blind and would misprice the supply leg.`,
    );
  }
  requirePositiveInt(cfg.twarWindowSec, `${cfg.id}.twarWindowSec`);
  requirePositiveInt(cfg.minSpacingSec, `${cfg.id}.minSpacingSec`);
  const maxLiveGapSec = resolveMaxLiveGapSec(cfg);
  requirePositiveInt(maxLiveGapSec, `${cfg.id}.maxLiveGapSec`);
  // Mirror `setMaxLiveGapSec`'s on-chain ceiling so a bad config fails here rather than
  // reverting MaxLiveGapTooLarge after the oracle is already on-chain.
  if (maxLiveGapSec > 2 * cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: maxLiveGapSec (${maxLiveGapSec}s) exceeds maxLiveGapSecCap ` +
        `(2 × twarWindowSec = ${2 * cfg.twarWindowSec}s) — setMaxLiveGapSec would revert.`,
    );
  }
  // `poke()` cannot advance a new ring slot before `minSpacingSec` has elapsed, so the
  // left anchor ages a full spacing period between advances. A gate below that expires
  // on a recurring schedule that no keeper cadence can cure.
  if (maxLiveGapSec < cfg.minSpacingSec) {
    throw new Error(
      `${cfg.id}: maxLiveGapSec (${maxLiveGapSec}s) is below minSpacingSec (${cfg.minSpacingSec}s) — ` +
        `reads would go isValid=false between pokes no matter how punctual the keeper is.`,
    );
  }
  // Mirror IndexBaseRateV1's on-chain ring-retention guard (L-18): N−1 minimum-spacing
  // pokes must still span the TWAR window, else permissionless pokes evict every anchor
  // older than `now − twarWindowSec`. Fails fast here, before the archive-RPC seed read.
  if (cfg.minSpacingSec * (RING_BUFFER_SLOTS - 1) < cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: minSpacingSec (${cfg.minSpacingSec}s) is too small for twarWindowSec ` +
        `(${cfg.twarWindowSec}s) — the N=${RING_BUFFER_SLOTS} ring buffer cannot retain a left ` +
        `anchor under minimum-spacing pokes. Require minSpacingSec × ${RING_BUFFER_SLOTS - 1} ≥ twarWindowSec.`,
    );
  }
  if (!cfg.id || !/^[a-zA-Z0-9_]+$/.test(cfg.id)) {
    throw new Error(`${cfg.id}: id must be a non-empty [a-zA-Z0-9_] string`);
  }
  if (cfg.adaptersFrom !== undefined && (cfg.adaptersFrom === cfg.id || !/^[a-zA-Z0-9_]+$/.test(cfg.adaptersFrom))) {
    throw new Error(`${cfg.id}: adaptersFrom must name a DIFFERENT stack id`);
  }
  switch (cfg.family) {
    case "aave-borrow":
      requireAddress(cfg.pool, `${cfg.id}.pool`);
      requireAddress(cfg.asset, `${cfg.id}.asset`);
      requireAddress(cfg.dataProvider, `${cfg.id}.dataProvider`);
      break;
    case "aave-supply":
      requireAddress(cfg.pool, `${cfg.id}.pool`);
      requireAddress(cfg.asset, `${cfg.id}.asset`);
      break;
    case "compound-borrow":
    case "compound-supply":
      requireAddress(cfg.comet, `${cfg.id}.comet`);
      break;
    // `morpho-supply` is rejected at the top of this function, so it is not reachable here
    // and TypeScript has already narrowed it out of the union.
    case "morpho-borrow":
      requireAddress(cfg.morpho, `${cfg.id}.morpho`);
      requireBytes32(cfg.marketId, `${cfg.id}.marketId`);
      if (cfg.marketId === ZERO_BYTES32) {
        throw new Error(
          `${cfg.id}: marketId is ZERO_BYTES32 placeholder. Set a real Morpho marketId in tasks/deployIndexBaseRateV1.ts before deploying.`,
        );
      }
      // Mirror the adapter's constructor guards (L-10 exposure floors).
      if (cfg.minAssets <= 0n) throw new Error(`${cfg.id}: minAssets must be > 0`);
      if (cfg.minShares < MORPHO_VIRTUAL_SHARES) {
        throw new Error(
          `${cfg.id}: minShares (${cfg.minShares}) must be ≥ VIRTUAL_SHARES (${MORPHO_VIRTUAL_SHARES}) ` +
            `— below that the virtual offset dominates the denominator and the floor is meaningless.`,
        );
      }
      break;
  }
}

/**
 * Reconciles the oracle's freshness gate with the configured value. Idempotent: reads
 * the live `maxLiveGapSec` first and sends no transaction when it already matches, so
 * re-running the task over an existing deployment costs nothing. Never silently skips —
 * if the deployer no longer owns the oracle it prints the call governance has to make.
 */
async function applyMaxLiveGapSec(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  oracleName: string,
  oracleAddress: string,
  desired: number,
  dryRun: boolean,
): Promise<void> {
  if (dryRun) {
    console.log(`   (dry-run) would set ${oracleName}.maxLiveGapSec = ${desired}s`);
    return;
  }
  const oracle = await hre.ethers.getContractAt("IndexBaseRateV1", oracleAddress);
  const current = Number(await oracle.maxLiveGapSec());
  if (current === desired) {
    console.log(`   maxLiveGapSec already ${desired}s — no transaction needed`);
    return;
  }
  const owner: string = await oracle.owner();
  if (owner.toLowerCase() !== deployer.toLowerCase()) {
    console.log(
      `   ⚠️  ${oracleName}.maxLiveGapSec is ${current}s, want ${desired}s, but the owner is ${owner} ` +
        `(not the deployer ${deployer}). Call setMaxLiveGapSec(${desired}) from the owner.`,
    );
    return;
  }
  const tx = await oracle.setMaxLiveGapSec(desired);
  await tx.wait();
  console.log(`   ✅ maxLiveGapSec ${current}s → ${desired}s  (tx ${tx.hash})`);
}

// ─── Per-stack deploy flow ─────────────────────────────────────────────────

type DeployOpts = {
  yes: boolean;
  noFloor: boolean;
  dryRun: boolean;
  archive: JsonRpcProvider;
  archiveEnvName: string;
};

type StackResult = {
  id: string;
  family: OracleStackConfig["family"];
  oracle: string;
  source: string;
  minimum: string;
  wrapper: string;
  rawOracle: string;
  rawWrapper: string;
  seedRayIndex: string;
  seedBlock: number;
  seedTimestamp: number;
  redeployedAny: boolean;
};

async function deployStack(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  cfg: OracleStackConfig,
  opts: DeployOpts,
): Promise<StackResult> {
  validateStack(cfg);

  const sourceName = `${sourceContractName(cfg.family)}_${cfg.id}`;
  const minimumName = `AaveBaseBorrowRateMinimum_${cfg.id}`;
  const oracleName = `IndexBaseRateV1_${cfg.id}`;
  const wrapperName = `UpgradableTenorRateOracle_${cfg.id}`;
  const rawOracleName = `RawIndexBaseRateV1_${cfg.id}`;
  const rawWrapperName = `UpgradableTenorRateOracle_${cfg.id}_raw`;

  console.log(`\n══════════════════════════════════════════════════════════════════`);
  console.log(`🧱 Stack: ${cfg.id}  (${cfg.family})`);
  console.log(
    `   twarWindowSec=${cfg.twarWindowSec}  minSpacingSec=${cfg.minSpacingSec}  ` +
      `maxLiveGapSec=${resolveMaxLiveGapSec(cfg)}`,
  );

  // 1. Fetch the historical seed via archive RPC.
  const archiveLatest = await opts.archive.getBlock("latest");
  if (!archiveLatest) throw new Error(`${cfg.id}: archive RPC latest block read failed`);
  // Subtract a safety margin so the seed timestamp is comfortably older than
  // `block.timestamp − twarWindowSec` at deploy time, regardless of RPC clock
  // skew between the archive and the hardhat RPC.
  const targetSeedTs = Number(archiveLatest.timestamp) - cfg.twarWindowSec - SEED_SAFETY_MARGIN_SEC;
  const seedBlock = await findBlockAtOrBefore(opts.archive, targetSeedTs);
  let seedRayIndex = await fetchHistoricalIndex(opts.archive, cfg, seedBlock.number);
  if (seedRayIndex <= 0n) {
    throw new Error(
      `${cfg.id}: archive seed read returned non-positive index ${seedRayIndex} at block ${seedBlock.number}`,
    );
  }
  console.log(`   seed: block=${seedBlock.number} ts=${seedBlock.timestamp} rayIndex=${seedRayIndex.toString()}`);

  // 2. Source adapter (or another stack's, see `adaptersFrom`).
  let redeployedAny = false;
  let sourceAddress: string;
  // `adaptersFrom` always reuses; the deploy path below reports whether it actually redeployed.
  let sourceIsFresh = false;
  if (cfg.adaptersFrom) {
    const name = `${sourceContractName(cfg.family)}_${cfg.adaptersFrom}`;
    const dep = await getDeploymentIfExists(hre, name);
    if (!dep)
      throw new Error(
        `${cfg.id}: adaptersFrom="${cfg.adaptersFrom}" but "${name}" is not deployed on ${hre.network.name}`,
      );
    sourceAddress = dep.address;
    console.log(`   source: reusing ${name} @ ${sourceAddress}`);
  } else {
    const sourceArgs = sourceContractArgs(cfg);
    const sourceResult = await deployOrReuse(
      hre,
      deployer,
      sourceName,
      sourceContractName(cfg.family),
      sourceArgs,
      opts.yes,
      opts.dryRun,
    );
    redeployedAny = redeployedAny || sourceResult.redeployed;
    sourceAddress = sourceResult.address;
    sourceIsFresh = sourceResult.redeployed;
  }

  // `fetchHistoricalIndex` reconstructs the RAW share ratio, which is the right seed only for
  // a FRESH morpho-supply adapter - one that starts unseeded and reports that same raw ratio.
  // A REUSED adapter is a ratchet over it: once it has absorbed a write-down the two diverge
  // permanently by the cumulative loss factor, and a raw seed would read that gap as growth
  // inside the new TWAR window and materially overquote the fixed leg. The two cases are
  // mutually exclusive and must not share a check - in particular the fresh-path drawdown
  // guard below would wrongly reject a reused adapter, which handles a drawdown correctly.
  if (cfg.family === "morpho-supply" && sourceIsFresh) {
    // Fresh adapter: raw seed is on-scale, but a drawdown inside the window would seed above
    // the live reading. Endpoint monotonicity is the test - a socialized loss takes months of
    // accrual to recover, so a drop that both opened and fully closed inside one window is not
    // a real state of the market.
    const liveRayIndex = await fetchHistoricalIndex(opts.archive, cfg, Number(archiveLatest.number));
    if (liveRayIndex < seedRayIndex) {
      throw new Error(
        `${cfg.id}: Morpho supply share ratio fell across the seed window ` +
          `(block ${seedBlock.number}: ${seedRayIndex} -> block ${archiveLatest.number}: ${liveRayIndex}). ` +
          `That indicates bad-debt socialization inside the window, which the deployed ratchet ` +
          `excludes but this raw seed does not - the two would disagree. Re-run once the window ` +
          `is clear of the drawdown.`,
      );
    }
  } else if (cfg.family === "morpho-supply") {
    // Reused adapter: re-seed on its own ratcheted scale. `getCumulativeIndex()` is a view, so
    // the archive RPC can evaluate it at the seed block to recover the true historical level.
    //
    // The adapter can legitimately be YOUNGER than the seed block — re-running this task within
    // one TWAR window of a successful deploy reuses an adapter that did not exist at
    // `seedBlock`, and so does resuming a partially completed run. That must not abort: the
    // ring's own `deployOrReuse` ignores the seed args (indices [4, 5]), so a reused ring never
    // consumes this value at all, and a newly deployed ring can still use the raw seed provided
    // the two scales agree. They agree exactly while the adapter has never absorbed a loss,
    // which is necessarily true of one deployed after the seed block. Verified rather than
    // assumed: compare the adapter's index against the raw ratio it ratchets over.
    const adapter = new Contract(sourceAddress, MORPHO_SUPPLY_ADAPTER_ABI, opts.archive);

    // Ratchet support, checked FIRST and on every reused adapter — not just the fallback path.
    // The ratchet did not change this adapter's constructor signature, so `deployOrReuse`
    // cannot distinguish a pre-ratchet deployment and would reuse one silently, with no loss
    // exclusion and no poke(). A legacy adapter is by definition OLD, so it has code at
    // `seedBlock` and returns a perfectly valid historical index: gating this behind a failed
    // historical read would skip the check in exactly the case it is needed. `IPokeable` is
    // the probe `OraclePokeLib.supportsPoke` uses on-chain (live, once per spacing window), and a
    // pre-ratchet adapter answers it `false` rather than reverting (it still inherits ERC-165).
    let pokeable = false;
    try {
      pokeable = Boolean(await adapter.supportsInterface(IPOKEABLE_INTERFACE_ID));
    } catch {
      pokeable = false; // no ERC-165 at all — older still
    }
    if (!pokeable) {
      throw new Error(
        `${cfg.id}: adapter ${sourceAddress} does not advertise IPokeable, so the recorded ` +
          `deployment predates the supply ratchet. Its constructor args are unchanged, so it ` +
          `would be reused silently with no loss exclusion and no poke(). Delete the ` +
          `deployment record for this adapter and redeploy.`,
      );
    }

    let ratcheted: bigint | undefined;
    let ok = false;
    try {
      const res = await adapter.getCumulativeIndex({ blockTag: seedBlock.number });
      ratcheted = BigInt(res[0]);
      ok = Boolean(res[1]);
    } catch {
      ratcheted = undefined; // no code at that block, or an unreadable historical state
    }

    if (ratcheted !== undefined && ok && ratcheted > 0n) {
      if (ratcheted !== seedRayIndex) {
        console.log(
          `   seed: re-seeded from reused adapter on its ratcheted scale ` +
            `(raw=${seedRayIndex.toString()} -> ratcheted=${ratcheted.toString()})`,
        );
      }
      seedRayIndex = ratcheted;
    } else {
      // Ratchet support is already established above, so both views are present here.
      const headRes = await adapter.getCumulativeIndex();
      const ratioRes = await adapter.liveShareRatio();
      const headIndex = BigInt(headRes[0]);
      const headRatio = BigInt(ratioRes[0]);
      const headOk = Boolean(headRes[1]);
      const ratioOk = Boolean(ratioRes[1]);
      if (!headOk || !ratioOk || headRatio === 0n) {
        throw new Error(
          `${cfg.id}: adapter ${sourceAddress} has no readable index at seed block ` +
            `${seedBlock.number} and reports an invalid index now, so neither the ratcheted nor ` +
            `the raw seed can be validated. Re-run once the source is healthy.`,
        );
      }
      // A loss re-anchor moves the scale factor by at least REBASE_TOLERANCE_WAD (1e-6);
      // ordinary mulDiv truncation moves it by wei on a ~1e21 value. 1e-9 separates them.
      const excess = headIndex > headRatio ? headIndex - headRatio : 0n;
      if ((excess * 1_000_000_000n) / headRatio > 0n) {
        throw new Error(
          `${cfg.id}: adapter ${sourceAddress} has absorbed a write-down (index ` +
            `${headIndex} vs raw ratio ${headRatio}), so the raw archive seed is on the wrong ` +
            `scale — but the adapter has no readable index at seed block ${seedBlock.number} ` +
            `to re-seed from. Widen the seed window past the adapter's deployment block.`,
        );
      }
      console.log(
        `   seed: adapter predates the seed block and has absorbed no loss ` +
          `(index == raw ratio), so the raw seed is already on its scale`,
      );
    }
  }

  // 3. Minimum adapter (Aave borrow only, gated by config + --no-floor; reused via `adaptersFrom`).
  let minimumAddress = ZERO_ADDRESS;
  if (cfg.family === "aave-borrow" && cfg.withMinimum && !opts.noFloor && cfg.adaptersFrom) {
    const name = `AaveBaseBorrowRateMinimum_${cfg.adaptersFrom}`;
    const dep = await getDeploymentIfExists(hre, name);
    if (!dep)
      throw new Error(
        `${cfg.id}: adaptersFrom="${cfg.adaptersFrom}" but "${name}" is not deployed on ${hre.network.name}`,
      );
    minimumAddress = dep.address;
    console.log(`   minimum: reusing ${name} @ ${minimumAddress}`);
  } else if (cfg.family === "aave-borrow" && cfg.withMinimum && !opts.noFloor) {
    const minimumResult = await deployOrReuse(
      hre,
      deployer,
      minimumName,
      "AaveBaseBorrowRateMinimum",
      [cfg.dataProvider, cfg.asset],
      opts.yes,
      opts.dryRun,
    );
    redeployedAny = redeployedAny || minimumResult.redeployed;
    minimumAddress = minimumResult.address;
  } else if (cfg.family === "aave-borrow" && opts.noFloor) {
    console.log(`   (minimum DISABLED via --no-floor)`);
  } else if (cfg.family !== "aave-borrow") {
    console.log(`   (no minimum adapter for family ${cfg.family})`);
  }

  // 4. Oracle.
  //
  // `deployOrReuse` handles the dependency-mismatch detection uniformly: it
  // compares the existing deployment's recorded constructor args against the
  // ones this run resolved, and force-redeploys without prompting on any
  // difference. For the oracle we pass `[4, 5]` to skip the seed args, which
  // are re-fetched fresh on every run and would otherwise trigger a spurious
  // force-redeploy on every invocation. All other args — source address,
  // minimum address, twarWindowSec, minSpacingSec, description — participate
  // in the identity check, so a change to any of them auto-rebuilds the oracle.
  const oracleArgs = [
    sourceAddress,
    minimumAddress,
    cfg.twarWindowSec,
    cfg.minSpacingSec,
    seedBlock.timestamp,
    seedRayIndex.toString(),
    cfg.description,
  ];
  const oracleResult = await deployOrReuse(
    hre,
    deployer,
    oracleName,
    "IndexBaseRateV1",
    oracleArgs,
    opts.yes,
    opts.dryRun,
    [4, 5], // seedTimestamp and seedRayIndex
    // Morpho-backed sources have state-dependent `getCumulativeIndex()` gas cost
    // (Taylor projection vs `block.timestamp - lastUpdate`). hardhat-deploy's
    // estimateGas + zero buffer has produced an exact-OOG (gasLimit==gasUsed)
    // on Base when state shifted between estimate and mine. Pin a generous
    // 3M ceiling — observed worst case is ~1.25M, so this is ~2.4x headroom.
    3_000_000,
  );
  redeployedAny = redeployedAny || oracleResult.redeployed;

  // 4a. Widen the left-anchor freshness gate off its constructor default
  //     (`maxLiveGapSec = twarWindowSec`, i.e. exactly `minSpacingSec` for these stacks)
  //     to the configured value — see DEFAULT_MAX_LIVE_GAP_SEC. Runs on reused
  //     deployments too, and no-ops when the value already matches. The raw twin is a
  //     shared-ring view over this oracle and holds no gate of its own, so this one
  //     write covers both the fixed and floating sides.
  await applyMaxLiveGapSec(hre, deployer, oracleName, oracleResult.address, resolveMaxLiveGapSec(cfg), opts.dryRun);

  // 4b. Un-bumped twin for the BUY_FLOATING side. A shared-ring VIEW over the compounded
  //     IndexBaseRateV1 above (H-02): it holds no ring of its own and reads the parent's
  //     blended CC rate, so the constructor takes ONLY the parent address. Only the parent
  //     is poked; createMarket enforces the shared ring (E615). Args-mismatch detection
  //     auto-rebuilds the twin whenever the parent oracle address changes.
  const rawOracleResult = await deployOrReuse(
    hre,
    deployer,
    rawOracleName,
    "RawIndexBaseRateV1",
    [oracleResult.address],
    opts.yes,
    opts.dryRun,
  );
  redeployedAny = redeployedAny || rawOracleResult.redeployed;

  // 5. Upgradable wrapper around the oracle. This is what SwapCore markets read
  //    as `baseSwapRateOracle`. Owner is the deployer for now — transfer to
  //    governance multisig before launch via the wrapper's two-step ownership flow.
  //    `defaultTenorSeconds` is only used by callers hitting plain `getRate()`;
  //    SwapCore always reads via `getRateByTenor(market.swapTerm)` so this default
  //    has no effect on protocol settlement math.
  //    Args-mismatch detection in `deployOrReuse` covers the case where the oracle
  //    address changes (oracle redeploy → wrapper.args[2] mismatch → force-redeploy).
  //    RateConvention.Cumulative (0) is the wrapper's immutable numeric-domain profile
  //    (audit L-08): Aave index stacks serve Cumulative markets, so the wrapper rejects
  //    negative downstream rates at activation and invalidates them at runtime.
  const wrapperArgs = [WRAPPER_DEFAULT_TENOR_SEC, RATE_CONVENTION_CUMULATIVE, oracleResult.address, deployer];
  const wrapperResult = await deployOrReuse(
    hre,
    deployer,
    wrapperName,
    "UpgradableTenorRateOracle",
    wrapperArgs,
    opts.yes,
    opts.dryRun,
  );
  redeployedAny = redeployedAny || wrapperResult.redeployed;

  // 5b. Floating-side wrapper over the raw twin (= `floatingBaseSwapRateOracle`). Each wrapper
  //     freezes its downstream's isCompoundedTenorQuote() at construction (bumped=true / raw=false)
  //     and forwards baseRateRing() live (same ring), which is exactly what the E613/E614/E615
  //     gates in createMarket check. Same Cumulative numeric-domain profile as the fixed wrapper.
  const rawWrapperResult = await deployOrReuse(
    hre,
    deployer,
    rawWrapperName,
    "UpgradableTenorRateOracle",
    [WRAPPER_DEFAULT_TENOR_SEC, RATE_CONVENTION_CUMULATIVE, rawOracleResult.address, deployer],
    opts.yes,
    opts.dryRun,
  );
  redeployedAny = redeployedAny || rawWrapperResult.redeployed;
  if (wrapperResult.redeployed || rawWrapperResult.redeployed) {
    console.log(
      `   ⚠️  Markets referencing the previous wrapper addresses (if any) still read them. ` +
        `Rewire prodMarkets.config.ts if you want them on the new deployment.`,
    );
  }

  return {
    id: cfg.id,
    family: cfg.family,
    oracle: oracleResult.address,
    source: sourceAddress,
    minimum: minimumAddress,
    wrapper: wrapperResult.address,
    rawOracle: rawOracleResult.address,
    rawWrapper: rawWrapperResult.address,
    seedRayIndex: seedRayIndex.toString(),
    seedBlock: seedBlock.number,
    seedTimestamp: seedBlock.timestamp,
    redeployedAny,
  };
}

// ─── Task ──────────────────────────────────────────────────────────────────

task(
  "deploy-index-base-rate",
  "Deploy one or more IndexBaseRateV1 stacks from the per-chain STACKS table. Each stack deploys a cumulativeIndex source adapter (the referenceRateOracle for markets), an optional AaveBaseBorrowRateMinimum floor, the IndexBaseRateV1 oracle seeded from archive RPC, its RawIndexBaseRateV1 shared-ring twin, and a pair of UpgradableTenorRateOracle wrappers (the fixed-side baseSwapRateOracle and the floating-side `_raw` floatingBaseSwapRateOracle for markets). Use --id to deploy a single stack; omit to deploy all configured for the chain.",
)
  .addOptionalParam("id", "Deploy only the stack with this id (e.g. 'aave_v3_usdc_borrow').", undefined, types.string)
  .addFlag(
    "noFloor",
    "Deploy Aave-borrow stacks with `minimum = address(0)`. Skips the AaveBaseBorrowRateMinimum deploy.",
  )
  .addFlag("dryRun", "Print resolved params + seed reads for every stack, no transactions.")
  .addFlag(
    "yes",
    "Non-interactive: skip every 'redeploy this contract?' prompt and reuse existing artifacts. Equivalent to answering No to every prompt.",
  )
  .setAction(async ({ id, noFloor, dryRun, yes }, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    const chainId = Number(await hre.getChainId());

    const stacks = STACKS[chainId];
    if (!stacks || stacks.length === 0) {
      const supported = Object.keys(STACKS).join(", ");
      throw new Error(
        `No stacks configured for chainId ${chainId} (network '${networkName}'). Supported: ${supported}. Add an entry to STACKS in tasks/deployIndexBaseRateV1.ts.`,
      );
    }

    const wanted: OracleStackConfig[] = id ? stacks.filter(s => s.id === id) : stacks;
    if (id && wanted.length === 0) {
      throw new Error(
        `No stack with id="${id}" configured for chainId ${chainId}. Available: ${stacks.map(s => s.id).join(", ")}`,
      );
    }

    console.log(`🌐 Network:  ${networkName} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    console.log(`📋 Stacks:   ${wanted.map(s => s.id).join(", ")}  ${id ? "(filtered)" : "(all)"}`);
    if (dryRun) console.log(`🟡 DRY RUN — no transactions will be sent.`);
    if (yes) console.log(`⏩ --yes — all redeploy prompts skipped; existing artifacts reused.`);

    const { url: archiveUrl, source: archiveSource } = resolveArchiveUrl(chainId);
    const archive = new JsonRpcProvider(archiveUrl);
    const archiveChainId = Number((await archive.getNetwork()).chainId);
    if (archiveChainId !== chainId) {
      throw new Error(
        `archive RPC chainId ${archiveChainId} does not match deploy chainId ${chainId}. Check ${archiveSource}.`,
      );
    }
    console.log(`🔌 Archive: ${archiveSource} (...${archiveUrl.slice(-12)})`);

    const opts: DeployOpts = {
      yes: !!yes,
      noFloor: !!noFloor,
      dryRun: !!dryRun,
      archive,
      archiveEnvName: archiveSource,
    };
    const results: StackResult[] = [];
    const failures: { id: string; error: string }[] = [];

    for (const cfg of wanted) {
      try {
        const result = await deployStack(hre, deployer, cfg, opts);
        results.push(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failures.push({ id: cfg.id, error: msg });
        console.log(`\n❌ Stack ${cfg.id} failed: ${msg}`);
      }
    }

    // ── Summary ──────────────────────────────────────────────────────────
    console.log(`\n══════════════════════════════════════════════════════════════════`);
    console.log(`📊 Summary: ${results.length} succeeded, ${failures.length} failed`);
    for (const r of results) {
      console.log(`   ${r.id}  (${r.family})${r.redeployedAny ? "  ⚙️ redeployed at least one artifact" : ""}`);
      console.log(`     source (referenceRateOracle): ${r.source}`);
      console.log(`     minimum:                      ${r.minimum === ZERO_ADDRESS ? "(none)" : r.minimum}`);
      console.log(`     oracle (IndexBaseRateV1):     ${r.oracle}`);
      console.log(`     wrapper (baseSwapRateOracle): ${r.wrapper}`);
      console.log(`     raw twin (RawIndexBaseRateV1): ${r.rawOracle}`);
      console.log(`     raw wrapper (floatingBaseSwapRateOracle): ${r.rawWrapper}`);
    }
    console.log(
      `\nℹ️  Wrappers were deployed with the deployer (${deployer}) as owner. ` +
        `Transfer ownership to the governance multisig before launch via the wrapper's ` +
        `two-step \`transferOwnership\` / \`acceptOwnership\` flow.`,
    );
    if (failures.length > 0) {
      console.log(`\n   Failures:`);
      for (const f of failures) console.log(`     ${f.id}: ${f.error}`);
      process.exitCode = 1;
    }

    // Regenerate frontend ABI typings if anything was actually deployed.
    // hardhat's `task("deploy")` override only fires generateTsAbis on the
    // default deploy task; custom tasks need to opt in explicitly.
    if (!dryRun && results.some(r => r.redeployedAny)) {
      try {
        await generateTsAbis(hre);
      } catch (err) {
        console.log(`⚠️  generateTsAbis failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  });
