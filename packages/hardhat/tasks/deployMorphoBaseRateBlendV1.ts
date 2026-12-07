import { task, types } from "hardhat/config";
import { Contract, ContractRunner, JsonRpcProvider } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import * as chains from "wagmi/chains";
import {
  MorphoBlueContract,
  MorphoAdaptiveCurveIRM,
  MorphoMainnetMarketIds,
} from "../deploy/dev/04_deploy_pool_rate_oracles";
import {
  MORPHO_ABI,
  MORPHO_IRM_ABI,
  requireAddress,
  requireBytes32,
  findBlockAtOrBefore,
  callWithRetry,
  fetchHistoricalMorphoBorrowIndex,
} from "./deployMorphoBaseRateV1";

/**
 * Blend-family parallel to `deployMorphoBaseRateV1.ts`. Deploys the 3-market pipeline:
 *
 *     CumulativeIndexBorrowMorphoBlend  →  MorphoBaseRateBlendV1     →  UpgradableTenorRateOracle (fixed)
 *                                       →  RawMorphoBaseRateBlendV1  →  UpgradableTenorRateOracle (floating)
 *
 * The composite is intended to ALSO be the market's referenceRateOracle (raw, never
 * wrapper-fronted — Cumulative reference rule), so both legs of the swap price off the
 * same 3-market benchmark. The wrapper addresses go into the per-side
 * `fixed/floatingBaseSwapRateOracle` slots.
 *
 * Seeding. `MorphoBaseRateBlendV1` needs an observation of the COMPOSITE's index one
 * TWAR window (24h) in the past — which cannot be read from a composite deployed in the
 * same run. Two modes:
 *
 *   • Fresh (default): deploy the composite, then SYNTHESIZE the seed by backdating —
 *     read each member's borrow index at `now − window` from the archive RPC, blend the
 *     member growths since then with the composite's actual stored weights and anchors,
 *     and set `seed = RAY² / blendedGrowth`. The base oracle's first-window spot leg
 *     then reads `ln(RAY / seed)·YEAR/W` = the realized blended CC rate over the past
 *     window under current weights — exactly what the composite would have reported had
 *     it existed. Growth is measured against the composite's own checkpoint anchors, so
 *     the synthesis is consistent with on-chain state, not a parallel off-chain estimate.
 *
 *   • `--source <address>`: reuse an existing composite that is at least one window old.
 *     The seed is a direct archive `getCumulativeIndex()` read at the seed block —
 *     exact regardless of any member exiles since (the historical eth_call executes the
 *     composite's own code at that block). If the composite did not exist or was invalid
 *     at the seed block, the task aborts: deploy fresh instead, or wait until it ages
 *     past one window.
 */

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const TWENTY_FOUR_HOURS = 24 * 60 * 60;
const FOUR_HOURS = 4 * 60 * 60;
const RING_BUFFER_SLOTS = 8;
const SEED_SAFETY_MARGIN_SEC = 5 * 60;
const WRAPPER_DEFAULT_TENOR_SEC = 30 * 24 * 60 * 60;
const RATE_CONVENTION_CUMULATIVE = 0;

const MORPHO_VIRTUAL_SHARES = 1_000_000n; // 1e6
const WAD = 10n ** 18n;
const RAY = 10n ** 27n;

// ─── Config ────────────────────────────────────────────────────────────────

type MorphoBlendMember = {
  /** Human label for logs; member 0 is the deepest market (uncapped anchor). */
  label: string;
  marketId: string;
};

type MorphoBlendStack = {
  /** Stable label; used for the --id filter and as the suffix on every artifact. */
  id: string;
  morpho: string;
  members: [MorphoBlendMember, MorphoBlendMember, MorphoBlendMember];
  /**
   * Immutable weight caps (WAD) for members 1 and 2; member 0 absorbs the remainder
   * and is guaranteed ≥ 1 − cap1 − cap2. The cap is the manipulation bound: it pins
   * a member's purchasable influence regardless of borrow-volume inflation. Its cost
   * only materializes when the capped member's rate DIVERGES from the blend — organic
   * growth keeps member rates in line, attacks push them apart — so a cap binding on
   * organic flow is near-free while binding exactly when adversarial.
   */
  cap1: bigint;
  cap2: bigint;
  /** Shared L-10 exposure floors, applied identically to all three members. */
  minAssets: bigint;
  minShares: bigint;
  twarWindowSec: number;
  minSpacingSec: number;
  compositeDescription: string;
  description: string;
};

/**
 * Cap calibration (Sept 2026): 12-month borrow-weight ranges were cbBTC 56–78%,
 * WBTC 14–34%, wstETH 5–23%. The WBTC cap (45%) sits above its range; the wstETH cap
 * (15%) is deliberately BELOW its 23% peak — that excursion (Sept 2025, fully retraced)
 * was measured to move the benchmark at most 2.5bp had the cap bound throughout,
 * because member rates stayed in line. Do not raise either cap "for headroom" without
 * re-running that divergence-cost measurement.
 */
const MAINNET_MORPHO_USDC_BLEND: MorphoBlendStack = {
  id: "morpho_blue_usdc_blend_borrow",
  morpho: MorphoBlueContract[chains.mainnet.id],
  members: [
    { label: "cbBTC/USDC", marketId: MorphoMainnetMarketIds.CBBTC },
    { label: "WBTC/USDC", marketId: MorphoMainnetMarketIds.WBTC },
    // The table's ETH key is the wstETH/USDC 86% market (collateral
    // 0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0 — verified on-chain).
    { label: "wstETH/USDC", marketId: MorphoMainnetMarketIds.ETH },
  ],
  cap1: 450_000_000_000_000_000n, // WBTC 45%
  cap2: 150_000_000_000_000_000n, // wstETH 15%
  minAssets: 10n ** 6n, // 1 USDC (6-decimals loan token)
  minShares: 10n ** 6n * MORPHO_VIRTUAL_SHARES,
  twarWindowSec: TWENTY_FOUR_HOURS,
  minSpacingSec: FOUR_HOURS,
  compositeDescription: "Morpho Blue USDC borrow blend index (cbBTC+WBTC+wstETH)",
  description: "Morpho USDC borrow blend baseRate v1 (24h spot + weighted IRM target blend)",
};

const STACKS: Record<number, MorphoBlendStack[]> = {
  [chains.mainnet.id]: [MAINNET_MORPHO_USDC_BLEND],
};

// ─── ABIs ─────────────────────────────────────────────────────────────────

const COMPOSITE_ABI = [
  "function getCumulativeIndex() view returns (uint256, bool)",
  "function morpho() view returns (address)",
  "function marketId0() view returns (bytes32)",
  "function marketId1() view returns (bytes32)",
  "function marketId2() view returns (bytes32)",
  "function cap1() view returns (uint64)",
  "function cap2() view returns (uint64)",
  "function minAssets() view returns (uint256)",
  "function minShares() view returns (uint256)",
  "function memberState(uint256 i) view returns (uint192 storedIndex, uint64 weightWad)",
];

/**
 * Largest sub-RAY per-member "growth" between the seed block and the deploy anchor that is
 * still attributable to Morpho's share-ratio rounding drift (1e-12 relative; real drift is
 * ~1e-21 per operation). A larger dip means the member's ratio reset inside the window.
 */
const SEED_GROWTH_DIP_TOLERANCE_RAY = RAY / 10n ** 12n;

// ─── Validation ───────────────────────────────────────────────────────────

function validateStack(cfg: MorphoBlendStack): void {
  if (!cfg.id || !/^[a-zA-Z0-9_]+$/.test(cfg.id)) {
    throw new Error(`${cfg.id}: id must be a non-empty [a-zA-Z0-9_] string`);
  }
  requireAddress(cfg.morpho, `${cfg.id}.morpho`);
  const ids = cfg.members.map(m => m.marketId.toLowerCase());
  cfg.members.forEach((m, i) => requireBytes32(m.marketId, `${cfg.id}.members[${i}] (${m.label})`));
  if (new Set(ids).size !== 3) throw new Error(`${cfg.id}: member marketIds must be pairwise distinct`);
  // Mirror the composite's constructor guards.
  if (cfg.cap1 + cfg.cap2 >= WAD) {
    throw new Error(`${cfg.id}: cap1 + cap2 must be < 1e18 so member 0 always carries weight`);
  }
  if (cfg.minAssets <= 0n) throw new Error(`${cfg.id}: minAssets must be > 0`);
  if (cfg.minShares < MORPHO_VIRTUAL_SHARES) {
    throw new Error(`${cfg.id}: minShares must be ≥ VIRTUAL_SHARES (${MORPHO_VIRTUAL_SHARES})`);
  }
  // Mirror MorphoBaseRateBlendV1's ring-retention and keeper-liveness guards.
  if (cfg.twarWindowSec <= 0) throw new Error(`${cfg.id}: twarWindowSec must be > 0`);
  if (cfg.minSpacingSec <= 0) throw new Error(`${cfg.id}: minSpacingSec must be > 0`);
  if (cfg.minSpacingSec * (RING_BUFFER_SLOTS - 1) < cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: minSpacingSec (${cfg.minSpacingSec}s) too small — require × ${RING_BUFFER_SLOTS - 1} ≥ twarWindowSec (${cfg.twarWindowSec}s)`,
    );
  }
  if (cfg.minSpacingSec > 2 * cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: minSpacingSec (${cfg.minSpacingSec}s) exceeds maxLiveGapSecCap (${2 * cfg.twarWindowSec}s) — the constructor would revert InvalidSpacing`,
    );
  }
}

/**
 * Per-member preflight: IRM exists, matches the per-chain table, is past cold-start,
 * and all members share one loan token. Runs before any deploy so a mis-configured
 * member fails here, with its label, instead of inside a constructor revert.
 */
async function preflightMembers(provider: JsonRpcProvider, cfg: MorphoBlendStack, expectedIrm: string): Promise<void> {
  const morpho = new Contract(cfg.morpho, MORPHO_ABI, provider);
  let loanToken: string | undefined;
  for (const [i, member] of cfg.members.entries()) {
    const params = await morpho.idToMarketParams(member.marketId);
    if (!params.irm || params.irm === ZERO_ADDRESS) {
      throw new Error(
        `${cfg.id}: member ${i} (${member.label}) has no IRM — the base oracle constructor would revert MemberIrmZero`,
      );
    }
    if (params.irm.toLowerCase() !== expectedIrm.toLowerCase()) {
      throw new Error(
        `${cfg.id}: member ${i} (${member.label}) IRM ${params.irm} does not match the per-chain AdaptiveCurveIrm ${expectedIrm}`,
      );
    }
    if (!params.loanToken || params.loanToken === ZERO_ADDRESS) {
      throw new Error(`${cfg.id}: member ${i} (${member.label}) has no loanToken (market does not exist?)`);
    }
    if (loanToken === undefined) loanToken = params.loanToken.toLowerCase();
    else if (params.loanToken.toLowerCase() !== loanToken) {
      throw new Error(
        `${cfg.id}: member ${i} (${member.label}) loanToken ${params.loanToken} differs from member 0's — the composite constructor would revert MixedLoanTokens`,
      );
    }
    const irm = new Contract(params.irm, MORPHO_IRM_ABI, provider);
    const rateAtTarget: bigint = await irm.rateAtTarget(member.marketId);
    if (rateAtTarget <= 0n) {
      throw new Error(
        `${cfg.id}: member ${i} (${member.label}) rateAtTarget is ${rateAtTarget} — Morpho has never accrued this market ` +
          `(base oracle constructor would revert MemberIrmColdStart). Run a 1-wei supply→borrow→repay→withdraw cycle first.`,
      );
    }
  }
}

// ─── Seed computation ─────────────────────────────────────────────────────

type SeedObservation = { blockNumber: number; timestamp: number; rayIndex: bigint };

/**
 * Fresh-composite mode: backdate a synthetic composite observation to `seedBlock`.
 * `seed = RAY² / Σ wᵢ·(anchorᵢ·RAY/histᵢ)` where anchors and weights are the deployed
 * composite's OWN checkpoint (read back after deploy) and histᵢ is the member's borrow
 * index at the seed block. A sub-RAY per-member growth inside `SEED_GROWTH_DIP_TOLERANCE_RAY`
 * is share-ratio rounding drift and is floored at RAY (a sub-RAY term would push the seed
 * above the live composite and fail the constructor's `seed ≤ live` bound). A larger dip
 * means the member's ratio RESET inside the window: its real accrual is unobservable, a
 * backdated seed would understate the first window's spot rate, and the task aborts —
 * re-run with `--source` once the composite is one window old (exact archive read).
 */
async function synthesizeSeed(
  archive: JsonRpcProvider,
  cfg: MorphoBlendStack,
  compositeAddress: string,
  deployRunner: ContractRunner,
  seedBlock: { number: number; timestamp: number },
): Promise<SeedObservation> {
  // The composite's checkpoint is read from the DEPLOY network's provider (the archive
  // node may lag a block behind the just-mined deploy tx); member history comes from
  // the archive.
  const composite = new Contract(compositeAddress, COMPOSITE_ABI, deployRunner);

  let blendedGrowthRay = 0n;
  let weightSum = 0n;
  for (const [i, member] of cfg.members.entries()) {
    const state = await composite.memberState(i);
    const anchor = BigInt(state.storedIndex);
    const weight = BigInt(state.weightWad);
    weightSum += weight;
    if (weight === 0n) continue; // exiled members contribute no growth on-chain either
    const hist = await fetchHistoricalMorphoBorrowIndex(
      archive,
      {
        id: `${cfg.id}[${member.label}]`,
        morpho: cfg.morpho,
        marketId: member.marketId,
        minAssets: cfg.minAssets,
        minShares: cfg.minShares,
      },
      seedBlock.number,
    );
    let growthRay = (anchor * RAY) / hist;
    if (growthRay < RAY) {
      if (growthRay < RAY - SEED_GROWTH_DIP_TOLERANCE_RAY) {
        throw new Error(
          `${cfg.id}: member ${i} (${member.label}) borrow index at the seed block (${hist}) exceeds its deploy ` +
            `anchor (${anchor}) beyond rounding drift — its share ratio reset inside the window, so a backdated ` +
            `seed would understate the first window's spot rate. Re-run with --source ${compositeAddress} once ` +
            `the composite is one twarWindowSec old.`,
        );
      }
      growthRay = RAY;
    }
    console.log(`   member ${i} (${member.label}): weight=${weight} growth(seed→now)=${growthRay}`);
    blendedGrowthRay += (weight * growthRay) / WAD;
  }
  if (weightSum !== WAD) {
    throw new Error(`${cfg.id}: composite weights sum to ${weightSum}, expected exactly ${WAD} — aborting`);
  }

  const rayIndex = (RAY * RAY) / blendedGrowthRay;
  if (rayIndex <= 0n || rayIndex > RAY) {
    throw new Error(`${cfg.id}: synthesized seed ${rayIndex} outside (0, RAY] — aborting`);
  }
  return { blockNumber: seedBlock.number, timestamp: seedBlock.timestamp, rayIndex };
}

/**
 * Existing-composite mode: exact archive read of the composite itself at the seed block.
 */
async function readCompositeSeed(
  archive: JsonRpcProvider,
  cfg: MorphoBlendStack,
  compositeAddress: string,
  seedBlock: { number: number; timestamp: number },
): Promise<SeedObservation> {
  const composite = new Contract(compositeAddress, COMPOSITE_ABI, archive);
  let idx: bigint;
  let ok: boolean;
  try {
    [idx, ok] = await callWithRetry(`${cfg.id}: getCumulativeIndex at block ${seedBlock.number}`, () =>
      composite.getCumulativeIndex({ blockTag: seedBlock.number }),
    );
  } catch (err) {
    throw new Error(
      `${cfg.id}: composite ${compositeAddress} could not be read at seed block ${seedBlock.number} ` +
        `(${(err as Error).message}). It must be at least one twarWindowSec old — deploy fresh (omit --source) otherwise.`,
    );
  }
  if (!ok || idx <= 0n) {
    throw new Error(
      `${cfg.id}: composite read at seed block ${seedBlock.number} is invalid (idx=${idx}, ok=${ok}) — ` +
        `a member was unhealthy at that time. Poke the composite, wait, or pick another deploy time.`,
    );
  }
  return { blockNumber: seedBlock.number, timestamp: seedBlock.timestamp, rayIndex: idx };
}

/** Assert an existing composite matches the stack config before binding oracles to it. */
async function checkExistingComposite(
  provider: JsonRpcProvider,
  cfg: MorphoBlendStack,
  address: string,
): Promise<void> {
  const composite = new Contract(address, COMPOSITE_ABI, provider);
  const [morpho, id0, id1, id2, cap1, cap2, minAssets, minShares] = await Promise.all([
    composite.morpho(),
    composite.marketId0(),
    composite.marketId1(),
    composite.marketId2(),
    composite.cap1(),
    composite.cap2(),
    composite.minAssets(),
    composite.minShares(),
  ]);
  const mismatches: string[] = [];
  if (morpho.toLowerCase() !== cfg.morpho.toLowerCase()) mismatches.push(`morpho ${morpho}`);
  const want = cfg.members.map(m => m.marketId.toLowerCase());
  if (id0.toLowerCase() !== want[0]) mismatches.push(`marketId0 ${id0}`);
  if (id1.toLowerCase() !== want[1]) mismatches.push(`marketId1 ${id1}`);
  if (id2.toLowerCase() !== want[2]) mismatches.push(`marketId2 ${id2}`);
  if (BigInt(cap1) !== cfg.cap1) mismatches.push(`cap1 ${cap1}`);
  if (BigInt(cap2) !== cfg.cap2) mismatches.push(`cap2 ${cap2}`);
  if (BigInt(minAssets) !== cfg.minAssets) mismatches.push(`minAssets ${minAssets}`);
  if (BigInt(minShares) !== cfg.minShares) mismatches.push(`minShares ${minShares}`);
  if (mismatches.length > 0) {
    throw new Error(`${cfg.id}: --source ${address} does not match the stack config: ${mismatches.join(", ")}`);
  }
}

// ─── Per-stack deploy ─────────────────────────────────────────────────────

type StackResult = {
  id: string;
  composite: string;
  compositeReused: boolean;
  oracle: string;
  rawOracle: string;
  fixedWrapper: string;
  floatingWrapper: string;
  seedBlock: number;
  seedTimestamp: number;
  seedRayIndex: string;
};

async function deployStack(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  cfg: MorphoBlendStack,
  archive: JsonRpcProvider,
  expectedIrm: string,
  existingComposite: string | undefined,
): Promise<StackResult> {
  validateStack(cfg);

  const compositeName = `CumulativeIndexBorrowMorphoBlend_${cfg.id}`;
  const oracleName = `MorphoBaseRateBlendV1_${cfg.id}`;
  const rawOracleName = `RawMorphoBaseRateBlendV1_${cfg.id}`;
  const fixedWrapperName = `UpgradableTenorRateOracle_${cfg.id}_fixed`;
  const floatingWrapperName = `UpgradableTenorRateOracle_${cfg.id}_floating`;

  console.log(`\n══════════════════════════════════════════════════════════════════`);
  console.log(`🧱 Blend stack: ${cfg.id}`);
  console.log(`   members: ${cfg.members.map(m => m.label).join(" + ")}  caps: uncapped/${cfg.cap1}/${cfg.cap2}`);
  console.log(`   twarWindowSec=${cfg.twarWindowSec}  minSpacingSec=${cfg.minSpacingSec}`);

  // 1. Preflight all members (IRM binding, cold-start, loan-token homogeneity).
  await preflightMembers(archive, cfg, expectedIrm);
  console.log(`   members verified (IRM, rateAtTarget, shared loan token)`);

  // 2. Locate the seed block one window back (plus margin for deploy latency).
  const archiveLatest = await archive.getBlock("latest");
  if (!archiveLatest) throw new Error(`${cfg.id}: archive RPC latest block read failed`);
  const targetSeedTs = Number(archiveLatest.timestamp) - cfg.twarWindowSec - SEED_SAFETY_MARGIN_SEC;
  const seedBlock = await findBlockAtOrBefore(archive, targetSeedTs);

  // 3. Composite: reuse (verified) or deploy fresh.
  let compositeAddress: string;
  const compositeReused = existingComposite !== undefined;
  if (existingComposite !== undefined) {
    requireAddress(existingComposite, `${cfg.id} --source`);
    await checkExistingComposite(archive, cfg, existingComposite);
    compositeAddress = existingComposite;
    console.log(`   ♻️  reusing composite: ${compositeAddress}`);
  } else {
    const compositeDep = await hre.deployments.deploy(compositeName, {
      from: deployer,
      contract: "CumulativeIndexBorrowMorphoBlend",
      args: [
        cfg.morpho,
        cfg.members[0].marketId,
        cfg.members[1].marketId,
        cfg.members[2].marketId,
        cfg.minAssets,
        cfg.minShares,
        cfg.cap1,
        cfg.cap2,
        cfg.compositeDescription,
      ],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });
    compositeAddress = compositeDep.address;
    console.log(`   ✅ ${compositeName}: ${compositeAddress}`);
  }

  // 4. Seed observation for the base oracle.
  const seed = compositeReused
    ? await readCompositeSeed(archive, cfg, compositeAddress, seedBlock)
    : await synthesizeSeed(archive, cfg, compositeAddress, hre.ethers.provider, seedBlock);
  console.log(`   seed: block=${seed.blockNumber} ts=${seed.timestamp} rayIndex=${seed.rayIndex.toString()}`);

  // 5. MorphoBaseRateBlendV1 — derives morpho/member ids/IRMs from the composite.
  const oracleDep = await hre.deployments.deploy(oracleName, {
    from: deployer,
    contract: "MorphoBaseRateBlendV1",
    args: [
      compositeAddress,
      cfg.twarWindowSec,
      cfg.minSpacingSec,
      seed.timestamp,
      seed.rayIndex.toString(),
      cfg.description,
    ],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${oracleName}: ${oracleDep.address}`);

  // 5b. Un-bumped shared-ring twin for the BUY_FLOATING side (see RawMorphoBaseRateV1
  //     NatSpec for the H-02 rationale — only the compounded parent is ever poked).
  const rawOracleDep = await hre.deployments.deploy(rawOracleName, {
    from: deployer,
    contract: "RawMorphoBaseRateBlendV1",
    args: [oracleDep.address],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${rawOracleName}: ${rawOracleDep.address}`);

  // 6. Per-side wrappers — same shape as the single-market Morpho task.
  const fixedWrapperDep = await hre.deployments.deploy(fixedWrapperName, {
    from: deployer,
    contract: "UpgradableTenorRateOracle",
    args: [WRAPPER_DEFAULT_TENOR_SEC, RATE_CONVENTION_CUMULATIVE, oracleDep.address, deployer],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${fixedWrapperName}: ${fixedWrapperDep.address}`);

  const floatingWrapperDep = await hre.deployments.deploy(floatingWrapperName, {
    from: deployer,
    contract: "UpgradableTenorRateOracle",
    args: [WRAPPER_DEFAULT_TENOR_SEC, RATE_CONVENTION_CUMULATIVE, rawOracleDep.address, deployer],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${floatingWrapperName}: ${floatingWrapperDep.address}`);

  return {
    id: cfg.id,
    composite: compositeAddress,
    compositeReused,
    oracle: oracleDep.address,
    rawOracle: rawOracleDep.address,
    fixedWrapper: fixedWrapperDep.address,
    floatingWrapper: floatingWrapperDep.address,
    seedBlock: seed.blockNumber,
    seedTimestamp: seed.timestamp,
    seedRayIndex: seed.rayIndex.toString(),
  };
}

// ─── Task entry ───────────────────────────────────────────────────────────

task(
  "deployMorphoBaseRateBlendV1",
  "Deploy the 3-market Morpho blend stack (composite + bumped/raw blend oracles + per-side wrappers). The composite is the market's referenceRateOracle; the wrappers are its fixed/floatingBaseSwapRateOracle.",
)
  .addOptionalParam("id", "Deploy only the stack with this id.", undefined, types.string)
  .addOptionalParam(
    "source",
    "Reuse an existing CumulativeIndexBorrowMorphoBlend (must match the stack config and be ≥ one twarWindowSec old) instead of deploying a fresh one.",
    undefined,
    types.string,
  )
  .addOptionalParam(
    "archiveRpc",
    "Override the archive RPC URL. Defaults to the env var ARCHIVE_RPC_URL_<CHAIN>.",
    undefined,
    types.string,
  )
  .setAction(async (taskArgs, hre) => {
    const { deployer } = await hre.getNamedAccounts();

    // From the RPC, like the other deploy tasks: the public network configs don't set chainId.
    const chainId = Number(await hre.getChainId());

    const stacks = STACKS[chainId];
    if (!stacks || stacks.length === 0) {
      throw new Error(
        `No Morpho blend stacks configured for chain ${chainId}. Edit STACKS in tasks/deployMorphoBaseRateBlendV1.ts.`,
      );
    }
    const targets = taskArgs.id ? stacks.filter(s => s.id === taskArgs.id) : stacks;
    if (targets.length === 0) {
      throw new Error(`--id ${taskArgs.id} did not match any configured stack on chain ${chainId}.`);
    }
    if (taskArgs.source && targets.length > 1) {
      throw new Error(`--source applies to a single stack; pass --id to select one.`);
    }

    const expectedIrm = MorphoAdaptiveCurveIRM[chainId];
    if (!expectedIrm) throw new Error(`No MorphoAdaptiveCurveIRM configured for chain ${chainId}.`);

    const envName =
      chainId === chains.base.id
        ? "ARCHIVE_RPC_URL_BASE"
        : chainId === chains.mainnet.id
          ? "ARCHIVE_RPC_URL_MAINNET"
          : `ARCHIVE_RPC_URL_${chainId}`;
    const archiveUrl = taskArgs.archiveRpc || process.env[envName];
    if (!archiveUrl) {
      throw new Error(
        `Archive RPC URL required: set ${envName} env var or pass --archive-rpc. ` +
          `The seed observation is read one twarWindowSec in the past.`,
      );
    }
    const archive = new JsonRpcProvider(archiveUrl);

    const archiveChainId = (await archive.getNetwork()).chainId;
    if (archiveChainId !== BigInt(chainId)) {
      throw new Error(
        `Archive RPC chain mismatch: deploying to chain ${chainId} but the archive RPC reports chain ${archiveChainId}. Check ${envName} / --archive-rpc.`,
      );
    }

    console.log(`\nDeploying Morpho blend stacks on chain ${chainId} from deployer ${deployer}`);
    // Never print the URL: providers put the API key in its path.
    console.log(`Archive RPC: from ${taskArgs.archiveRpc ? "--archive-rpc" : envName}`);

    const results: StackResult[] = [];
    for (const cfg of targets) {
      results.push(await deployStack(hre, deployer, cfg, archive, expectedIrm, taskArgs.source));
    }

    console.log(`\n══════════════════════════════════════════════════════════════════`);
    console.log(`✅ Deployed ${results.length} Morpho blend stack(s):`);
    for (const r of results) {
      console.log(`   ${r.id}`);
      console.log(`     composite   (referenceRateOracle${r.compositeReused ? ", reused" : ""}):    ${r.composite}`);
      console.log(`     oracle      (fixed downstream, bumped):     ${r.oracle}`);
      console.log(`     rawOracle   (floating downstream, raw):     ${r.rawOracle}`);
      console.log(`     fixedWrapper    (fixedBaseSwapRateOracle):    ${r.fixedWrapper}`);
      console.log(`     floatingWrapper (floatingBaseSwapRateOracle): ${r.floatingWrapper}`);
      console.log(`     seed:   block=${r.seedBlock} ts=${r.seedTimestamp} rayIndex=${r.seedRayIndex}`);
    }
    console.log(
      `\nReminders:\n` +
        `  • Wrapper owner is currently ${deployer}; transfer to the governance multisig before launch.\n` +
        `  • Wire the COMPOSITE (raw, never wrapper-fronted) as the market's referenceRateOracle so\n` +
        `    both legs price off the same benchmark.\n` +
        `  • Keepers should poke the composite alongside the blend base oracle so member weights\n` +
        `    re-sample on the same cadence (a below-floor member reads at growth 1 until exiled).`,
    );
  });
