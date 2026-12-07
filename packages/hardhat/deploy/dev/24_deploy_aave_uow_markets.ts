import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { AaveV3Base } from "@bgd-labs/aave-address-book";
import * as chains from "wagmi/chains";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { MorphoBlueContract, MorphoAdaptiveCurveIRM, MorphoBaseMarketIds } from "./04_deploy_pool_rate_oracles";

// Audit L-08 wrapper profiles: base-rate tenor wrappers serve Cumulative markets
// (reject/invalidate negative downstream rates); risk-premium rate wrappers front a
// slot whose consumers reject negative premiums (E612), so they are sign-gated too.
const RATE_CONVENTION_CUMULATIVE = 0;
const REQUIRE_NON_NEGATIVE_PREMIUM = true;

/**
 * Deploys 6 paired markets (12 markets total) over a Cumulative-Index Aave USDC
 * reference rate, fronted by per-market Upgradable Oracle Wrappers (UOWs) for
 * both the base rate and risk premium slots.
 *
 * Topology (all markets share the same reference rate + swap token):
 *   - referenceRateOracle (direct — POLICY, audit finding: never wrapper-fronted) : CumulativeIndexBorrowAave  (Aave V3 USDC borrow index, RAY)
 *   - baseSwapRateOracle  (per-market, per-side UOW):
 *         BUY_FIXED    → UpgradableTenorRateOracle → IndexBaseRateV1     (bumped;    M1-M4, M6)
 *                                                  → AaveUtilBaseRateV1  (M5)
 *         BUY_FLOATING → UpgradableTenorRateOracle → RawIndexBaseRateV1  (un-bumped; M1-M4, M6)
 *                                                  → AaveUtilBaseRateV1  (M5, no raw twin)
 *   - riskPremiumOracle   (per-market, per-side UOW): UpgradableRateOracle → StaticRiskPremiumOracle (1%)
 *
 * The floating side uses the un-bumped RawIndexBaseRateV1 so the buyer — who RECEIVES the
 * fixed leg — is never paid a rate the sub-exponentially-compounding Aave borrow index cannot
 * realize; the bumped IndexBaseRateV1 stays on the fixed side (buyer PAYS → pool-safe upper
 * bound). See RawIndexBaseRateV1 NatSpec. The util-kind market (M5) has no raw twin, so both
 * sides share the util base rate — unchanged behavior.
 *
 * Hardhat forks Base mainnet by default (see hardhat.config.ts); set
 * MAINNET_FORKING_ENABLED=true to enable. Without forking, the Aave reads will
 * revert and oracle bootstrap / market creation will fail.
 *
 * Oracle bootstrap: IndexBaseRateV1 is seeded at construction (a historical
 * (timestamp, rayIndex) pair at `now − twarWindowSec`) so it is valid from block
 * 0 — no dead zone, no mandatory first poke. Its N=8 ring + `maxLiveGapSec`
 * tolerance also survive irregular poking, unlike the 2-snapshot AaveIndexBaseRateV1
 * it replaces. AaveUtilBaseRateV1 (M5) still bootstraps to prev == curr and needs
 * one `poke()` ≥ twarWindowSec before createMarket's `getRateByTenor` probe (E603).
 * On hardhat we evm_increaseTime by 12h and poke both; on real Base that's a keeper's job.
 */

type BaseRateKind = "index" | "util";

type MarketSpec = {
  name: string; // human-readable suffix (e.g. "8h", "30d_util")
  swapTermSeconds: number;
  baseRateKind: BaseRateKind;
  /** Overrides the shared `earlyExitAllowed` below. 1d markets run with early exit off. */
  earlyExitAllowed?: boolean;
};

const MARKET_SPECS: MarketSpec[] = [
  { name: "8h", swapTermSeconds: 8 * 60 * 60, baseRateKind: "index" }, // M1
  { name: "1d", swapTermSeconds: 1 * 24 * 60 * 60, baseRateKind: "index", earlyExitAllowed: false }, // M2
  { name: "7d", swapTermSeconds: 7 * 24 * 60 * 60, baseRateKind: "index" }, // M3
  { name: "30d_index", swapTermSeconds: 30 * 24 * 60 * 60, baseRateKind: "index" }, // M4
  // M5 (30d_util) removed: it shared AaveUtilBaseRateV1 across both slots, which the
  // market-creation quote-semantics gate now rejects — the fixed slot requires a
  // compounded-equivalent attestation (E613) the util oracle does not make. The util
  // oracle is legacy/dev-only; re-add a spec only with a compliant per-side pairing.
  { name: "90d", swapTermSeconds: 90 * 24 * 60 * 60, baseRateKind: "index" }, // M6
];

const TWAR_WINDOW_SEC = 12 * 60 * 60; // 12h
const MIN_POKE_INTERVAL_SEC = 12 * 60 * 60; // 12h — AaveUtilBaseRateV1 (must be >= TWAR window)
// IndexBaseRateV1 ring spacing. Must satisfy MIN_SPACING_SEC * (N-1=7) >= TWAR_WINDOW_SEC.
// Set equal to the window: 7 stored anchors retain ~84h of history, and the seed plus the
// first anchor alone keep reads valid for ~24h with no further pokes.
const MIN_SPACING_SEC = 12 * 60 * 60; // 12h
// Left-anchor freshness gate written after the oracle deploys. The constructor leaves it
// at `twarWindowSec` (12h), which here is exactly MIN_SPACING_SEC — and `poke()` refuses to
// advance a new ring slot before MIN_SPACING_SEC has elapsed, so the left anchor ages a full
// spacing period between advances and the gate expires at the very moment the next poke
// becomes legal. Any keeper lag then leaves reads isValid=false, i.e. a gap in the rate.
// 24h is `maxLiveGapSecCap = 2 × twarWindowSec`, giving a full spacing period of headroom.
const MAX_LIVE_GAP_SEC = 24 * 60 * 60; // 24h

// ── Morpho-side bootstrap constants ───────────────────────────────────────
// MorphoBaseRateV1's constructor requires seedTimestamp ≤ block.timestamp − W,
// so the local-fork bootstrap captures the live Morpho borrow index BEFORE the
// 24h warp and uses (pre-warp ts, pre-warp index) as the seed.
const MORPHO_TWAR_WINDOW_SEC = 24 * 60 * 60; // 24h
const MORPHO_MIN_POKE_INTERVAL_SEC = 4 * 60 * 60; // 4h — satisfies 7*4h ≥ 24h ring-retention guard

// ── Morpho per-market createMarket params ─────────────────────────────────
// Shared across all Morpho markets (differ from the Aave shared values above):
//   earlyExitFee          25%         (vs Aave 50%)
//   liquidationIncentive  2%          (vs Aave 0.5%)
//   minCollateral         5 USDC      (vs Aave 1 atom)
// The remaining shared params (utilFeeSlope, kinkUtilization, maxKinkFee,
// earlyExitAllowed, lpWhitelistEnabled, rateConvention) match the Aave block
// and are reused from those constants below.
//
// Per-tenor params (leverageMultiplier, numBuckets, bucketInterval) vary by
// market and live on MORPHO_MARKET_SPECS rather than being formula-derived,
// to match the explicit deployment plan.

type MorphoMarketSpec = {
  name: string;
  swapTermSeconds: number;
  /** WAD-scaled leverage multiplier (e.g. 3_500_000_000_000_000_000n = 3.5x). */
  leverageMultiplier: bigint;
  /** Explicit bucket count — sized with the interval to satisfy E705/E729. */
  numBuckets: number;
  /** Explicit bucket interval in seconds. */
  bucketIntervalSeconds: number;
  /**
   * True if the tenor sits outside the spec's empirically validated range
   * (7d–90d). The oracle quotes the tenor regardless — w(T) is a smooth
   * function — but the documented ME / RMSE bias profile does not extend
   * here. Logged at deploy so the validation gap is on the record.
   */
  outsideValidatedRange?: boolean;
};

// Intervals sized to the E729 occupancy ceiling: interval * MAX_ACTIVE_WINDOWS (7) >= swapTerm,
// numBuckets covering E705 (numBuckets * interval >= swapTerm + interval).
const MORPHO_MARKET_SPECS: MorphoMarketSpec[] = [
  {
    name: "morpho_30d",
    swapTermSeconds: 30 * 24 * 60 * 60, // 2,592,000
    leverageMultiplier: 3_500_000_000_000_000_000n, // 3.5x
    numBuckets: 7,
    bucketIntervalSeconds: 5 * 24 * 60 * 60, // 5d (5d * 7 = 35d >= 30d)
  },
  {
    name: "morpho_60d",
    swapTermSeconds: 60 * 24 * 60 * 60, // 5,184,000
    leverageMultiplier: 2_500_000_000_000_000_000n, // 2.5x
    numBuckets: 8,
    bucketIntervalSeconds: 9 * 24 * 60 * 60, // 9d (9d * 7 = 63d >= 60d)
  },
  {
    name: "morpho_90d",
    swapTermSeconds: 90 * 24 * 60 * 60, // 7,776,000
    leverageMultiplier: 2_000_000_000_000_000_000n, // 2.0x
    numBuckets: 8,
    bucketIntervalSeconds: 13 * 24 * 60 * 60, // 13d (13d * 7 = 91d >= 90d)
  },
  {
    // 120d is outside the spec's validated tenor range; params extrapolate
    // the 90d pattern and continue the leverage downstep.
    // Override at the call site if a different shape is preferred.
    name: "morpho_120d",
    swapTermSeconds: 120 * 24 * 60 * 60, // 10,368,000
    leverageMultiplier: 1_500_000_000_000_000_000n, // 1.5x (extrapolated)
    numBuckets: 8,
    bucketIntervalSeconds: 18 * 24 * 60 * 60, // 18d (18d * 7 = 126d >= 120d)
  },
];

const MORPHO_EARLY_EXIT_FEE = 250_000_000_000_000_000n; // 25% in WAD
const MORPHO_LIQUIDATION_INCENTIVE = 20_000_000_000_000_000n; // 2% in WAD
const MORPHO_MIN_COLLATERAL = 5_000_000n; // 5 USDC (6-decimal token)

const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

const USDCContract: { [key: number]: `0x${string}` } = {
  [chains.base.id]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

const deployAaveUowMarkets: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;
  const networkName = hre.network.name;
  const chainId = Number(await hre.getChainId());
  console.log(`🔍 Aave UOW markets: chainId=${chainId} network=${networkName}`);

  // ── Network gating ────────────────────────────────────────────────────────
  // Use Base addresses for hardhat/localhost (assumes Base mainnet fork) and
  // the public Base network. Skip everything else.
  //
  // On a local hardhat/localhost node the Aave reads only resolve when the node
  // is actually forking Base — without the fork, AaveV3Base.POOL has no code and
  // the seed read / IndexBaseRateV1 constructor probe (`source.getCumulativeIndex()`)
  // reverts with `SourceInvalid()`. CI runs hardhat without the fork, so gate
  // explicitly on MAINNET_FORKING_ENABLED instead of just the network name.
  const isLocalNode = networkName === "hardhat" || networkName === "localhost";
  const isForkingEnabled = process.env.MAINNET_FORKING_ENABLED === "true";
  const isLocalFork = isLocalNode && isForkingEnabled;
  const isBase = chainId === chains.base.id;
  if (!isLocalFork && !isBase) {
    const reason = isLocalNode
      ? "MAINNET_FORKING_ENABLED is not 'true' (Aave reads need a Base fork)"
      : `not configured for network '${networkName}'`;
    console.log(`Skipping AaveUowMarkets: ${reason}.`);
    return;
  }

  const aavePool = AaveV3Base.POOL;
  const aaveDataProvider = AaveV3Base.AAVE_PROTOCOL_DATA_PROVIDER;

  // ── Resolve swap token ────────────────────────────────────────────────────
  // On hardhat we use the mintable MockERC20 ("kUSD") deployed by 01a so the
  // deployer wallet has tokens to fund LPs and trade with. The Aave reference
  // rate still reads real Base USDC borrow state from the fork.
  let swapToken: string;
  let usingMockSwapToken = false;
  if (isLocalFork) {
    const mockUSDC = await get("MockERC20");
    swapToken = mockUSDC.address;
    usingMockSwapToken = true;
    console.log(`✅ Swap token: MockERC20 (kUSD) at ${swapToken}`);
  } else {
    swapToken = USDCContract[chainId];
    console.log(`✅ Swap token: native USDC at ${swapToken}`);
  }

  // The Aave reserve we read is always real Base USDC, regardless of swapToken.
  const aaveAsset = USDCContract[chains.base.id];

  // ── UOW owner ─────────────────────────────────────────────────────────────
  const envOwner = process.env.WRAPPER_OWNER_ADDRESS ?? "";
  let owner: string;
  if (isBase) {
    if (!envOwner || !isAddress(envOwner)) {
      throw new Error(
        `WRAPPER_OWNER_ADDRESS env var must be set to the governance address for network '${networkName}'`,
      );
    }
    owner = envOwner;
  } else {
    owner = envOwner && isAddress(envOwner) ? envOwner : deployer;
  }
  console.log(`🔑 UOW owner: ${owner}${owner === deployer ? " (deployer)" : ""}`);

  // ── Shared oracles ────────────────────────────────────────────────────────
  console.log("🚀 Deploying shared oracles…");

  const cumulativeIndex = await deploy("CumulativeIndexBorrowAave_aave_usdc", {
    from: deployer,
    contract: "CumulativeIndexBorrowAave",
    args: [aavePool, aaveAsset, "Aave V3 Base USDC variable borrow index"],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`✅ CumulativeIndexBorrowAave: ${cumulativeIndex.address}`);

  // Aave IRM floor adapter (R0 = base variable borrow rate), in WAD. Pluggable
  // `IBaseRateMinimum` for IndexBaseRateV1 — replaces the old (dataProvider, asset)
  // constructor args of AaveIndexBaseRateV1. Reads through Aave on every call, so
  // governance IRM changes propagate automatically; fail-soft (never reverts reads).
  const aaveBaseRateMinimum = await deploy("AaveBaseBorrowRateMinimum_aave_usdc", {
    from: deployer,
    contract: "AaveBaseBorrowRateMinimum",
    args: [aaveDataProvider, aaveAsset],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`✅ AaveBaseBorrowRateMinimum: ${aaveBaseRateMinimum.address}`);

  // IndexBaseRateV1 requires a mandatory historical seed: a (timestamp, rayIndex)
  // pair at or before `now − twarWindowSec`, written into ring slot 0. This makes
  // the oracle valid from block 0 (no dead zone) and, together with the N=8 ring +
  // maxLiveGapSec tolerance, removes the near-perfect poke schedule that the old
  // 2-snapshot AaveIndexBaseRateV1 demanded. We seed the boundary timestamp with the
  // current live index — initial TWAR ≈ 0, floored up to Aave R0 by the minimum
  // adapter until real history accrues. seedRayIndex must be ≤ the live index the
  // constructor re-reads; since the Aave borrow index is monotonic, reading it now
  // and passing it as the seed is always ≤ the constructor's re-read.
  const cumulativeIndexContract = await hre.ethers.getContractAt("CumulativeIndexBorrowAave", cumulativeIndex.address);
  const [liveIdx, liveIdxOk] = await cumulativeIndexContract.getCumulativeIndex();
  if (!liveIdxOk) {
    throw new Error("CumulativeIndexBorrowAave returned isValid=false; cannot seed IndexBaseRateV1");
  }
  const latestBlock = await hre.ethers.provider.getBlock("latest");
  if (!latestBlock) throw new Error("Could not read latest block for IndexBaseRateV1 seed timestamp");
  const seedTimestamp = BigInt(latestBlock.timestamp) - BigInt(TWAR_WINDOW_SEC);
  const seedRayIndex = liveIdx; // RAY (1e27); > 0 and ≤ the constructor's live re-read

  const indexBaseRate = await deploy("IndexBaseRateV1_aave_usdc", {
    from: deployer,
    contract: "IndexBaseRateV1",
    args: [
      cumulativeIndex.address,
      aaveBaseRateMinimum.address, // IBaseRateMinimum floor (Aave R0)
      TWAR_WINDOW_SEC,
      MIN_SPACING_SEC,
      seedTimestamp,
      seedRayIndex,
      "Aave V3 Base USDC index-TWAR base rate",
    ],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`✅ IndexBaseRateV1: ${indexBaseRate.address}`);

  // Widen the freshness gate off its constructor default — see MAX_LIVE_GAP_SEC. Idempotent:
  // no transaction when a reused deployment already carries the value, and a no-op warning
  // rather than a revert if the oracle has already been handed to another owner.
  const indexBaseRateAdmin = await hre.ethers.getContractAt("IndexBaseRateV1", indexBaseRate.address);
  const indexMaxLiveGap = Number(await indexBaseRateAdmin.maxLiveGapSec());
  if (indexMaxLiveGap !== MAX_LIVE_GAP_SEC) {
    const indexOwner = await indexBaseRateAdmin.owner();
    if (indexOwner.toLowerCase() === deployer.toLowerCase()) {
      await (await indexBaseRateAdmin.setMaxLiveGapSec(MAX_LIVE_GAP_SEC)).wait();
      console.log(`✅ IndexBaseRateV1.maxLiveGapSec: ${indexMaxLiveGap}s → ${MAX_LIVE_GAP_SEC}s`);
    } else {
      console.log(
        `⚠️  IndexBaseRateV1.maxLiveGapSec is ${indexMaxLiveGap}s, want ${MAX_LIVE_GAP_SEC}s, ` +
          `but the owner is ${indexOwner} — call setMaxLiveGapSec(${MAX_LIVE_GAP_SEC}) from the owner.`,
      );
    }
  }

  // Un-bumped twin of IndexBaseRateV1 over the SAME cumulative source and floor. Quotes the
  // raw trailing-TWAR rate `r` (no exact-exponential tenor bump), so a BUY_FLOATING market's
  // fixed leg never exceeds the growth the sub-exponentially-compounding Aave borrow index can
  // realize. Wired as the floating-side base rate downstream; the bumped IndexBaseRateV1 above
  // stays on the fixed side. Same seed inputs are valid: the Aave borrow index is monotonic, so
  // the seedRayIndex read before both deploys is still ≤ this constructor's live re-read.
  // Un-bumped floating-side twin: a shared-ring VIEW over the bumped IndexBaseRateV1 above. It holds
  // no ring/source/poke of its own — it reads the parent's `realizedTwar()` — so the fixed (bumped)
  // and floating (raw) quotes are two transforms of ONE snapshot and can never invert (H-02). The
  // parent is the only oracle poked; createMarket enforces the shared ring (E615).
  const rawIndexBaseRate = await deploy("RawIndexBaseRateV1_aave_usdc", {
    from: deployer,
    contract: "RawIndexBaseRateV1",
    args: [indexBaseRate.address],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`✅ RawIndexBaseRateV1: ${rawIndexBaseRate.address}`);

  const aaveUtilBaseRate = await deploy("AaveUtilBaseRateV1_aave_usdc", {
    from: deployer,
    contract: "AaveUtilBaseRateV1",
    args: [
      aaveDataProvider,
      aaveAsset,
      TWAR_WINDOW_SEC,
      MIN_POKE_INTERVAL_SEC,
      "Aave V3 Base USDC util-TWAR base rate",
    ],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`✅ AaveUtilBaseRateV1: ${aaveUtilBaseRate.address}`);

  const riskPremiumValue = hre.ethers.parseUnits("0.01", 18); // 1% in WAD
  const staticRiskPremium = await deploy("StaticRiskPremiumOracle_1pct", {
    from: deployer,
    contract: "StaticRiskPremiumOracle",
    args: [riskPremiumValue, 18, "Static 1% risk premium"],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`✅ StaticRiskPremiumOracle: ${staticRiskPremium.address}`);

  // ── Morpho shared oracles (cumulativeIndex + pre-warp seed read) ─────────
  // The MorphoBaseRateV1 constructor requires a seed observation older than
  // its 24h window. On the local fork we capture the live Morpho borrow index
  // BEFORE the time warp below, so (saved ts, saved index) becomes a valid
  // historical seed once we warp ≥ 24h and deploy the oracle.
  //
  // On real Base this script can't fabricate history; use the standalone
  // `deployMorphoBaseRateV1` Hardhat task (archive RPC seed) instead. The
  // Morpho block below is gated to isLocalFork for this reason.
  let cumulativeIndexBorrowMorphoAddr: string | undefined;
  let morphoSeedTimestamp: number | undefined;
  let morphoSeedRayIndex: bigint | undefined;
  let morphoIrmAddr: string | undefined;
  const morphoBlueAddr = MorphoBlueContract[chains.base.id];
  const morphoMarketId = MorphoBaseMarketIds.CBBTC;
  const morphoIrmExpected = MorphoAdaptiveCurveIRM[chains.base.id];

  if (isLocalFork) {
    console.log("🚀 Deploying CumulativeIndexBorrowMorpho (cbBTC/USDC)…");
    const cumulativeIndexMorpho = await deploy("CumulativeIndexBorrowMorpho_morpho_usdc_cbbtc_borrow", {
      from: deployer,
      contract: "CumulativeIndexBorrowMorpho",
      // L-10 exposure floors: 1 whole USDC (6-decimals loan token) of borrow assets and the
      // matching share amount (× 1e6 Morpho VIRTUAL_SHARES). Below these the adapter fails closed.
      args: [morphoBlueAddr, morphoMarketId, 10n ** 6n, 10n ** 12n, "Morpho Blue cbBTC/USDC borrow index"],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });
    cumulativeIndexBorrowMorphoAddr = cumulativeIndexMorpho.address;
    console.log(`✅ CumulativeIndexBorrowMorpho: ${cumulativeIndexMorpho.address}`);

    // Snapshot the live borrow index + current block timestamp BEFORE the warp.
    // The MorphoBaseRateV1 constructor will treat this pair as the seed
    // observation; after the warp, the seedTimestamp is exactly 24h+1 old.
    const sourceContract = await hre.ethers.getContractAt("CumulativeIndexBorrowMorpho", cumulativeIndexMorpho.address);
    const [preWarpIdx, preWarpOk] = await sourceContract.getCumulativeIndex();
    if (!preWarpOk) {
      throw new Error(
        "CumulativeIndexBorrowMorpho.getCumulativeIndex() returned isValid=false at fork " +
          "head — confirm MAINNET_FORKING_ENABLED=true and that the Morpho cbBTC market exists.",
      );
    }
    const preWarpBlock = await hre.ethers.provider.getBlock("latest");
    if (!preWarpBlock) throw new Error("Failed to read pre-warp block on local fork");
    morphoSeedTimestamp = preWarpBlock.timestamp;
    morphoSeedRayIndex = BigInt(preWarpIdx.toString());
    console.log(
      `📌 Morpho seed: block=${preWarpBlock.number} ts=${morphoSeedTimestamp} rayIndex=${morphoSeedRayIndex.toString()}`,
    );

    // Resolve and sanity-check the IRM Morpho has bound to this market against
    // the per-chain table — same check the MorphoBaseRateV1 constructor runs.
    const morphoBlue = await hre.ethers.getContractAt(
      [
        "function idToMarketParams(bytes32) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
      ],
      morphoBlueAddr,
    );
    const params = await morphoBlue.idToMarketParams(morphoMarketId);
    const irmFromMarket: string = params.irm;
    if (irmFromMarket.toLowerCase() !== morphoIrmExpected.toLowerCase()) {
      throw new Error(
        `Morpho IRM mismatch: chain table says ${morphoIrmExpected}, market binding says ${irmFromMarket}`,
      );
    }
    morphoIrmAddr = irmFromMarket;
    console.log(`✅ Morpho IRM: ${morphoIrmAddr}`);
  }

  // ── Bootstrap base rate oracles on fork ──────────────────────────────────
  // AaveUtilBaseRateV1 (M5) bootstraps to prev == curr in its constructor and
  // returns isValid=false until a poke ≥ TWAR_WINDOW_SEC after construction, so
  // it must be poked before createMarket — SwapCore._initializeMarket probes
  // baseSwapRateOracle.getRateByTenor and reverts E603 on invalid.
  // IndexBaseRateV1 is already valid from its constructor seed; we still advance
  // time and poke it once to lay a fresh ring anchor at the new head, extending
  // its no-poke validity past the local-test session. Skipped on real Base —
  // that's a keeper's job there.
  //
  // The Morpho oracle also needs ≥ 24h between its seed observation and the
  // constructor call. That total warp is staged in two 12h hops with pokes in between:
  // the mid-warp poke lays a fresh anchor so the 12h Aave oracles' left anchor stays
  // comfortably inside MAX_LIVE_GAP_SEC of the TWAR boundary, instead of riding the
  // edge of the gate and failing createMarket with E603 on an invalid read.
  if (isLocalFork) {
    const indexOracle = await hre.ethers.getContractAt("IndexBaseRateV1", indexBaseRate.address);
    // RawIndexBaseRateV1 is now a shared-ring VIEW over IndexBaseRateV1 (no ring of its own, no
    // poke) — poking the parent lays the anchor that feeds both the fixed and floating sides.
    const utilOracle = await hre.ethers.getContractAt("AaveUtilBaseRateV1", aaveUtilBaseRate.address);

    const pokeAaveOracles = async () => {
      await (await indexOracle.poke()).wait();
      console.log("  ✅ Poked IndexBaseRateV1 (fresh ring anchor; feeds RawIndexBaseRateV1 view)");
      await (await utilOracle.poke()).wait();
      console.log("  ✅ Poked AaveUtilBaseRateV1");
    };

    const firstHopSec = TWAR_WINDOW_SEC + 1;
    const secondHopSec = MORPHO_TWAR_WINDOW_SEC - TWAR_WINDOW_SEC; // 24h+1 total
    console.log(`⏩ Advancing time ${firstHopSec}s and poking Aave base rate oracles…`);
    await hre.network.provider.send("evm_increaseTime", [firstHopSec]);
    await hre.network.provider.send("evm_mine", []);
    await pokeAaveOracles();

    console.log(`⏩ Advancing time ${secondHopSec}s more (Morpho seed gap) and re-poking…`);
    await hre.network.provider.send("evm_increaseTime", [secondHopSec]);
    await hre.network.provider.send("evm_mine", []);
    await pokeAaveOracles();
  }

  // ── Morpho baseRate oracle (deploy after warp) ───────────────────────────
  // Now that ≥ 24h has elapsed since the seed snapshot, MorphoBaseRateV1's
  // constructor will accept (morphoSeedTimestamp, morphoSeedRayIndex) as a
  // valid historical seed. The live read in the constructor will be ≥ seed.
  let morphoBaseRateAddr: string | undefined;
  let rawMorphoBaseRateAddr: string | undefined;
  if (isLocalFork) {
    if (
      cumulativeIndexBorrowMorphoAddr === undefined ||
      morphoSeedTimestamp === undefined ||
      morphoSeedRayIndex === undefined ||
      morphoIrmAddr === undefined
    ) {
      throw new Error("Morpho bootstrap state missing — internal logic error");
    }
    const morphoBaseRate = await deploy("MorphoBaseRateV1_morpho_usdc_cbbtc_borrow", {
      from: deployer,
      contract: "MorphoBaseRateV1",
      args: [
        cumulativeIndexBorrowMorphoAddr,
        morphoBlueAddr,
        morphoIrmAddr,
        morphoMarketId,
        MORPHO_TWAR_WINDOW_SEC,
        MORPHO_MIN_POKE_INTERVAL_SEC,
        morphoSeedTimestamp,
        morphoSeedRayIndex.toString(),
        "Morpho cbBTC/USDC borrow baseRate v1 (24h spot + IRM target blend)",
      ],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });
    morphoBaseRateAddr = morphoBaseRate.address;
    console.log(`✅ MorphoBaseRateV1: ${morphoBaseRate.address}`);

    // Same freshness gate as the Aave stack above. The 24h Morpho window already
    // constructs at MAX_LIVE_GAP_SEC, so this is normally a no-op read — it keeps the
    // gate pinned if MORPHO_TWAR_WINDOW_SEC ever moves.
    const morphoBaseRateAdmin = await hre.ethers.getContractAt("MorphoBaseRateV1", morphoBaseRate.address);
    const morphoMaxLiveGap = Number(await morphoBaseRateAdmin.maxLiveGapSec());
    if (morphoMaxLiveGap !== MAX_LIVE_GAP_SEC) {
      const morphoOwner = await morphoBaseRateAdmin.owner();
      if (morphoOwner.toLowerCase() === deployer.toLowerCase()) {
        await (await morphoBaseRateAdmin.setMaxLiveGapSec(MAX_LIVE_GAP_SEC)).wait();
        console.log(`✅ MorphoBaseRateV1.maxLiveGapSec: ${morphoMaxLiveGap}s → ${MAX_LIVE_GAP_SEC}s`);
      } else {
        console.log(
          `⚠️  MorphoBaseRateV1.maxLiveGapSec is ${morphoMaxLiveGap}s, want ${MAX_LIVE_GAP_SEC}s, ` +
            `but the owner is ${morphoOwner} — call setMaxLiveGapSec(${MAX_LIVE_GAP_SEC}) from the owner.`,
        );
      }
    }

    // Un-bumped twin for the BUY_FLOATING side — same pipeline, quotes the CC rate
    // ln(1 + apy(T)) instead of the compounded-equivalent bump (see RawMorphoBaseRateV1
    // NatSpec; same fixed/floating split as the Aave block above).
    // Un-bumped floating-side twin: a shared-ring VIEW over the bumped MorphoBaseRateV1 above. It
    // reads the parent's `blendedCcForTenor()` (one ring, one snapshot) and drops only the final
    // compounding transform, so fixed and floating quotes cannot invert (H-02). Only the parent is
    // poked; createMarket enforces the shared ring (E615).
    const rawMorphoBaseRate = await deploy("RawMorphoBaseRateV1_morpho_usdc_cbbtc_borrow", {
      from: deployer,
      contract: "RawMorphoBaseRateV1",
      args: [morphoBaseRate.address],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });
    rawMorphoBaseRateAddr = rawMorphoBaseRate.address;
    console.log(`✅ RawMorphoBaseRateV1: ${rawMorphoBaseRate.address}`);
  }

  // ── Per-market UOWs ───────────────────────────────────────────────────────
  type MarketDeploy = MarketSpec & {
    fixedBaseRateUow: string;
    floatingBaseRateUow: string;
    fixedRiskPremiumUow: string;
    floatingRiskPremiumUow: string;
  };

  const marketDeploys: MarketDeploy[] = [];

  for (const spec of MARKET_SPECS) {
    console.log(`🚀 Deploying UOWs for market '${spec.name}'…`);

    // Fixed side keeps the bumped base rate; floating side uses the un-bumped (raw) base rate so
    // the buyer, not the LP, bears the compounding-model mismatch. The util-kind market has no
    // raw twin, so both sides share the util downstream (unchanged behavior).
    const fixedBaseDownstream = spec.baseRateKind === "util" ? aaveUtilBaseRate.address : indexBaseRate.address;
    const floatingBaseDownstream = spec.baseRateKind === "util" ? aaveUtilBaseRate.address : rawIndexBaseRate.address;

    const fixedBaseRateUow = await deploy(`UpgradableTenorRateOracle_aave_${spec.name}_fixed`, {
      from: deployer,
      contract: "UpgradableTenorRateOracle",
      args: [spec.swapTermSeconds, RATE_CONVENTION_CUMULATIVE, fixedBaseDownstream, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });

    const floatingBaseRateUow = await deploy(`UpgradableTenorRateOracle_aave_${spec.name}_floating`, {
      from: deployer,
      contract: "UpgradableTenorRateOracle",
      args: [spec.swapTermSeconds, RATE_CONVENTION_CUMULATIVE, floatingBaseDownstream, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });

    // Each market in the pair gets its own risk premium UOW so governance can
    // diverge fixed-side vs floating-side risk premiums later if needed.
    const fixedRiskPremiumUow = await deploy(`UpgradableRateOracle_riskpremium_${spec.name}_fixed`, {
      from: deployer,
      contract: "UpgradableRateOracle",
      args: [REQUIRE_NON_NEGATIVE_PREMIUM, staticRiskPremium.address, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });

    const floatingRiskPremiumUow = await deploy(`UpgradableRateOracle_riskpremium_${spec.name}_floating`, {
      from: deployer,
      contract: "UpgradableRateOracle",
      args: [REQUIRE_NON_NEGATIVE_PREMIUM, staticRiskPremium.address, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
    });

    marketDeploys.push({
      ...spec,
      fixedBaseRateUow: fixedBaseRateUow.address,
      floatingBaseRateUow: floatingBaseRateUow.address,
      fixedRiskPremiumUow: fixedRiskPremiumUow.address,
      floatingRiskPremiumUow: floatingRiskPremiumUow.address,
    });
  }

  // ── Market params (shared across all 6 pairs) ────────────────────────────
  const leverageMultiplier = hre.ethers.parseUnits("3", 18); // 3x
  const utilFeeSlopeWad = hre.ethers.parseUnits("0.01", 18); // 1% slope
  const kinkUtilization = hre.ethers.parseUnits("0.85", 18); // 85% kink
  const maxKinkFeeWad = hre.ethers.parseUnits("0.20", 18); // 20% cap above kink
  const earlyExitAllowed = true;
  const earlyExitFee = hre.ethers.parseUnits("0.5", 18); // 50%
  const liquidationIncentive = hre.ethers.parseUnits("0.005", 18); // 0.5%
  const lpWhitelistEnabled = false;
  const minCollateral = 1n; // 1 atom (matches existing deploy scripts)
  const rateConvention = 0; // Cumulative (CumulativeIndexBorrowAave returns RAY index)

  // ── Create markets ────────────────────────────────────────────────────────
  const SwapCoreContract = await hre.ethers.getContract<SwapCore>("SwapCore", deployer);

  // Fee acceptance bounds for createMarket: accept exactly the live Admin fee config,
  // valid for 1 hour — stale calldata cannot pay a fee activated after this read.
  const adminForFeeBounds = await hre.ethers.getContractAt("Admin", (await get("Admin")).address);
  const expectedFeeToken = await adminForFeeBounds.CREATE_MARKET_FEE_TOKEN();
  const maxFeeAmount = await adminForFeeBounds.CREATE_MARKET_FEE_AMOUNT();
  const feeDeadline = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
  const newlyCreatedMarketIds: string[] = [];

  // Pre-fund the deployer with kUSD and approve SwapCore. createMarket pulls a
  // 50-kUSD fee per call when Admin is configured with one (06_deploy_swap_core
  // sets this when MockERC20 is already deployed); the same allowance also
  // covers LP funding below.
  if (usingMockSwapToken) {
    const tokenContract = await hre.ethers.getContractAt("MockERC20", swapToken);
    const mintAmount = hre.ethers.parseUnits("10000000", 6); // 10M kUSD
    await (await tokenContract.mintOwner(deployer, mintAmount)).wait();
    console.log(`✅ Minted ${hre.ethers.formatUnits(mintAmount, 6)} kUSD to deployer (pre-create)`);

    const approveAmount = hre.ethers.parseUnits("1000000000", 6);
    await (await tokenContract.approve(SwapCoreContract.target, approveAmount)).wait();
    console.log("✅ Approved SwapCore for kUSD (covers create fee + LP funding)");
  }

  for (const m of marketDeploys) {
    const termHours = m.swapTermSeconds / 3600;
    console.log(`🏗️  Creating market '${m.name}' (${termHours}h, base=${m.baseRateKind})…`);

    const bucketInterval = Math.max(1200, Math.ceil(m.swapTermSeconds / 6));
    const numBuckets = Math.ceil(m.swapTermSeconds / bucketInterval) + 1;
    const marketEarlyExitAllowed = m.earlyExitAllowed ?? earlyExitAllowed;

    try {
      const tx = await SwapCoreContract.createMarket(
        cumulativeIndex.address, // referenceRateOracle (direct, not wrapped — policy, audit finding)
        m.fixedBaseRateUow, // fixedBaseSwapRateOracle (BUY_FIXED — bumped IndexBaseRateV1)
        m.floatingBaseRateUow, // floatingBaseSwapRateOracle (BUY_FLOATING — raw/un-bumped)
        swapToken,
        leverageMultiplier,
        m.swapTermSeconds,
        utilFeeSlopeWad,
        kinkUtilization,
        maxKinkFeeWad,
        marketEarlyExitAllowed,
        marketEarlyExitAllowed ? earlyExitFee : 0n,
        liquidationIncentive,
        numBuckets,
        bucketInterval,
        m.fixedRiskPremiumUow,
        m.floatingRiskPremiumUow,
        lpWhitelistEnabled,
        minCollateral,
        rateConvention,
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        expectedFeeToken, // expectedFeeToken (live Admin config, read above)
        maxFeeAmount, // maxFeeAmount
        feeDeadline, // deadline
      );
      await tx.wait();

      const allIds = await SwapCoreContract.getAllMarketIds();
      const fixedId = allIds[allIds.length - 2];
      const floatingId = allIds[allIds.length - 1];
      newlyCreatedMarketIds.push(fixedId, floatingId);
      console.log(`  ✅ '${m.name}' fixed=${fixedId} floating=${floatingId}`);
    } catch (error) {
      console.log(`  ❌ Failed to create market '${m.name}': ${(error as Error).message}`);
    }
  }

  console.log(`📊 Created ${newlyCreatedMarketIds.length} Aave markets in this deployment`);

  // ── Morpho markets: per-market UOWs + createMarket loop ──────────────────
  // Gated to isLocalFork because the seed read above happens on the fork;
  // on real Base, deploy the Morpho stack via the standalone
  // `deployMorphoBaseRateV1` Hardhat task (archive RPC seed) and create the
  // markets through `createMarkets` or a follow-on script.
  type MorphoMarketDeploy = MorphoMarketSpec & {
    fixedBaseRateUow: string;
    floatingBaseRateUow: string;
    fixedRiskPremiumUow: string;
    floatingRiskPremiumUow: string;
  };

  const morphoMarketDeploys: MorphoMarketDeploy[] = [];

  if (isLocalFork && morphoBaseRateAddr !== undefined && rawMorphoBaseRateAddr !== undefined) {
    for (const spec of MORPHO_MARKET_SPECS) {
      const validityNote = spec.outsideValidatedRange
        ? " ⚠️ tenor outside validated 7d–90d range (model still quotes; bias uncharacterized)"
        : "";
      console.log(`🚀 Deploying UOWs for Morpho market '${spec.name}'…${validityNote}`);

      // Same per-side split as the Aave block: bumped MorphoBaseRateV1 for BUY_FIXED
      // (buyer pays fixed → pool-safe upper bound), raw/un-bumped for BUY_FLOATING
      // (buyer receives fixed → lower bound the reference index can cover).
      const fixedBaseRateUow = await deploy(`UpgradableTenorRateOracle_${spec.name}_fixed`, {
        from: deployer,
        contract: "UpgradableTenorRateOracle",
        // Use the market's own swapTerm as the wrapper's defaultTenor so the
        // health probe + plain getRate() reads through the wrapper align with
        // what this specific market quotes. SwapCore always calls
        // getRateByTenor(swapTerm) so this only affects non-market consumers.
        args: [spec.swapTermSeconds, RATE_CONVENTION_CUMULATIVE, morphoBaseRateAddr, owner],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
      });

      const floatingBaseRateUow = await deploy(`UpgradableTenorRateOracle_${spec.name}_floating`, {
        from: deployer,
        contract: "UpgradableTenorRateOracle",
        args: [spec.swapTermSeconds, RATE_CONVENTION_CUMULATIVE, rawMorphoBaseRateAddr, owner],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
      });

      const fixedRiskPremiumUow = await deploy(`UpgradableRateOracle_riskpremium_${spec.name}_fixed`, {
        from: deployer,
        contract: "UpgradableRateOracle",
        args: [REQUIRE_NON_NEGATIVE_PREMIUM, staticRiskPremium.address, owner],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
      });

      const floatingRiskPremiumUow = await deploy(`UpgradableRateOracle_riskpremium_${spec.name}_floating`, {
        from: deployer,
        contract: "UpgradableRateOracle",
        args: [REQUIRE_NON_NEGATIVE_PREMIUM, staticRiskPremium.address, owner],
        log: true,
        autoMine: true,
        waitConfirmations: 1,
      });

      morphoMarketDeploys.push({
        ...spec,
        fixedBaseRateUow: fixedBaseRateUow.address,
        floatingBaseRateUow: floatingBaseRateUow.address,
        fixedRiskPremiumUow: fixedRiskPremiumUow.address,
        floatingRiskPremiumUow: floatingRiskPremiumUow.address,
      });
    }

    // ── Create Morpho markets ───────────────────────────────────────────────
    // referenceRateOracle is the Morpho cumulativeIndex source — same
    // RAY-cumulative convention as the Aave path. Per-tenor params
    // (leverageMultiplier, numBuckets, bucketInterval) come from the spec;
    // Morpho-shared params (earlyExitFee, liquidationIncentive, minCollateral)
    // diverge from the Aave shared values above; the rest (utilFeeSlope,
    // kinkUtilization, maxKinkFee, earlyExitAllowed, lpWhitelistEnabled,
    // rateConvention) match the Aave block and are reused as-is.
    for (const m of morphoMarketDeploys) {
      const termDays = m.swapTermSeconds / (24 * 3600);
      console.log(
        `🏗️  Creating Morpho market '${m.name}' (${termDays}d, lev=${hre.ethers.formatUnits(m.leverageMultiplier, 18)}x, ` +
          `numBuckets=${m.numBuckets}, bucketInterval=${m.bucketIntervalSeconds}s)…`,
      );

      try {
        const tx = await SwapCoreContract.createMarket(
          cumulativeIndexBorrowMorphoAddr!, // referenceRateOracle
          m.fixedBaseRateUow, // fixedBaseSwapRateOracle (BUY_FIXED — bumped MorphoBaseRateV1)
          m.floatingBaseRateUow, // floatingBaseSwapRateOracle (BUY_FLOATING — raw/un-bumped)
          swapToken,
          m.leverageMultiplier,
          m.swapTermSeconds,
          utilFeeSlopeWad,
          kinkUtilization,
          maxKinkFeeWad,
          earlyExitAllowed,
          MORPHO_EARLY_EXIT_FEE,
          MORPHO_LIQUIDATION_INCENTIVE,
          m.numBuckets,
          m.bucketIntervalSeconds,
          m.fixedRiskPremiumUow,
          m.floatingRiskPremiumUow,
          lpWhitelistEnabled,
          MORPHO_MIN_COLLATERAL,
          rateConvention,
          0, // buyRateLimitWad
          false, // capEarlyExitGain
          expectedFeeToken, // expectedFeeToken (live Admin config, read above)
          maxFeeAmount, // maxFeeAmount
          feeDeadline, // deadline
        );
        await tx.wait();

        const allIds = await SwapCoreContract.getAllMarketIds();
        const fixedId = allIds[allIds.length - 2];
        const floatingId = allIds[allIds.length - 1];
        newlyCreatedMarketIds.push(fixedId, floatingId);
        console.log(`  ✅ '${m.name}' fixed=${fixedId} floating=${floatingId}`);
      } catch (error) {
        console.log(`  ❌ Failed to create Morpho market '${m.name}': ${(error as Error).message}`);
      }
    }

    console.log(`📊 Created ${morphoMarketDeploys.length * 2} Morpho markets`);
  } else if (!isLocalFork) {
    console.log(
      "ℹ️  Skipping Morpho markets on non-fork network. Deploy via the standalone " +
        "`deployMorphoBaseRateV1` Hardhat task, then add createMarket calls through " +
        "`createMarkets` or a follow-on script.",
    );
  }

  // ── Prime rate-index snapshots on the local fork ─────────────────────────
  // Views.viewCurrentReferenceRate (15min window default) needs at least one
  // snapshot ≥15min old to compute a non-zero rate. After market creation
  // rateIndex.initialize wrote one snapshot at t=now; without further activity
  // every read returns the live index and ratio collapses to 1.
  // Walk forward 16min and write 4 snapshots so the UI shows real rates
  // immediately. Skip on real networks — keepers/trades take care of this.
  if (isLocalFork && newlyCreatedMarketIds.length > 0) {
    console.log("⏩ Priming rateIndex snapshots over 16min…");
    const seedMarketId = newlyCreatedMarketIds[0];
    for (let i = 0; i < 4; i++) {
      await hre.network.provider.send("evm_increaseTime", [4 * 60]); // +4min
      await hre.network.provider.send("evm_mine", []);
      await (await SwapCoreContract.updateMarketRateIndex(seedMarketId)).wait();
    }
    console.log("✅ Wrote 4 rateIndex snapshots (16min span)");
  }

  // ── Fund LPs (only when swapToken is the mintable MockERC20) ─────────────
  // kUSD mint + approve already happened above, before createMarket.
  if (usingMockSwapToken && newlyCreatedMarketIds.length > 0) {
    console.log("💰 Funding markets with LP collateral (kUSD)…");

    for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
      const marketId = newlyCreatedMarketIds[i];
      const marketInfo = await SwapCoreContract.markets(marketId);
      const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

      const liq = Math.random() * 100_000 + 10_000;
      const liquidity = Math.floor(liq > 100_000 ? 100_000 : liq).toString();
      const lpCollateralAmount = hre.ethers.parseUnits(liquidity, 6);

      console.log(`🏦 Market ${i + 1} (${rateTypeName}, id=${marketId}): supplying ${liquidity} kUSD…`);
      await (await SwapCoreContract.supplyCollateral(marketId, lpCollateralAmount, deployer, 0)).wait();
    }
    console.log("🎉 LP funding complete");
  } else if (!usingMockSwapToken && newlyCreatedMarketIds.length > 0) {
    console.log("ℹ️  Skipping LP funding: swap token is real USDC. Fund manually post-deploy.");
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  console.log("📋 AaveUowMarkets summary:");
  for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
    const marketId = newlyCreatedMarketIds[i];
    const marketInfo = await SwapCoreContract.markets(marketId);
    const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";
    const lp = await SwapCoreContract.getLpPosition(marketId, deployer);
    console.log(
      `  Market ${i + 1} id=${marketId} type=${rateTypeName} lpShares=${hre.ethers.formatUnits(lp.shares, 6)}`,
    );
  }

  const allIds = await SwapCoreContract.getAllMarketIds();
  console.log(`📊 Total markets on contract: ${allIds.length}`);
  console.log("🎉 Aave UOW markets deployment complete");
};

export default deployAaveUowMarkets;

deployAaveUowMarkets.tags = ["AaveUowMarkets"];
deployAaveUowMarkets.dependencies = ["SwapCore", "MockUSDC"];
