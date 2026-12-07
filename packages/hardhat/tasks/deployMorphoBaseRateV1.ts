import { task, types } from "hardhat/config";
import { Contract, JsonRpcProvider } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import * as chains from "wagmi/chains";
import {
  MorphoBlueContract,
  MorphoAdaptiveCurveIRM,
  MorphoBaseMarketIds,
  MorphoMainnetMarketIds,
} from "../deploy/dev/04_deploy_pool_rate_oracles";

/**
 * Parallel to `deployIndexBaseRateV1.ts`. Deploys the per-stack, per-side pipeline, on the
 * borrow leg:
 *
 *     CumulativeIndexBorrowMorpho  →  MorphoBaseRateV1     →  UpgradableTenorRateOracle (fixed)
 *                                  →  RawMorphoBaseRateV1  →  UpgradableTenorRateOracle (floating)
 *
 * and on the supply leg:
 *
 *     CumulativeIndexSupplyMorpho  →  MorphoSupplyBaseRateV1 →  UpgradableTenorRateOracle (fixed)
 *                                  →  RawMorphoBaseRateV1    →  UpgradableTenorRateOracle (floating)
 *
 * Mirrors the Aave stack shape — same wrapper, same bumped/raw fixed-floating split — but uses
 * the Morpho base-rate family (24h spot + IRM target blend) in the middle slot instead of
 * `IndexBaseRateV1` (12h CC-TWAR + convexity bump). The wrapper addresses end up in the
 * market's per-side `fixed/floatingBaseSwapRateOracle` slots.
 *
 * `RawMorphoBaseRateV1` is shared by both legs unchanged: it composes a `MorphoBaseRateV1` and
 * reaches the supply subclass's overrides through virtual dispatch.
 *
 * The supply stacks moved here from `deployIndexBaseRateV1.ts`, which had them on
 * `IndexBaseRateV1` — a plain TWAR that is blind to Morpho's AdaptiveCurve.
 */

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000";
const TWENTY_FOUR_HOURS = 24 * 60 * 60;
const FOUR_HOURS = 4 * 60 * 60;
const RING_BUFFER_SLOTS = 8;
const SEED_SAFETY_MARGIN_SEC = 5 * 60;

/// Freshness gate written to every MorphoBaseRateV1 this task deploys, unless the stack
/// overrides it. The constructor initializes `maxLiveGapSec = twarWindowSec`; pinning it
/// explicitly here keeps every base-rate oracle on the same 24h gate regardless of window,
/// so a keeper that slips a cycle cannot open a gap in the rate. Must stay at or above
/// `minSpacingSec` (the left anchor ages a full spacing period between poke advances) and
/// at or below `maxLiveGapSecCap = 2 × twarWindowSec`.
const DEFAULT_MAX_LIVE_GAP_SEC = TWENTY_FOUR_HOURS;

/// Default tenor advertised on the per-stack wrapper. SwapCore reads via
/// `getRateByTenor(market.swapTerm)`, so this only affects `getRate()` consumers
/// (indexers, scripts). 30d sits in the middle of the validated 7d–90d range.
const WRAPPER_DEFAULT_TENOR_SEC = 30 * 24 * 60 * 60;

/// Types.RateConvention.Cumulative — the numeric-domain profile of every wrapper this
/// task deploys (audit L-08).
const RATE_CONVENTION_CUMULATIVE = 0;

const MORPHO_VIRTUAL_ASSETS = 1n;
const MORPHO_VIRTUAL_SHARES = 1_000_000n; // 1e6
const WAD = 10n ** 18n;

// ─── Config ────────────────────────────────────────────────────────────────

type MorphoStack = {
  /** Stable label; used for the --id filter and as the suffix on every artifact. */
  id: string;
  /**
   * Which side of the market this stack quotes. Selects the source adapter, the base-rate
   * contract, and how the seed index is reconstructed from the archive.
   *
   * The two legs need different base-rate contracts because Morpho's supply rate is
   * `borrowRate · u · (1 − fee)`: the IRM target and the clamp envelope both differ. See
   * `MorphoSupplyBaseRateV1`. They are NOT interchangeable and each contract rejects the
   * other's adapter at construction via the `IMorphoSupplyIndexSource` marker.
   */
  leg: "borrow" | "supply";
  morpho: string;
  marketId: string;
  twarWindowSec: number;
  minSpacingSec: number;
  /** Left-anchor freshness gate, written post-deploy. Defaults to `DEFAULT_MAX_LIVE_GAP_SEC`. */
  maxLiveGapSec?: number;
  /**
   * L-10 exposure floors: raw borrow-side totals below which the adapter reports
   * isValid=false (share ratio is virtual-offset/dust-dominated, not an accumulator).
   * Size to the smallest economically meaningful side: minAssets ≈ one whole loan-token
   * unit, minShares = minAssets × 1e6 (Morpho's VIRTUAL_SHARES).
   */
  minAssets: bigint;
  minShares: bigint;
  cumulativeIndexDescription: string;
  description: string;
};

const BASE_MORPHO_CBBTC_USDC_BORROW: MorphoStack = {
  id: "morpho_blue_usdc_cbbtc_borrow",
  leg: "borrow",
  morpho: MorphoBlueContract[chains.base.id],
  marketId: MorphoBaseMarketIds.CBBTC,
  twarWindowSec: TWENTY_FOUR_HOURS,
  minSpacingSec: FOUR_HOURS,
  minAssets: 10n ** 6n, // 1 USDC (6-decimals loan token)
  minShares: 10n ** 6n * MORPHO_VIRTUAL_SHARES,
  cumulativeIndexDescription: "Morpho Blue cbBTC/USDC borrow index",
  description: "Morpho cbBTC/USDC borrow baseRate v1 (24h spot + IRM target blend)",
};

// Supply stacks strike the borrow ring's window and spacing. Morpho's AdaptiveCurve adapts on
// a 24h basis and the premium calibration is sized to it, so both legs of the same market have
// to average over the same span. Spacing matters as much as the window: a 24h average anchored
// only every 12h interpolates across 12h chords and reads a visibly different average from the
// borrow ring's 4h anchors while rates move. 7 × 4h = 28h ≥ 24h keeps a left anchor under
// minimum-spacing pokes (L-18), and the 24h default gate is then six spacing periods of
// keeper headroom.
//
// These moved here from `deployIndexBaseRateV1.ts`, which deployed them on `IndexBaseRateV1` —
// a plain TWAR with no knowledge of the IRM.
const BASE_MORPHO_CBBTC_USDC_SUPPLY: MorphoStack = {
  id: "morpho_blue_usdc_cbbtc_supply",
  leg: "supply",
  morpho: MorphoBlueContract[chains.base.id],
  marketId: MorphoBaseMarketIds.CBBTC,
  twarWindowSec: TWENTY_FOUR_HOURS,
  minSpacingSec: FOUR_HOURS,
  minAssets: 10n ** 6n,
  minShares: 10n ** 6n * MORPHO_VIRTUAL_SHARES,
  cumulativeIndexDescription: "Morpho Blue Base USDC/cbBTC supply index",
  description: "Morpho cbBTC/USDC supply baseRate v1 (24h spot + IRM target blend)",
};

const MAINNET_MORPHO_CBBTC_USDC_BORROW: MorphoStack = {
  id: "morpho_blue_usdc_cbbtc_borrow",
  leg: "borrow",
  morpho: MorphoBlueContract[chains.mainnet.id],
  marketId: MorphoMainnetMarketIds.CBBTC,
  twarWindowSec: TWENTY_FOUR_HOURS,
  minSpacingSec: FOUR_HOURS,
  minAssets: 10n ** 6n, // 1 USDC (6-decimals loan token)
  minShares: 10n ** 6n * MORPHO_VIRTUAL_SHARES,
  cumulativeIndexDescription: "Morpho Blue Ethereum USDC/cbBTC borrow index",
  description: "Morpho cbBTC/USDC borrow baseRate v1 (24h spot + IRM target blend)",
};

const MAINNET_MORPHO_CBBTC_USDC_SUPPLY: MorphoStack = {
  id: "morpho_blue_usdc_cbbtc_supply",
  leg: "supply",
  morpho: MorphoBlueContract[chains.mainnet.id],
  marketId: MorphoMainnetMarketIds.CBBTC,
  twarWindowSec: TWENTY_FOUR_HOURS,
  minSpacingSec: FOUR_HOURS,
  minAssets: 10n ** 6n,
  minShares: 10n ** 6n * MORPHO_VIRTUAL_SHARES,
  cumulativeIndexDescription: "Morpho Blue Ethereum USDC/cbBTC supply index",
  description: "Morpho cbBTC/USDC supply baseRate v1 (24h spot + IRM target blend)",
};

const STACKS: Record<number, MorphoStack[]> = {
  [chains.base.id]: [BASE_MORPHO_CBBTC_USDC_BORROW, BASE_MORPHO_CBBTC_USDC_SUPPLY],
  [chains.mainnet.id]: [MAINNET_MORPHO_CBBTC_USDC_BORROW, MAINNET_MORPHO_CBBTC_USDC_SUPPLY],
};

/**
 * Subset of `MorphoStack` consumed by the archive seed-read helpers below.
 * Shared with `deployMorphoBaseRateBlendV1.ts`, which reads one seed per member market.
 */
export type MorphoSeedSource = Pick<MorphoStack, "id" | "morpho" | "marketId" | "minAssets" | "minShares">;

// ─── ABIs ─────────────────────────────────────────────────────────────────

/**
 * ERC-165 id of `IMorphoSupplyIndexSource` — the XOR of `poke()` and `liveShareRatio()`.
 * A ratcheted `CumulativeIndexSupplyMorpho` advertises it; nothing else does.
 *
 * Checked instead of `IPokeable` (which `deployIndexBaseRateV1.ts` probes) because IPokeable is
 * a CAPABILITY marker carried by half the oracle stack — the wrappers, `IndexBaseRateV1`, the
 * base-rate oracles themselves. This one is a TYPE marker, so it answers the question the
 * check is actually asking: is this the ratcheted supply adapter?
 */
const SUPPLY_INDEX_SOURCE_INTERFACE_ID = "0xab339277";

const MORPHO_SUPPLY_ADAPTER_ABI = [
  "function supportsInterface(bytes4 interfaceId) view returns (bool)",
  "function getCumulativeIndex() view returns (uint256 cumulativeIndex, bool isValid)",
  "function liveShareRatio() view returns (uint256 ratio, bool isValid)",
];

export const MORPHO_ABI = [
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
  "function idToMarketParams(bytes32 id) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
];

export const MORPHO_IRM_ABI = [
  "function borrowRateView(tuple(address loanToken, address collateralToken, address oracle, address irm, uint256 lltv) marketParams, tuple(uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee) market) view returns (uint256)",
  "function rateAtTarget(bytes32 id) view returns (int256)",
];

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Morpho's 3-term Taylor expansion of `e^x − 1`. Mirrors AbstractCumulativeIndexMorpho. */
function wTaylorCompounded(x: bigint): bigint {
  const first = x;
  const second = (x * x) / 2n / WAD;
  const third = (second * x) / 3n / WAD;
  return first + second + third;
}

export function requireAddress(value: string, label: string): void {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value) || value === ZERO_ADDRESS) {
    throw new Error(`${label}: not a valid non-zero address (${value})`);
  }
}

export function requireBytes32(value: string, label: string): void {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value) || value === ZERO_BYTES32) {
    throw new Error(`${label}: not a valid non-zero bytes32 (${value})`);
  }
}

/** Freshness gate this run will write to the stack's oracle. */
function resolveMaxLiveGapSec(cfg: MorphoStack): number {
  return cfg.maxLiveGapSec ?? DEFAULT_MAX_LIVE_GAP_SEC;
}

function validateStack(cfg: MorphoStack): void {
  if (!cfg.id || !/^[a-zA-Z0-9_]+$/.test(cfg.id)) {
    throw new Error(`${cfg.id}: id must be a non-empty [a-zA-Z0-9_] string`);
  }
  if (cfg.leg !== "borrow" && cfg.leg !== "supply") {
    throw new Error(`${cfg.id}: leg must be "borrow" or "supply" — it selects the base-rate contract`);
  }
  requireAddress(cfg.morpho, `${cfg.id}.morpho`);
  requireBytes32(cfg.marketId, `${cfg.id}.marketId`);
  // Mirror the adapter's constructor guards (L-10 exposure floors).
  if (cfg.minAssets <= 0n) throw new Error(`${cfg.id}: minAssets must be > 0`);
  if (cfg.minShares < MORPHO_VIRTUAL_SHARES) {
    throw new Error(
      `${cfg.id}: minShares (${cfg.minShares}) must be ≥ VIRTUAL_SHARES (${MORPHO_VIRTUAL_SHARES}) ` +
        `— below that the virtual offset dominates the denominator and the floor is meaningless.`,
    );
  }
  if (cfg.twarWindowSec <= 0) throw new Error(`${cfg.id}: twarWindowSec must be > 0`);
  if (cfg.minSpacingSec <= 0) throw new Error(`${cfg.id}: minSpacingSec must be > 0`);
  // Mirror MorphoBaseRateV1's on-chain ring-retention guard: (N − 1) minimum-spacing
  // pokes must still span the window. Fails fast before any RPC reads.
  if (cfg.minSpacingSec * (RING_BUFFER_SLOTS - 1) < cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: minSpacingSec (${cfg.minSpacingSec}s) is too small for twarWindowSec ` +
        `(${cfg.twarWindowSec}s). Require minSpacingSec × ${RING_BUFFER_SLOTS - 1} ≥ twarWindowSec.`,
    );
  }
  // Mirror the on-chain keeper-liveness guard: spacing above maxLiveGapSecCap (2 × window)
  // locks keepers out longer than any admissible freshness gap tolerates, so reads go
  // invalid on a recurring schedule no poke or admin action can cure.
  if (cfg.minSpacingSec > 2 * cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: minSpacingSec (${cfg.minSpacingSec}s) exceeds maxLiveGapSecCap ` +
        `(2 × twarWindowSec = ${2 * cfg.twarWindowSec}s). The constructor would revert InvalidSpacing.`,
    );
  }
  // The freshness gate this task writes post-deploy must clear the same bounds: above the
  // cap `setMaxLiveGapSec` reverts MaxLiveGapTooLarge, and below `minSpacingSec` the left
  // anchor expires between poke advances on a schedule no keeper cadence can cure.
  const maxLiveGapSec = resolveMaxLiveGapSec(cfg);
  if (maxLiveGapSec <= 0) throw new Error(`${cfg.id}: maxLiveGapSec must be > 0`);
  if (maxLiveGapSec > 2 * cfg.twarWindowSec) {
    throw new Error(
      `${cfg.id}: maxLiveGapSec (${maxLiveGapSec}s) exceeds maxLiveGapSecCap ` +
        `(2 × twarWindowSec = ${2 * cfg.twarWindowSec}s) — setMaxLiveGapSec would revert.`,
    );
  }
  if (maxLiveGapSec < cfg.minSpacingSec) {
    throw new Error(
      `${cfg.id}: maxLiveGapSec (${maxLiveGapSec}s) is below minSpacingSec (${cfg.minSpacingSec}s) — ` +
        `reads would go isValid=false between pokes no matter how punctual the keeper is.`,
    );
  }
}

/**
 * Reconciles the oracle's freshness gate with the configured value. Idempotent: reads the
 * live `maxLiveGapSec` first and sends no transaction when it already matches. Never
 * silently skips — if the deployer no longer owns the oracle it prints the call the owner
 * has to make.
 */
async function applyMaxLiveGapSec(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  oracleName: string,
  oracleAddress: string,
  desired: number,
): Promise<void> {
  const oracle = await hre.ethers.getContractAt("MorphoBaseRateV1", oracleAddress);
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

/**
 * Binary search the archive RPC for the youngest block with `timestamp ≤ targetTs`.
 * Matches the on-chain constructor's `seedTimestamp ≤ block.timestamp − W` invariant.
 */
export async function findBlockAtOrBefore(
  provider: JsonRpcProvider,
  targetTs: number,
): Promise<{ number: number; timestamp: number }> {
  const latest = await provider.getBlock("latest");
  if (!latest) throw new Error("archive RPC latest block read failed");
  if (Number(latest.timestamp) <= targetTs) {
    return { number: latest.number, timestamp: Number(latest.timestamp) };
  }
  let lo = 1;
  let hi = latest.number;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    const blk = await provider.getBlock(mid);
    if (!blk) throw new Error(`archive RPC: getBlock(${mid}) returned null`);
    if (Number(blk.timestamp) <= targetTs) lo = mid;
    else hi = mid - 1;
  }
  const found = await provider.getBlock(lo);
  if (!found) throw new Error(`archive RPC: getBlock(${lo}) returned null on final read`);
  return { number: found.number, timestamp: Number(found.timestamp) };
}

/** One retry for transient archive-RPC flakes, then abort with context. */
export async function callWithRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch {
    await new Promise(res => setTimeout(res, 2000));
    try {
      return await fn();
    } catch (err) {
      throw new Error(`${label} failed after retry: ${(err as Error).message}`);
    }
  }
}

/**
 * Mirror `CumulativeIndexBorrowMorpho.getCumulativeIndex()` off-chain at a historical
 * block. Reads market state + params, projects forward via Taylor if `block.timestamp
 * > lastUpdate`, then returns `(borrowAssets + 1) · RAY / (borrowShares + 1e6)`.
 * Throws if the projection inputs cannot be read — never seeds from stale totals.
 */
export async function fetchHistoricalMorphoBorrowIndex(
  provider: JsonRpcProvider,
  cfg: MorphoSeedSource,
  blockNumber: number,
  leg: "borrow" | "supply" = "borrow",
): Promise<bigint> {
  const block = await provider.getBlock(blockNumber);
  if (!block) throw new Error(`archive RPC: getBlock(${blockNumber}) returned null`);
  const blockTs = BigInt(block.timestamp);

  const morpho = new Contract(cfg.morpho, MORPHO_ABI, provider);
  const m = await morpho.market(cfg.marketId, { blockTag: blockNumber });
  let totalBorrowAssets = BigInt(m.totalBorrowAssets);
  const totalBorrowShares = BigInt(m.totalBorrowShares);
  let totalSupplyAssets = BigInt(m.totalSupplyAssets);
  let totalSupplyShares = BigInt(m.totalSupplyShares);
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
    leg === "borrow" ? [totalBorrowAssets, totalBorrowShares] : [totalSupplyAssets, totalSupplyShares];
  if (floorAssets < cfg.minAssets || floorShares < cfg.minShares) {
    throw new Error(
      `${cfg.id}: Morpho ${leg} side at block ${blockNumber} is below the configured exposure ` +
        `floors (assets=${floorAssets} < ${cfg.minAssets} or shares=${floorShares} < ` +
        `${cfg.minShares}) — the share ratio there is dust-dominated and unusable as a seed.`,
    );
  }

  if (blockTs > lastUpdate && totalBorrowAssets > 0n) {
    // The on-chain adapter fails closed (isValid=false) when the projection can't be
    // computed; the seed must do the same. A silently-stale seed understates the index,
    // passes every constructor check, and skews the first window of quotes (the 24h
    // ratio annualizes the error ~×365). Archive-RPC flakes are the expected failure
    // mode here, so retry once, then abort the deploy.
    //
    // Deliberately stricter than `deployIndexBaseRateV1.ts`, which falls back to the stale
    // stored totals on a failed IRM read. Both mirror the adapter, but that task's fallback
    // reproduces the adapter's *stale* branch rather than its fail-closed one, and a seed is
    // written once and read for a whole window — there is no later poke to correct it.
    const params = await callWithRetry(`${cfg.id}: idToMarketParams at block ${blockNumber}`, () =>
      morpho.idToMarketParams(cfg.marketId, { blockTag: blockNumber }),
    );
    if (!params.irm || params.irm === ZERO_ADDRESS) {
      throw new Error(
        `${cfg.id}: Morpho market ${cfg.marketId} has no IRM at block ${blockNumber} — cannot project seed index`,
      );
    }
    const irm = new Contract(params.irm, MORPHO_IRM_ABI, provider);
    const rate: bigint = await callWithRetry(`${cfg.id}: borrowRateView at block ${blockNumber}`, () =>
      // Copy the decoded Results: ethers v6 rejects a frozen Result passed back as a tuple arg.
      irm.borrowRateView([...params], [...m], { blockTag: blockNumber }),
    );
    const elapsed = blockTs - lastUpdate;
    const interest = (totalBorrowAssets * wTaylorCompounded(rate * elapsed)) / WAD;
    totalBorrowAssets += interest;

    if (leg === "supply") {
      // Supply accrual mirrors `CumulativeIndexSupplyMorpho._tryProject`: the same interest
      // lands on the supply side, then the protocol fee is minted as SHARES that dilute
      // suppliers — which is exactly why the supply rate carries the `(1 − fee)` factor the
      // base-rate oracle's target scales by.
      totalSupplyAssets += interest;
      if (fee > 0n && interest > 0n) {
        const feeAmount = (interest * fee) / WAD;
        // Morpho's toSharesDown; `totalSupplyAssets` already includes the interest.
        const feeShares =
          (feeAmount * (totalSupplyShares + MORPHO_VIRTUAL_SHARES)) /
          (totalSupplyAssets - feeAmount + MORPHO_VIRTUAL_ASSETS);
        totalSupplyShares += feeShares;
      }
    }
  }

  return leg === "borrow"
    ? ((totalBorrowAssets + MORPHO_VIRTUAL_ASSETS) * 10n ** 27n) / (totalBorrowShares + MORPHO_VIRTUAL_SHARES)
    : ((totalSupplyAssets + MORPHO_VIRTUAL_ASSETS) * 10n ** 27n) / (totalSupplyShares + MORPHO_VIRTUAL_SHARES);
}

/**
 * Reconcile a supply seed against the adapter's ratchet scale.
 *
 * `fetchHistoricalMorphoBorrowIndex(..., "supply")` reconstructs the RAW share ratio, which is
 * the right seed only for a FRESH adapter — one that starts unseeded and reports that same raw
 * ratio. A REUSED adapter is a ratchet over it: once it has absorbed a write-down the two
 * diverge permanently by the cumulative loss factor, and a raw seed would read that gap as
 * growth inside the new TWAR window and materially over-quote the fixed leg.
 *
 * The two cases are mutually exclusive and must not share a check — in particular the fresh
 * path's drawdown guard would wrongly reject a reused adapter, which handles a drawdown
 * correctly by construction.
 *
 * Ported from `deployIndexBaseRateV1.ts`, where the supply stacks lived before they moved onto
 * `MorphoSupplyBaseRateV1`. One deliberate change: the ratchet-support probe asks for
 * `IMorphoSupplyIndexSource` rather than `IPokeable` — see that constant.
 */
async function reconcileSupplySeed(
  cfg: MorphoStack,
  archive: JsonRpcProvider,
  sourceAddress: string,
  sourceIsFresh: boolean,
  ctx: { seedBlockNumber: number; archiveLatestNumber: number; rawSeed: bigint },
): Promise<bigint> {
  if (sourceIsFresh) {
    // Fresh adapter: the raw seed is on-scale, but a drawdown inside the window would seed
    // above the live reading. Endpoint monotonicity is the test — a socialized loss takes
    // months of accrual to recover, so a drop that both opened and fully closed inside one
    // window is not a real state of the market.
    const liveRayIndex = await fetchHistoricalMorphoBorrowIndex(archive, cfg, ctx.archiveLatestNumber, "supply");
    if (liveRayIndex < ctx.rawSeed) {
      throw new Error(
        `${cfg.id}: Morpho supply share ratio fell across the seed window ` +
          `(block ${ctx.seedBlockNumber}: ${ctx.rawSeed} -> block ${ctx.archiveLatestNumber}: ${liveRayIndex}). ` +
          `That indicates bad-debt socialization inside the window, which the deployed ratchet ` +
          `excludes but this raw seed does not — the two would disagree. Re-run once the window ` +
          `is clear of the drawdown.`,
      );
    }
    return ctx.rawSeed;
  }

  // Reused adapter: re-seed on its own ratcheted scale. `getCumulativeIndex()` is a view, so
  // the archive RPC can evaluate it at the seed block to recover the true historical level.
  const adapter = new Contract(sourceAddress, MORPHO_SUPPLY_ADAPTER_ABI, archive);

  // Ratchet support, checked FIRST and on every reused adapter — not just the fallback path.
  // The ratchet did not change this adapter's constructor signature, so `deployments.deploy`
  // cannot distinguish a pre-ratchet deployment and would reuse one silently, with no loss
  // exclusion and no poke(). A legacy adapter is by definition OLD, so it has code at the seed
  // block and returns a perfectly valid historical index: gating this behind a failed
  // historical read would skip the check in exactly the case it is needed. A pre-marker
  // adapter answers `false` rather than reverting (it still inherits ERC-165).
  let marked = false;
  try {
    marked = Boolean(await adapter.supportsInterface(SUPPLY_INDEX_SOURCE_INTERFACE_ID));
  } catch {
    marked = false; // no ERC-165 at all — older still
  }
  if (!marked) {
    throw new Error(
      `${cfg.id}: adapter ${sourceAddress} does not advertise IMorphoSupplyIndexSource, so the ` +
        `recorded deployment predates the supply ratchet. Its constructor args are unchanged, so ` +
        `it would be reused silently with no loss exclusion and no poke(), and ` +
        `MorphoSupplyBaseRateV1's constructor would reject it anyway. Delete the deployment ` +
        `record for this adapter and redeploy.`,
    );
  }

  let ratcheted: bigint | undefined;
  let ok = false;
  try {
    const res = await adapter.getCumulativeIndex({ blockTag: ctx.seedBlockNumber });
    ratcheted = BigInt(res[0]);
    ok = Boolean(res[1]);
  } catch {
    ratcheted = undefined; // no code at that block, or an unreadable historical state
  }

  if (ratcheted !== undefined && ok && ratcheted > 0n) {
    if (ratcheted !== ctx.rawSeed) {
      console.log(
        `   seed: re-seeded from reused adapter on its ratcheted scale ` +
          `(raw=${ctx.rawSeed.toString()} -> ratcheted=${ratcheted.toString()})`,
      );
    }
    return ratcheted;
  }

  // The adapter can legitimately be YOUNGER than the seed block — re-running this task within
  // one TWAR window of a successful deploy reuses an adapter that did not exist at the seed
  // block, and so does resuming a partially completed run. That must not abort: a newly
  // deployed ring can still use the raw seed provided the two scales agree. They agree exactly
  // while the adapter has never absorbed a loss, which is necessarily true of one deployed
  // after the seed block. Verified rather than assumed.
  const headRes = await adapter.getCumulativeIndex();
  const ratioRes = await adapter.liveShareRatio();
  const headIndex = BigInt(headRes[0]);
  const headRatio = BigInt(ratioRes[0]);
  if (!headRes[1] || !ratioRes[1] || headRatio === 0n) {
    throw new Error(
      `${cfg.id}: adapter ${sourceAddress} has no readable index at seed block ` +
        `${ctx.seedBlockNumber} and reports an invalid index now, so neither the ratcheted nor ` +
        `the raw seed can be validated. Re-run once the source is healthy.`,
    );
  }
  // A loss re-anchor moves the scale factor by at least REBASE_TOLERANCE_WAD (1e-6); ordinary
  // mulDiv truncation moves it by wei on a ~1e21 value. 1e-9 separates them.
  const excess = headIndex > headRatio ? headIndex - headRatio : 0n;
  if ((excess * 1_000_000_000n) / headRatio > 0n) {
    throw new Error(
      `${cfg.id}: adapter ${sourceAddress} has absorbed a write-down (index ${headIndex} vs raw ` +
        `ratio ${headRatio}), so the raw archive seed is on the wrong scale — but the adapter ` +
        `has no readable index at seed block ${ctx.seedBlockNumber} to re-seed from. Widen the ` +
        `seed window past the adapter's deployment block.`,
    );
  }
  console.log(
    `   seed: adapter predates the seed block and has absorbed no loss ` +
      `(index == raw ratio), so the raw seed is already on its scale`,
  );
  return ctx.rawSeed;
}

/** Resolve the IRM address from Morpho at runtime; assert it matches the per-chain table. */
async function resolveAndCheckIrm(provider: JsonRpcProvider, cfg: MorphoStack, expectedIrm: string): Promise<string> {
  const morpho = new Contract(cfg.morpho, MORPHO_ABI, provider);
  const params = await morpho.idToMarketParams(cfg.marketId);
  if (!params.irm || params.irm === ZERO_ADDRESS) {
    throw new Error(`${cfg.id}: Morpho.idToMarketParams returned empty irm`);
  }
  if (params.irm.toLowerCase() !== expectedIrm.toLowerCase()) {
    throw new Error(
      `${cfg.id}: IRM mismatch — Morpho says ${params.irm} for marketId ${cfg.marketId} ` +
        `but the per-chain table has ${expectedIrm}`,
    );
  }
  // Sanity: rateAtTarget must be non-zero (the on-chain constructor reverts otherwise).
  const irm = new Contract(params.irm, MORPHO_IRM_ABI, provider);
  const rateAtTarget: bigint = await irm.rateAtTarget(cfg.marketId);
  if (rateAtTarget <= 0n) {
    throw new Error(
      `${cfg.id}: rateAtTarget(${cfg.marketId}) is ${rateAtTarget} — the Morpho market has ` +
        `not been touched. Run a 1-wei supply→borrow→repay→withdraw cycle first.`,
    );
  }
  return params.irm;
}

// ─── Per-stack deploy ─────────────────────────────────────────────────────

type StackResult = {
  id: string;
  source: string;
  oracle: string;
  rawOracle: string;
  fixedWrapper: string;
  floatingWrapper: string;
  irm: string;
  seedBlock: number;
  seedTimestamp: number;
  seedRayIndex: string;
};

async function deployStack(
  hre: HardhatRuntimeEnvironment,
  deployer: string,
  cfg: MorphoStack,
  archive: JsonRpcProvider,
  expectedIrm: string,
): Promise<StackResult> {
  validateStack(cfg);

  // Contract selection is the leg's whole footprint on this task. `RawMorphoBaseRateV1` is
  // shared: it composes whichever base-rate contract it is given and reaches the supply
  // overrides through virtual dispatch.
  const sourceContract = cfg.leg === "borrow" ? "CumulativeIndexBorrowMorpho" : "CumulativeIndexSupplyMorpho";
  const oracleContract = cfg.leg === "borrow" ? "MorphoBaseRateV1" : "MorphoSupplyBaseRateV1";

  const sourceName = `${sourceContract}_${cfg.id}`;
  const oracleName = `${oracleContract}_${cfg.id}`;
  const rawOracleName = `RawMorphoBaseRateV1_${cfg.id}`;
  const fixedWrapperName = `UpgradableTenorRateOracle_${cfg.id}_fixed`;
  const floatingWrapperName = `UpgradableTenorRateOracle_${cfg.id}_floating`;

  console.log(`\n══════════════════════════════════════════════════════════════════`);
  console.log(`🧱 Stack: ${cfg.id}  (${cfg.leg} leg -> ${oracleContract})`);
  console.log(
    `   twarWindowSec=${cfg.twarWindowSec}  minSpacingSec=${cfg.minSpacingSec}  ` +
      `maxLiveGapSec=${resolveMaxLiveGapSec(cfg)}`,
  );

  // 1. Verify IRM binding and cold-start state.
  const irmAddress = await resolveAndCheckIrm(archive, cfg, expectedIrm);
  console.log(`   IRM: ${irmAddress}  (rateAtTarget verified non-zero)`);

  // 2. Source adapter. Constructor is `(morpho, marketId, minAssets, minShares, description)`
  //    for both legs. Deployed BEFORE the seed is finalized: on the supply leg a reused
  //    adapter's ratchet scale is an input to the seed (step 3b).
  const sourceDep = await hre.deployments.deploy(sourceName, {
    from: deployer,
    contract: sourceContract,
    args: [cfg.morpho, cfg.marketId, cfg.minAssets, cfg.minShares, cfg.cumulativeIndexDescription],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${sourceName}: ${sourceDep.address}${sourceDep.newlyDeployed ? " (fresh)" : " (reused)"}`);

  // 3. Compute seed observation from the archive RPC.
  const archiveLatest = await archive.getBlock("latest");
  if (!archiveLatest) throw new Error(`${cfg.id}: archive RPC latest block read failed`);
  const targetSeedTs = Number(archiveLatest.timestamp) - cfg.twarWindowSec - SEED_SAFETY_MARGIN_SEC;
  const seedBlock = await findBlockAtOrBefore(archive, targetSeedTs);
  let seedRayIndex = await fetchHistoricalMorphoBorrowIndex(archive, cfg, seedBlock.number, cfg.leg);
  if (seedRayIndex <= 0n) {
    throw new Error(
      `${cfg.id}: archive seed read returned non-positive index ${seedRayIndex} at block ${seedBlock.number}`,
    );
  }

  if (cfg.leg === "supply") {
    seedRayIndex = await reconcileSupplySeed(cfg, archive, sourceDep.address, sourceDep.newlyDeployed === true, {
      seedBlockNumber: seedBlock.number,
      archiveLatestNumber: Number(archiveLatest.number),
      rawSeed: seedRayIndex,
    });
  }

  console.log(`   seed: block=${seedBlock.number} ts=${seedBlock.timestamp} rayIndex=${seedRayIndex.toString()}`);

  // 4. Base-rate oracle.
  const oracleArgs = [
    sourceDep.address,
    cfg.morpho,
    irmAddress,
    cfg.marketId,
    cfg.twarWindowSec,
    cfg.minSpacingSec,
    seedBlock.timestamp,
    seedRayIndex.toString(),
    cfg.description,
  ];
  const oracleDep = await hre.deployments.deploy(oracleName, {
    from: deployer,
    contract: oracleContract,
    args: oracleArgs,
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${oracleName}: ${oracleDep.address}`);

  // 4a. Pin the left-anchor freshness gate to the configured value (the constructor
  //     leaves it at `twarWindowSec`) — see DEFAULT_MAX_LIVE_GAP_SEC. The raw twin is a
  //     shared-ring view over this oracle and holds no gate of its own, so this one write
  //     covers both the fixed and floating sides.
  await applyMaxLiveGapSec(hre, deployer, oracleName, oracleDep.address, resolveMaxLiveGapSec(cfg));

  // 4b. Un-bumped twin for the BUY_FLOATING side. It is now a shared-ring VIEW over the compounded
  //     MorphoBaseRateV1 above (H-02): it holds no ring of its own and reads the parent's blended CC
  //     rate, so the constructor takes ONLY the parent address. Only the parent is poked; createMarket
  //     enforces the shared ring (E615). See RawMorphoBaseRateV1 NatSpec.
  const rawOracleDep = await hre.deployments.deploy(rawOracleName, {
    from: deployer,
    contract: "RawMorphoBaseRateV1",
    args: [oracleDep.address],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
  console.log(`   ✅ ${rawOracleName}: ${rawOracleDep.address}`);

  // 5. Upgradable wrappers — what SwapCore markets reference as the per-side
  //    fixed/floatingBaseSwapRateOracle. Each wrapper freezes its downstream's
  //    isCompoundedTenorQuote() at construction (bumped=true, raw=false), so the
  //    per-side split is locked in here. Owner remains deployer; transfer to the
  //    governance multisig before launch via the wrapper's two-step ownership flow.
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
    source: sourceDep.address,
    oracle: oracleDep.address,
    rawOracle: rawOracleDep.address,
    fixedWrapper: fixedWrapperDep.address,
    floatingWrapper: floatingWrapperDep.address,
    irm: irmAddress,
    seedBlock: seedBlock.number,
    seedTimestamp: seedBlock.timestamp,
    seedRayIndex: seedRayIndex.toString(),
  };
}

// ─── Task entry ───────────────────────────────────────────────────────────

task(
  "deployMorphoBaseRateV1",
  "Deploy MorphoBaseRateV1 stack(s) (source + bumped/raw oracles + per-side wrappers) for Morpho markets configured in STACKS. The wrapper addresses are what get wired into SwapCore as fixed/floatingBaseSwapRateOracle.",
)
  .addOptionalParam("id", "Deploy only the stack with this id.", undefined, types.string)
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
        `No Morpho stacks configured for chain ${chainId}. Edit STACKS in tasks/deployMorphoBaseRateV1.ts.`,
      );
    }
    const targets = taskArgs.id ? stacks.filter(s => s.id === taskArgs.id) : stacks;
    if (targets.length === 0) {
      throw new Error(`--id ${taskArgs.id} did not match any configured stack on chain ${chainId}.`);
    }

    const expectedIrm = MorphoAdaptiveCurveIRM[chainId];
    if (!expectedIrm) {
      throw new Error(`No MorphoAdaptiveCurveIRM configured for chain ${chainId}.`);
    }

    // Archive RPC — needed for the historical seed read.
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
          `The seed observation is read at block.timestamp − twarWindowSec via getBlock(blockNumber).`,
      );
    }
    const archive = new JsonRpcProvider(archiveUrl);

    // The seed observation and IRM binding are read from this provider but the
    // constructor args are deployed on the active network — a cross-chain mixup
    // must fail here, at the cause, not downstream at a misleading market read.
    const archiveChainId = (await archive.getNetwork()).chainId;
    if (archiveChainId !== BigInt(chainId)) {
      throw new Error(
        `Archive RPC chain mismatch: deploying to chain ${chainId} but the archive RPC reports ` +
          `chain ${archiveChainId}. Check ${envName} / --archive-rpc.`,
      );
    }

    console.log(`\nDeploying Morpho baseRate stacks on chain ${chainId} from deployer ${deployer}`);
    // Never print the URL: providers put the API key in its path.
    console.log(`Archive RPC: from ${taskArgs.archiveRpc ? "--archive-rpc" : envName}`);

    const results: StackResult[] = [];
    for (const cfg of targets) {
      const result = await deployStack(hre, deployer, cfg, archive, expectedIrm);
      results.push(result);
    }

    console.log(`\n══════════════════════════════════════════════════════════════════`);
    console.log(`✅ Deployed ${results.length} Morpho stack(s):`);
    for (const r of results) {
      console.log(`   ${r.id}`);
      console.log(`     source      (referenceRateOracle):          ${r.source}`);
      console.log(`     oracle      (fixed downstream, bumped):     ${r.oracle}`);
      console.log(`     rawOracle   (floating downstream, raw):     ${r.rawOracle}`);
      console.log(`     fixedWrapper    (fixedBaseSwapRateOracle):    ${r.fixedWrapper}`);
      console.log(`     floatingWrapper (floatingBaseSwapRateOracle): ${r.floatingWrapper}`);
      console.log(`     irm:                                        ${r.irm}`);
      console.log(`     seed:   block=${r.seedBlock} ts=${r.seedTimestamp} rayIndex=${r.seedRayIndex}`);
    }
    console.log(
      `\nReminder: wrapper owner is currently ${deployer}. Transfer to the governance multisig ` +
        `via the wrappers' two-step ownership flow before launch.`,
    );
  });
