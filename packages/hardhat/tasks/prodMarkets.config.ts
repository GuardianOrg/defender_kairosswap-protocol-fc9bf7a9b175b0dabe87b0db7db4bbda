import * as chains from "wagmi/chains";
import { AaveV3Ethereum } from "@bgd-labs/aave-address-book";

const HOURS = 60 * 60;
const DAYS = 24 * HOURS;

export type RateConvention = 0 | 1; // 0 = Cumulative, 1 = SpotRate

export type ProdMarketConfig = {
  /** Stable label, e.g. "USDC-HYPERBTC-24H". Used for --market filter and logs. */
  id: string;
  /** Reference rate oracle: deployment name (e.g. "KairosOracle_HyperBTC") OR raw 0x-address.
   *  For Cumulative markets this MUST be the raw first-party cumulative adapter — never an
   *  Upgradable* wrapper (audit finding; enforced by create-markets). */
  referenceRateOracle: string;
  /** Base swap rate oracle for the BUY_FIXED side (deployment name or raw address).
   *  On Cumulative markets it must attest a compounded-equivalent quote
   *  (isCompoundedTenorQuote() == true, e.g. a UOW over IndexBaseRateV1) — E613 otherwise. */
  baseSwapRateOracle: string;
  /** Base swap rate oracle for the BUY_FLOATING side. REQUIRED for Cumulative markets:
   *  must NOT attest a compounded quote (e.g. a UOW over RawIndexBaseRateV1) — E614
   *  otherwise, and the on-chain gate forbids reusing the fixed-side oracle. Optional for
   *  Spot markets (falls back to baseSwapRateOracle). */
  floatingBaseSwapRateOracle?: string;
  /** Swap token (raw address — typically USDC). */
  swapToken: string;
  /** Leverage multiplier as a WAD-parseable string, e.g. "0.95" = 95%. */
  leverageMultiplier: string;
  /** Swap term in seconds (e.g. 86400 for 24h). */
  swapTerm: number;
  /** Util fee model params (WAD-parseable strings). */
  utilFeeSlopeWad: string;
  kinkUtilization: string;
  maxKinkFeeWad: string;
  /** Early-exit policy. */
  earlyExitAllowed: boolean;
  earlyExitFee: string;
  /** Liquidator incentive (WAD). */
  liquidationIncentive: string;
  /** Risk premium oracles: deployment names or raw addresses. */
  fixedRiskPremiumOracle: string;
  floatingRiskPremiumOracle: string;
  /** LP whitelist gate. */
  lpWhitelistEnabled: boolean;
  /** Min collateral in swap-token base units (e.g. "1" = 1 wei). */
  minCollateral: string;
  /** 0 = Cumulative (compounding indices), 1 = SpotRate. */
  rateConvention: RateConvention;
  /**
   * Buy-rate limit both sides start with, as a WAD-parseable fraction of the seasoned pool that
   * buys may lock per hour (Types.BuyRateLimit), e.g. "0.2" = 20%; "0" = disabled. Bounds how
   * much of the pool a mispriced quote can hand out before anyone reacts. The market owner can
   * tighten it at once or loosen it with a 3-day delay via setBuyRateLimit after creation.
   */
  buyRateLimitWad: string;
  /**
   * Early-exit payout cap (SwapCore.earlyExitGainCapped). When true, an early exit pays at most the
   * buyer's collateral + bounty, so it can only cut losses; winners hold to expiry for their gain.
   * IMMUTABLE after creation and part of the pair identity create-markets matches on (together
   * with earlyExitAllowed; inert when early exit is off). A row describing a live pair must carry
   * that pair's on-chain value, or create-markets mints a new pair.
   */
  capEarlyExitGain: boolean;
  /**
   * Bucket interval in seconds. Optional — when omitted, createMarkets.ts uses
   * `max(1200, ceil(swapTerm / 6))` (6 = Utils.MAX_ACTIVE_WINDOWS), the FINEST legal interval.
   * An explicit interval must satisfy E704 (`1200 <= interval <= swapTerm`) and E729
   * (`interval * 6 >= swapTerm` — the active-window DoS ceiling); create-markets rejects a
   * violating row before the tx.
   *
   * Finer is not free: the interval sets bucket occupancy, and the withdraw-path valuation
   * scan is O(occupied sub-buckets). The default sits at the E729 floor, which is also the
   * 7-window x 9-band worst case MAX_ACTIVE_WINDOWS was sized against. Prefer a coarser
   * interval where intra-bucket entry dispersion allows (dispersion scales with swapTerm,
   * so short-term markets have the most room).
   *
   * Keep interval <= swapTerm / leverage (leverage <= 6 at the default interval). Above it, two
   * same-band swaps more than swapTerm / leverage apart bracket their bucket on flat rates with
   * every member solvent: an LP exit discount, and E421 on vault forced exits, until those swaps
   * leave.
   */
  bucketInterval?: number;
  /**
   * Bucket count. Optional — when omitted, createMarkets.ts derives the E705 minimum,
   * `ceil(swapTerm / bucketInterval) + 1`. Set explicitly only to ADD slots beyond it
   * (e.g. one settlement-lag slot); create-markets rejects a value outside
   * [that minimum, Utils.MAX_NUM_BUCKETS (181, E703)] before the tx.
   */
  numBuckets?: number;
};

/** The tenor-specific risk/geometry slice of a row — everything except identity and oracle wiring. */
export type MarketRiskParams = Omit<
  ProdMarketConfig,
  | "id"
  | "referenceRateOracle"
  | "baseSwapRateOracle"
  | "floatingBaseSwapRateOracle"
  | "swapToken"
  | "fixedRiskPremiumOracle"
  | "floatingRiskPremiumOracle"
  | "rateConvention"
>;

/**
 * Mainnet 1d params. Market params are immutable after creation, so editing this only affects
 * rows created later.
 *
 * - Early exit OFF (2026-09-27): every 1d market is created with earlyExitAllowed = false, so
 *   buyers hold to expiry (E550 on an early-exit attempt). earlyExitFee is inert without it and
 *   is set to 0 so the market's stored params don't advertise a fee that can never apply. The
 *   pairs created before this — kUSD-AAVE-V3-1D, the 2026-09-18 USDC-AAVE-V3-1D pair and the
 *   2026-09-23 USDT-AAVE-V3-1D pair — keep early exit on at a 25% fee.
 * - 8x leverage (Utils.MAX_LEVERAGE is 12e18).
 * - 6h x 5 buckets (numBuckets derives to the E705 minimum; set 6 to add a slot). E729 permits
 *   any interval >= swapTerm/6 (14400); 21600 trades a little intra-bucket entry dispersion —
 *   cheap at a 1d term — for 5 active windows instead of the 7-window worst case.
 *   6h exceeds swapTerm / leverage (3h at 8x), so these markets bracket on ordinary flow.
 *   Deliberately aggressive: not offered to LPs in the app, and vaults should not allocate to them.
 * - utilFeeSlopeWad 0: premium-only LP compensation below the kink — deliberate.
 * - Permissionless LPing. IMMUTABLE after creation — `lpWhitelistEnabled` has no setter (its
 *   only writer is Utils.initializeMarket); `true` would send every supplyCollateral through
 *   the E201 whitelist check for good.
 * - buyRateLimitWad postdates the live markets, which run with the limit disabled until their
 *   owner calls setBuyRateLimit. Rows created from here on start at 20% per hour.
 * - capEarlyExitGain on for new rows (inert while early exit is off). It postdates the live
 *   markets, which are uncapped for good; rows describing a live pair with early exit on pin it
 *   false.
 */
export const MAINNET_1D_PARAMS: MarketRiskParams = {
  leverageMultiplier: "8",
  swapTerm: 1 * DAYS,
  bucketInterval: 6 * HOURS,
  utilFeeSlopeWad: "0",
  kinkUtilization: "0.85",
  maxKinkFeeWad: "0.20",
  earlyExitAllowed: false,
  earlyExitFee: "0",
  liquidationIncentive: "0.02",
  lpWhitelistEnabled: false,
  minCollateral: "5000000", // 5 USDC / kUSD (6 decimals)
  buyRateLimitWad: "0.2",
  capEarlyExitGain: true,
};

/**
 * Mainnet 30d params — 2026-09-09 launch values. Same fee curve, liquidation incentive, min
 * collateral and LP policy as the 1d params; differs in:
 *
 * - Early exit ON at a 25% fee (1d turned it off on 2026-09-27; the ladder keeps it).
 * - 2x leverage and utilFeeSlopeWad 0.01 (the reviewed ladder sizing; see
 *   marketCreationRiskParams/aave_launch_markets.md §4.1 / §4.2).
 * - 5d x 8 buckets (see the ladder note on MAINNET_60D_PARAMS for the geometry rule).
 * - buyRateLimitWad and capEarlyExitGain: the live 30/60/90d markets predate them too — see
 *   MAINNET_1D_PARAMS.
 */
export const MAINNET_30D_PARAMS: MarketRiskParams = {
  leverageMultiplier: "2",
  swapTerm: 30 * DAYS,
  bucketInterval: 5 * DAYS,
  numBuckets: 8,
  utilFeeSlopeWad: "0.01",
  kinkUtilization: "0.85",
  maxKinkFeeWad: "0.20",
  earlyExitAllowed: true,
  earlyExitFee: "0.25",
  liquidationIncentive: "0.02",
  lpWhitelistEnabled: false,
  minCollateral: "5000000", // 5 USDC (6 decimals)
  buyRateLimitWad: "0.2",
  capEarlyExitGain: true,
};

/**
 * Mainnet 60d / 90d params — the reviewed ladder's remaining two tenors
 * (marketCreationRiskParams/aave_launch_markets.md §4.1 / §4.5). USDC and USDT launched 2026-09-14.
 *
 * Everything except leverage and the bucket geometry is uniform across the whole 30/60/90d
 * ladder; only leverageMultiplier steps down (2 / 2 / 1.75) as tenor grows.
 *
 * Bucket geometry rule for all three: bucketInterval is the E729 floor, swapTerm / 6 — the
 * finest legal interval, which is also the 7-active-window worst case the occupancy gas gate
 * (MaxOccupancyGasBudget) is sized against. It is written out rather than left to
 * createMarkets' derived default so the geometry these markets launch with is pinned here and
 * cannot drift if MAX_ACTIVE_WINDOWS is ever re-tuned.
 *
 * numBuckets is the E705 minimum (swapTerm / interval + 1 = 7) plus ONE settlement-lag slot.
 * At the bare minimum the ring holds exactly the 7 windows E729 keeps live, so slot recycle lag
 * — (numBuckets - 1) * interval - swapTerm — is exactly zero and every incoming window lands on
 * a row whose cohort is expiring that moment. The spare slot buys one full interval of lag.
 */
export const MAINNET_60D_PARAMS: MarketRiskParams = {
  ...MAINNET_30D_PARAMS,
  swapTerm: 60 * DAYS,
  bucketInterval: 10 * DAYS,
};

export const MAINNET_90D_PARAMS: MarketRiskParams = {
  ...MAINNET_30D_PARAMS,
  leverageMultiplier: "1.75",
  swapTerm: 90 * DAYS,
  bucketInterval: 15 * DAYS,
};

/**
 * Mainnet Morpho cbBTC/USDC borrow 30d / 60d / 90d params (marketCreationRiskParams/
 * morpho_borrow_launch_markets.md §3). The Aave ladder except a 30% fee wall above the kink:
 * AdaptiveCurve moves faster than Aave's fixed curve and launch pools will be thin.
 *
 * Created on the live mainnet SwapCore, which predates both the buy-rate limit and the early-exit
 * gain cap, so the rows set neither. The market owner adds the 20% limit with setBuyRateLimit once
 * SwapCore is upgraded (immediate from disabled); the gain cap is fixed at creation and stays off.
 *
 * Permissionless LPing on both sides. The BUY_FIXED pools turn a profit for a rate-spike
 * manipulator at a few $k of LP collateral (§4.3); the depth alert and gate escalation watch them.
 */
export const MAINNET_MORPHO_30D_PARAMS: MarketRiskParams = {
  ...MAINNET_30D_PARAMS,
  maxKinkFeeWad: "0.30",
  buyRateLimitWad: "0",
  capEarlyExitGain: false,
};

export const MAINNET_MORPHO_60D_PARAMS: MarketRiskParams = {
  ...MAINNET_60D_PARAMS,
  maxKinkFeeWad: "0.30",
  buyRateLimitWad: "0",
  capEarlyExitGain: false,
};

export const MAINNET_MORPHO_90D_PARAMS: MarketRiskParams = {
  ...MAINNET_90D_PARAMS,
  maxKinkFeeWad: "0.30",
  buyRateLimitWad: "0",
  capEarlyExitGain: false,
};

export const PROD_MARKETS: Record<number, ProdMarketConfig[]> = {
  [chains.base.id]: [
    // Append a new market here, then run:
    //   pnpm hardhat create-markets --network base
    //
    // Both base-rate wrappers come from one `deploy-index-base-rate --id aave_v3_usdc_borrow`
    // run: `UpgradableTenorRateOracle_<id>` (fixed side, over IndexBaseRateV1) and
    // `UpgradableTenorRateOracle_<id>_raw` (floating side, over the RawIndexBaseRateV1
    // shared-ring twin). (Sepolia: the `_raw` wrapper sits over MockTenorRateRaw_aave_v3_usdc_borrow,
    // deployed by deploy/dev/25.) Until both resolve, create-markets skips these rows with a
    // "could not resolve" message rather than aborting the run.
    //
    {
      id: "USDC-AAVE-V3-1D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow", // ← no _30d
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20", // funny money
      leverageMultiplier: "3.5",
      swapTerm: 1 * DAYS,
      utilFeeSlopeWad: "0.01",
      kinkUtilization: "0.85",
      maxKinkFeeWad: "0.20",
      earlyExitAllowed: false, // 1d markets: no early exit
      earlyExitFee: "0",
      liquidationIncentive: "0.02",
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_lo",
      lpWhitelistEnabled: false,
      minCollateral: "1000000", // 1 USDC (comment said 5 — that'd be "5000000")
      rateConvention: 0, // Cumulative — correct for CumulativeIndex* source
      buyRateLimitWad: "0.2",
      capEarlyExitGain: true, // inert: early exit off
    },
    // Mirrors USDC-AAVE-V3-1D: same Aave V3 USDC borrow rate, kETH (18 dec) as collateral.
    {
      id: "kETH-AAVE-V3-1D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20_kETH",
      leverageMultiplier: "3.5",
      swapTerm: 1 * DAYS,
      utilFeeSlopeWad: "0.01",
      kinkUtilization: "0.85",
      maxKinkFeeWad: "0.20",
      earlyExitAllowed: false, // 1d markets: no early exit
      earlyExitFee: "0",
      liquidationIncentive: "0.02",
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_lo",
      lpWhitelistEnabled: false,
      minCollateral: "10000000000000000", // 0.01 kETH (18 decimals)
      rateConvention: 0,
      buyRateLimitWad: "0.2",
      capEarlyExitGain: true, // inert: early exit off
    },
    // Mirrors USDC-AAVE-V3-1D: same Aave V3 USDC borrow rate, kBTC (8 dec) as collateral.
    {
      id: "kBTC-AAVE-V3-1D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20_kBTC",
      leverageMultiplier: "3.5",
      swapTerm: 1 * DAYS,
      utilFeeSlopeWad: "0.01",
      kinkUtilization: "0.85",
      maxKinkFeeWad: "0.20",
      earlyExitAllowed: false, // 1d markets: no early exit
      earlyExitFee: "0",
      liquidationIncentive: "0.02",
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_lo",
      lpWhitelistEnabled: false,
      minCollateral: "1000000", // 0.01 kBTC (8 decimals)
      rateConvention: 0,
      buyRateLimitWad: "0.2",
      capEarlyExitGain: true, // inert: early exit off
    },
  ],
  [chains.sepolia.id]: [
    // Sepolia test market — full canonical wiring with MOCK base-rate leaves.
    // Sepolia can't seed a live Aave TWAR stack, so referenceRateOracle/baseSwapRateOracle
    // are mocked (deployed by deploy/dev/25_deploy_sepolia_mock_base_oracles.ts + a
    // deploy-upgradable-wrapper --kind tenor over MockTenorRate_aave_v3_usdc_borrow).
    // The risk-premium half is ALSO mocked: StaticRiskPremiumOracle (immutable 0.1%,
    // always valid — no signer set, no lambda feed, no staleness) fills both premium
    // slots. Mirrors the Base rows otherwise, so the only differences vs Base are the
    // mock referenceRateOracle and the static premium.
    {
      id: "USDC-AAVE-V3-1D",
      referenceRateOracle: "MockCumulativeOnlyOracle_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20", // funny money
      leverageMultiplier: "3.5",
      swapTerm: 1 * DAYS,
      utilFeeSlopeWad: "0.01",
      kinkUtilization: "0.85",
      maxKinkFeeWad: "0.20",
      earlyExitAllowed: false, // 1d markets: no early exit
      earlyExitFee: "0",
      liquidationIncentive: "0.02",
      fixedRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      floatingRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      lpWhitelistEnabled: false,
      minCollateral: "1000000", // 1 USDC (6 decimals)
      rateConvention: 0, // Cumulative — matches MockCumulativeOnlyOracle source
      buyRateLimitWad: "0.2",
      capEarlyExitGain: true, // inert: early exit off
    },
    // Mirror: same base/risk oracles, kETH (18 dec) collateral.
    {
      id: "kETH-AAVE-V3-1D",
      referenceRateOracle: "MockCumulativeOnlyOracle_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20_kETH",
      leverageMultiplier: "3.5",
      swapTerm: 1 * DAYS,
      utilFeeSlopeWad: "0.01",
      kinkUtilization: "0.85",
      maxKinkFeeWad: "0.20",
      earlyExitAllowed: false, // 1d markets: no early exit
      earlyExitFee: "0",
      liquidationIncentive: "0.02",
      fixedRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      floatingRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      lpWhitelistEnabled: false,
      minCollateral: "10000000000000000", // 0.01 kETH (18 decimals)
      rateConvention: 0,
      buyRateLimitWad: "0.2",
      capEarlyExitGain: true, // inert: early exit off
    },
    // Mirror: same base/risk oracles, kBTC (8 dec) collateral.
    {
      id: "kBTC-AAVE-V3-1D",
      referenceRateOracle: "MockCumulativeOnlyOracle_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20_kBTC",
      leverageMultiplier: "3.5",
      swapTerm: 1 * DAYS,
      utilFeeSlopeWad: "0.01",
      kinkUtilization: "0.85",
      maxKinkFeeWad: "0.20",
      earlyExitAllowed: false, // 1d markets: no early exit
      earlyExitFee: "0",
      liquidationIncentive: "0.02",
      fixedRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      floatingRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      lpWhitelistEnabled: false,
      minCollateral: "1000000", // 0.01 kBTC (8 decimals)
      rateConvention: 0,
      buyRateLimitWad: "0.2",
      capEarlyExitGain: true, // inert: early exit off
    },
    // 90d kUSD — the mainnet 90d ladder params over the same mock base wrappers + static
    // premium. The base wrappers are tenor-agnostic (flat 5% at any tenor) and the static
    // premium is read via plain getRate(), so no per-tenor oracle deploys are needed.
    // Created 2026-09-30 at block 11817365 (tx 0x7e6aa4a0…d768be), seeded 100k kUSD per leg:
    //   fixed:    0xfb9203da2340640a073f2669b2dcc1b1a2e29a41efb5154ae6bfd4d934f24ef8
    //   floating: 0x17afafa8bb4be0d48ba5ff0bcca529356f4256aeb86355cd37a8aa3ec1481c27
    // The Sepolia SwapCore predates #1362/#1366, so this pair was created with create-markets
    // from e3b7e611 and has NO per-market buyRateLimitWad (the "0.2" from MAINNET_90D_PARAMS
    // below is not live) and no payout cap.
    {
      id: "kUSD-AAVE-V3-90D",
      referenceRateOracle: "MockCumulativeOnlyOracle_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20", // kUSD funny money
      ...MAINNET_90D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      floatingRiskPremiumOracle: "StaticRiskPremiumOracle_aave_v3_usdc_borrow",
      rateConvention: 0, // Cumulative — matches MockCumulativeOnlyOracle source
    },
  ],
  [chains.mainnet.id]: [
    // Aave V3 USDC variable-borrow markets — 1d / 30d / 60d / 90d.
    //
    // Oracle topology (base-rate stacks deployed by tasks/deployIndexBaseRateV1.ts):
    //   referenceRateOracle:        CumulativeIndexBorrowAave_aave_v3_usdc_borrow (shared, RAY-scaled cumulative)
    //   baseSwapRateOracle:         UpgradableTenorRateOracle_<stack>      → IndexBaseRateV1 (fixed slot, all tenors)
    //   floatingBaseSwapRateOracle: UpgradableTenorRateOracle_<stack>_raw  → RawIndexBaseRateV1 (floating slot, all tenors)
    //   risk premium (fixed):       UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_<tenor>_up  (isUpperSide=true)
    //   risk premium (floating):    UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_<tenor>_lo  (isUpperSide=false)
    // Two base-rate stacks share the reserve and referenceRateOracle: the original 12h-window
    // ring (`aave_v3_usdc_borrow`, wrappers frozen to it pre-#1280) still backs the kUSD 1d
    // twin and the 30d pair; the 24h-window ring (`aave_v3_usdc_borrow_24h`, 12h spacing)
    // backs the real-USDC 1d pair and the 60d / 90d pairs.
    // The 30/60/90d sided wrappers route to the shared RiskRateOracle_aave_v3_usdc_borrow
    // (Victory pipeline) anchored at the per-market tenor. The real-USDC 1d market has its
    // own RiskRateOracle_aave_v3_usdc_borrow_1d — see its row.
    //
    // Test market on the real Aave V3 USDC borrow oracle stack, kUSD (MockERC20, 6 decimals)
    // as the swap token. Same dedicated 1d signal-engine premium oracle and MAINNET_1D_PARAMS
    // as USDC-AAVE-V3-1D below; since 2026-09-18 it differs in the base-rate stack too (kUSD
    // stays on the 12h wrappers, the real-USDC pair was recreated on the 24h stack), so it is
    // no longer a faithful twin of the live market's base quote.
    // kUSD is mintable by its owner (the deployer), so `--seedLp <amount>` funds it.
    {
      id: "kUSD-AAVE-V3-1D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: "MockERC20", // kUSD funny money — deploy via `--deploy-scripts deploy/dev --tags MockUSDC`
      ...MAINNET_1D_PARAMS,
      // Pinned to the live pair's exit policy (predates 1d early exit OFF and the payout cap) so
      // create-markets stays idempotent.
      earlyExitAllowed: true,
      earlyExitFee: "0.25",
      capEarlyExitGain: false,
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_signal_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_signal_lo",
      rateConvention: 0,
    },
    // Real-USDC 1d market on the 24h-window base-rate stack (`aave_v3_usdc_borrow_24h`, the
    // same ring pair as the 60d / 90d rows below). Only the premium slots are its own.
    //
    // Dedicated premium oracle: RiskRateOracle_aave_v3_usdc_borrow_1d — single 86400s bucket,
    // minRateBoundWad = 0, maxAgeSec = 6h, fed by the signal engine. The shared
    // RiskRateOracle_aave_v3_usdc_borrow cannot serve this market: its 50bp floor (tied to
    // the Victory model's FLOOR_PREMIUM) sits above this market's premium. create-markets
    // skips the row until the oracle's first post lands (E605 otherwise).
    //
    // No set-required-tenors step for 1d: the wrappers' defaultTenorSeconds is 86400 and the
    // downstream health probe always includes it, so 1d is covered whatever requiredTenors holds.
    //
    // SUPERSEDED: the pair created 2026-09-08 against the 12h wrappers (block 25935037,
    // BUY_FIXED 0xa93f757d…3c754b / BUY_FLOATING 0x7ddac6a3…bcf2cdfd) stays on-chain, is
    // delisted from the app, and is terminated by the market owner once this row's pair is live.
    // SUPERSEDED: the pair created 2026-09-18 on the 24h stack (block 26005711, tx 0x138f7cef…df1bd6,
    // BUY_FIXED 0x2fb8249b…5310fb / BUY_FLOATING 0x22d62767…03b2ff) with early exit ON at 25%.
    // Retired from the app (market_whitelist.ts RETIRED_MARKETS) once this row's pair is live.
    //
    // Recreated with early exit OFF (MAINNET_1D_PARAMS). Same oracle wiring; create-markets
    // includes earlyExitAllowed in its pair identity, so this row minted a new pair.
    // LIVE since 2026-09-27 (block 26070526, tx 0x106ee48d…873d6904) on the 24h stack, unseeded:
    //   BUY_FIXED    0xa2642747404294d3a1fbde13d151c2462ee9a8adbc6dfa0b5e45c438af088743
    //   BUY_FLOATING 0xf294505ae8b1a5c1da4a957e544c50a043d6d886d099e1368f3b075f916203f4
    {
      id: "USDC-AAVE-V3-1D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_1D_PARAMS,
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_signal_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_1d_signal_lo",
      rateConvention: 0, // Cumulative
    },
    // The ladder below shares its base-rate wrappers per stack (12h for 30d, 24h for 1d / 60d /
    // 90d) — there are no per-tenor base wrappers to deploy. `getRateByTenor` takes the tenor
    // as a call argument and the wrapper forwards it verbatim; `defaultTenorSeconds` only feeds
    // `getRate()` and the downstream health probe. Reusing the wrappers also keeps E615
    // satisfied for free, since both sides of a pair read the same ring.
    //
    // PRECONDITION before these rows go live: `setRequiredTenors([30d, 60d, 90d])` on BOTH
    // un-suffixed wrappers. The retarget health probe covers only `defaultTenorSeconds` (1d)
    // plus that set, so an unset list leaves the ladder's terms unchecked on a downstream swap.
    //
    // Only the premium slot is tenor-anchored (UpgradableSidedPremiumOracle resolves its
    // immutable defaultTenorSeconds), so each tenor needs its own up/lo pair. Those wrap the
    // SAME RiskRateOracle — its tenorBuckets already cover 30/60/90d, so no new premium
    // oracle is needed, just the thin wrappers.
    //
    // Sizing: MAINNET_{30,60,90}D_PARAMS carry the reviewed ladder (2 / 2 / 1.75) and its bucket
    // geometry. 30d launched 2026-09-09; 60d / 90d wait on their premium wrappers.
    //
    // 30d sided wrappers (deployed 2026-09-09, blocks 25941703/4) sit over the shared 6-tenor
    // RiskRateOracle_aave_v3_usdc_borrow (Victory). The 1d signal oracle serves only its 86400
    // bucket and reads !isValid at 30d (E605), so it cannot back this row.
    //
    // LIVE since 2026-09-09 (block 25941940, tx 0x55938850…8a25a):
    //   BUY_FIXED    0x97cfc9d38d152bb8b35b639d5481d30c9b70ab17f76f1fddb94055a237bf0587
    //   BUY_FLOATING 0x9c30c90d3ea124db8143387644875426bdfa54fd595fcda987afe70141c60019
    {
      id: "USDC-AAVE-V3-30D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_30D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_30d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_30d_lo",
      rateConvention: 0, // Cumulative
    },
    // 60d / 90d sided wrappers (deployed 2026-09-14, blocks 25977526/7 and 25977530/1) sit over
    // the same shared RiskRateOracle_aave_v3_usdc_borrow.
    //
    // Base-rate stack: the 24h-window ring pair (`aave_v3_usdc_borrow_24h` in
    // tasks/deployIndexBaseRateV1.ts — same reserve and referenceRateOracle as the 12h stack,
    // own IndexBaseRateV1 / raw twin / wrapper pair). Go-live precondition: set-required-tenors
    // --wrappers UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h,…_24h_raw --tenor-days 60,90.
    //
    // SUPERSEDED (never released): the 60d pair created 2026-09-14 against the 12h wrappers
    // (block 25977538, BUY_FIXED 0x89cd70ff…de91ab / BUY_FLOATING 0xd2838964…49e5b0) stays
    // on-chain but is no longer described here; this row creates a new pair on the 24h stack.
    // LIVE since 2026-09-16 (block 25991514, tx 0xfb6dfc6c…f9b6c1) on the 24h stack:
    //   BUY_FIXED    0x9d9e88523713d7763355c54902849e01cf6f060b4192685da1c5702352681145
    //   BUY_FLOATING 0xc7f028812d82af6187bd91b1d98bfa584c6c5e6fc67ef0c7113dec4b3568bf39
    {
      id: "USDC-AAVE-V3-60D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_60D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_60d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_60d_lo",
      rateConvention: 0, // Cumulative
    },
    // SUPERSEDED (never released): the 90d pair created 2026-09-14 against the 12h wrappers
    // (block 25977540, BUY_FIXED 0x909f2565…9922a7 / BUY_FLOATING 0xb2afde87…d5719) stays
    // on-chain; this row creates a new pair on the 24h stack.
    // LIVE since 2026-09-16 (block 25991516, tx 0x8c8b5da0…315a4) on the 24h stack:
    //   BUY_FIXED    0x4dc873d1f693e61f4eb2d0ac3ec07f09c0ff5a4085709972bee831b2b393a2b3
    //   BUY_FLOATING 0xddd4b995e7822c2002c3b13b401886d0a4ad7f1f3f70cbecfefd7f09d9ba1c8d
    {
      id: "USDC-AAVE-V3-90D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdc_borrow_24h_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_90D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_90d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdc_borrow_90d_lo",
      rateConvention: 0, // Cumulative
    },
    // ── Aave V3 USDT variable-borrow ────────────────────────────────────────────────────
    //
    // Its own base-rate stack (id `aave_v3_usdt_borrow` in tasks/deployIndexBaseRateV1.ts) and
    // its own RiskRateOracle — nothing is shared with the USDC ladder above. USDT is 6 decimals
    // like USDC, so minCollateral is unchanged; SwapCore moves the swap token via SafeERC20
    // throughout, so USDT's missing bool return is handled.
    //
    // Stack deployed 2026-09-10 (deploy-index-base-rate --id aave_v3_usdt_borrow, then
    // deploy-risk-rate-oracle --name aave_v3_usdt_borrow with the 6-tenor defaults the Victory
    // `aaveUsdtBorrow` schedule entry posts against). Same ladder as USDC: one base-rate wrapper
    // pair shared by every tenor, one sided premium wrapper pair per tenor. Each new tenor needs
    //   1. deploy-risk-premium-wrappers --oracle RiskRateOracle_aave_v3_usdt_borrow
    //      --market-suffix aave_v3_usdt_borrow_<tenor> --tenor-days <n>
    //   2. set-required-tenors --wrappers UpgradableTenorRateOracle_aave_v3_usdt_borrow,…_raw
    //      --tenor-days 30,60,90  (go-live precondition, see the note on the USDC ladder)
    // and create-markets probes getRate() on both wrappers, skipping the row on E605 until the
    // oracle's first post lands.
    //
    // USDT 1d mirrors USDC-AAVE-V3-1D: MAINNET_1D_PARAMS on the 24h-window ring pair, with its
    // own signal-engine premium oracle RiskRateOracle_aave_v3_usdt_borrow_1d (0x241e9162…38aD,
    // deployed 2026-09-23 with the USDC 1d oracle's constructor args: single 86400s bucket,
    // minRateBoundWad 0, maxAgeSec 6h) fed by the Victory `aaveUsdtBorrow1d` schedule entry.
    // Its _1d_signal_{up,lo} wrappers are the passthrough build (#1334): they advertise
    // IPokeable only when the downstream does, so this pair pays no doomed poke().
    // An earlier 0x605Cf26a…4dD2 under the same name is an orphan: deployed the same day with
    // the task defaults' 50bp floor and 24h maxAge, never wired to anything.
    // LIVE since 2026-09-23 (block 26044142, tx 0x4b65039c…9617ac), unseeded:
    //   BUY_FIXED    0x39731cdcee9683458e3379aafe1fbc7bba9e2fcadca796542d19d9c5bf46da33
    //   BUY_FLOATING 0x7c5623cdbe5bdca847908018c03def30b1f0f61a85750672ca5382e50d7f7a8b
    {
      id: "USDT-AAVE-V3-1D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdt_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_24h",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_24h_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDT.UNDERLYING,
      ...MAINNET_1D_PARAMS,
      // Pinned to the live pair's exit policy (predates 1d early exit OFF and the payout cap) so
      // create-markets stays idempotent.
      earlyExitAllowed: true,
      earlyExitFee: "0.25",
      capEarlyExitGain: false,
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_1d_signal_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_1d_signal_lo",
      rateConvention: 0, // Cumulative
    },
    {
      id: "USDT-AAVE-V3-30D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdt_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDT.UNDERLYING,
      ...MAINNET_30D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_30d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_30d_lo",
      rateConvention: 0, // Cumulative
    },
    // 60d / 90d: MAINNET_{60,90}D_PARAMS, identical to the USDC ladder. Sided wrappers deployed
    // 2026-09-14 (blocks 25977595/6 and 25977599/600) over RiskRateOracle_aave_v3_usdt_borrow.
    // Base-rate stack: the 24h-window ring pair `aave_v3_usdt_borrow_24h` (see the USDC 60d note);
    // set-required-tenors on its two wrappers with --tenor-days 60,90 before create-markets.
    //
    // SUPERSEDED (never released): the 60d pair created 2026-09-14 against the 12h wrappers
    // (block 25977604, BUY_FIXED 0x7d52ade5…f064c5 / BUY_FLOATING 0x8f9f55e6…cb38c93) stays
    // on-chain; this row creates a new pair on the 24h stack.
    // LIVE since 2026-09-16 (block 25991518, tx 0xbc61621b…e82892) on the 24h stack:
    //   BUY_FIXED    0x0089d09f47f5dfda286e2469abf2213d9c4c6a8673294919cc3d1d824752ae53
    //   BUY_FLOATING 0x314a0a03d90f780be8d997299ce6dbc4ae76139a531285cb9a2c4eb93656a726
    {
      id: "USDT-AAVE-V3-60D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdt_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_24h",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_24h_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDT.UNDERLYING,
      ...MAINNET_60D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_60d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_60d_lo",
      rateConvention: 0, // Cumulative
    },
    // SUPERSEDED (never released): the 90d pair created 2026-09-14 against the 12h wrappers
    // (block 25977606, BUY_FIXED 0x4f2fe2f5…235e476 / BUY_FLOATING 0xe0190194…522398) stays
    // on-chain; this row creates a new pair on the 24h stack.
    // LIVE since 2026-09-16 (block 25991520, tx 0x83ee8615…951a4) on the 24h stack:
    //   BUY_FIXED    0xd0dfd0821124235a0c0835e0ef5acbc0fb86186bc189a16b2c61954d0a63d34d
    //   BUY_FLOATING 0xcb5bb01ab5987115d36deb1c3dec1008e4980455c0a9582e5e5ee295e8fe6669
    {
      id: "USDT-AAVE-V3-90D",
      referenceRateOracle: "CumulativeIndexBorrowAave_aave_v3_usdt_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_24h",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_aave_v3_usdt_borrow_24h_raw",
      swapToken: AaveV3Ethereum.ASSETS.USDT.UNDERLYING,
      ...MAINNET_90D_PARAMS,
      capEarlyExitGain: false, // live pair predates the payout cap
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_90d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_aave_v3_usdt_borrow_90d_lo",
      rateConvention: 0, // Cumulative
    },
    // Morpho Blue cbBTC/USDC variable-borrow markets — 30d / 60d / 90d. LIVE since 2026-10-30.
    //
    // Oracle topology:
    //   referenceRateOracle + both base wrappers: `deployMorphoBaseRateV1 --id morpho_blue_usdc_cbbtc_borrow`
    //     (MorphoBaseRateV1 fixed slot, RawMorphoBaseRateV1 floating slot, one shared ring);
    //     then set-required-tenors 30/60/90 on both wrappers.
    //   risk premium: one RiskRateOracle for the morphoCbbtcUsdcBorrow Lambda entry, then
    //     `deploy-risk-premium-wrappers --market-suffix morpho_blue_usdc_cbbtc_borrow_<tenor>d`
    //     per tenor.
    // LIVE since 2026-10-30 (block 26307631, tx 0x050704d5…cc6f3e16):
    //   BUY_FIXED    0x82f2854839c5a55e025981a640433c467b2cef920f2757e592d7f5af7ec1930d
    //   BUY_FLOATING 0x54e4761af410078e43f1348714401fad6d21d3cbf7b69025961a31d64ce097b7
    {
      id: "USDC-MORPHO-CBBTC-30D",
      referenceRateOracle: "CumulativeIndexBorrowMorpho_morpho_blue_usdc_cbbtc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_morpho_blue_usdc_cbbtc_borrow_fixed",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_morpho_blue_usdc_cbbtc_borrow_floating",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_MORPHO_30D_PARAMS,
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_morpho_blue_usdc_cbbtc_borrow_30d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_morpho_blue_usdc_cbbtc_borrow_30d_lo",
      rateConvention: 0, // Cumulative
    },
    // LIVE since 2026-10-30 (block 26307633, tx 0x43f38261…b9f2bdf1):
    //   BUY_FIXED    0xb0b6f5d33abaccae8964e5d443218ca914f5d69b112907385587c82d0326493e
    //   BUY_FLOATING 0xab353f71e9b7087ae0e55ce55120950f855ebdd30556992f03a2ad8356a5409b
    {
      id: "USDC-MORPHO-CBBTC-60D",
      referenceRateOracle: "CumulativeIndexBorrowMorpho_morpho_blue_usdc_cbbtc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_morpho_blue_usdc_cbbtc_borrow_fixed",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_morpho_blue_usdc_cbbtc_borrow_floating",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_MORPHO_60D_PARAMS,
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_morpho_blue_usdc_cbbtc_borrow_60d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_morpho_blue_usdc_cbbtc_borrow_60d_lo",
      rateConvention: 0, // Cumulative
    },
    // LIVE since 2026-10-30 (block 26307635, tx 0x8fbfa9c8…38aea5e4):
    //   BUY_FIXED    0x6f703fa19e8aec3b5a260df6b56358a8fd24a53663f22de0bdeeb564e65188c0
    //   BUY_FLOATING 0x96199a82b605060c175527b2408a68cc06f2c553d2e22acdee21663b0fd642d9
    {
      id: "USDC-MORPHO-CBBTC-90D",
      referenceRateOracle: "CumulativeIndexBorrowMorpho_morpho_blue_usdc_cbbtc_borrow",
      baseSwapRateOracle: "UpgradableTenorRateOracle_morpho_blue_usdc_cbbtc_borrow_fixed",
      floatingBaseSwapRateOracle: "UpgradableTenorRateOracle_morpho_blue_usdc_cbbtc_borrow_floating",
      swapToken: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      ...MAINNET_MORPHO_90D_PARAMS,
      fixedRiskPremiumOracle: "UpgradableSidedPremiumOracle_morpho_blue_usdc_cbbtc_borrow_90d_up",
      floatingRiskPremiumOracle: "UpgradableSidedPremiumOracle_morpho_blue_usdc_cbbtc_borrow_90d_lo",
      rateConvention: 0, // Cumulative
    },
  ],
};
