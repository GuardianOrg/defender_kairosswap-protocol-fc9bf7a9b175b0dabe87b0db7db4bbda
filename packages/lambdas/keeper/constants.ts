import { ORDER_BOOK_MAKER_ADDRESS } from "../../nextjs/order_book_maker";

/**
 * Keeper Lambda Constants
 * Contract addresses and minimal ABI fragments needed for the keeper.
 */

export const SWAP_CORE_CONTRACTS: Record<string, string> = {
  base: "0x43AA61834a0beBdC2023a0140aCFAb00A675EE90",
  // Sepolia is the SwapStore (protocol address) from the 2026-08-24 bootstrap —
  // deployments/sepolia/SwapCore.json.
  sepolia: "0xa85A0ceba1332986B30d33EA1A90519Ce2c1c3D2",
  // Mainnet SwapStore from the 2026-08-28 bootstrap — deployments/mainnet/SwapCore.json.
  mainnet: "0x8d271F5196Dd19E9C4A117ff8053285134582895",
};

// Views contract deployed alongside SwapCore. MUST be the Views bound to the
// SwapCore above — verified at runtime via assertViewsBoundToCore (Views.core()).
// After any SwapCore redeploy, re-point BOTH addresses together.
export const VIEWS_CONTRACTS: Record<string, string> = {
  base: "0x233Df4536C38Bdc029ff54BfAC5F408A79dE95c4",
  // Views.core() == the SwapStore above (verified on-chain 2026-08-24).
  sepolia: "0x181B9a99f2b2296Dd70529b5A4C8C7091C50aFF3",
  // Views.core() == the mainnet SwapStore above (verified on-chain 2026-08-28).
  mainnet: "0x91a42cAEB51C016465A99396aF63cAe2D5Ac8bC0",
};

// Block explorers per network — used to build tx links in confirmation logs.
export const EXPLORERS: Record<string, string> = {
  base: "https://basescan.org",
  sepolia: "https://sepolia.etherscan.io",
  mainnet: "https://etherscan.io",
};

/**
 * Minimal ABI fragments for SwapCore interactions.
 * Using human-readable ABI for clarity — esbuild bundles this inline.
 */
export const SWAP_CORE_ABI = [
  // Read functions
  "function getAllMarketIds() view returns (bytes32[])",
  "function getPoolMetrics(bytes32 marketId) view returns (uint256 totalShares, uint256 totalCollateral, uint256 lockedCollateral)",
  "function getOracleIndexData(address oracle) view returns (uint256 currentIndex, uint256 lastUpdate, uint8 convention, int256 cumulativeRateTime)",
  "function markets(bytes32 marketId) view returns (address baseSwapRateOracle, address referenceRateOracle, address swapToken, uint64 leverageMultiplier, uint32 swapTerm, uint8 rateType, uint32 numBuckets, bool exists, bytes32 correspondingMarketId, tuple(uint256 totalShares, uint256 totalCollateral, uint256 lockedCollateral) pool, uint256 utilFeeSlopeWad, uint256 kinkUtilization, uint256 maxKinkFeeWad, bool earlyExitAllowed, uint256 earlyExitFee, uint256 liquidationIncentive, bool terminated, address marketOwner, uint32 bucketInterval, address riskPremiumOracle, bool lpWhitelistEnabled, uint88 minCollateral)",
  // Write functions
  "function makePayment(bytes32[] swapIds) returns (tuple(uint256 settlementAmount, uint8 netRecipient)[])",
  "function updateMarketRateIndex(bytes32 marketId)",
];

/**
 * Views contract ABI fragments for batch oracle index queries.
 */
export const VIEWS_ABI = [
  // The SwapCore this Views reads from — asserted against SWAP_CORE_CONTRACTS at runtime.
  "function core() view returns (address)",
  "function viewAllOracleIndexes(uint256 offset, uint256 limit) view returns (tuple(address oracle, uint256 currentIndex, uint256 lastUpdate, uint8 convention, int256 cumulativeRateTime)[] infos, uint256 total)",
  "function viewMarketOracleIndex(bytes32 marketId) view returns (tuple(address oracle, uint256 currentIndex, uint256 lastUpdate, uint8 convention, int256 cumulativeRateTime) info)",
];

/** A pool the keeper watches for LP collateral reaching `alertAt` (depth_alert.ts). */
export interface PoolDepthAlert {
  marketId: string;
  label: string;
  /** LP collateral (pool totalCollateral) at which to alert, in swap-token base units */
  alertAt: bigint;
  decimals: number;
  /** What on-call does when it fires */
  action: string;
}

const MORPHO_BUY_FIXED_ACTION =
  "Past break-even a ~$2M cbBTC/USDC borrow can manipulate this pool. The morphoCbbtcUsdcBorrow Victory row " +
  "has no settlementGate yet: wire it on 30/60/90d in `enforce` (morpho_borrow_launch_markets.md §4.3), then " +
  "remove this pool from POOL_DEPTH_ALERTS so the alert stops repeating every run.";

/** Morpho cbBTC/USDC BUY_FIXED alert levels in USDC base units (6 decimals), by tenor in days. */
export const MORPHO_BUY_FIXED_ALERT_AT: Record<number, bigint> = {
  30: 6_000n * 10n ** 6n,
  60: 7_000n * 10n ** 6n,
  90: 10_000n * 10n ** 6n,
};

/** A POOL_DEPTH_ALERTS entry for a Morpho cbBTC/USDC BUY_FIXED pool. */
export const morphoBuyFixedAlert = (marketId: string, tenorDays: 30 | 60 | 90): PoolDepthAlert => ({
  marketId,
  label: `USDC-MORPHO-CBBTC-${tenorDays}D BUY_FIXED`,
  alertAt: MORPHO_BUY_FIXED_ALERT_AT[tenorDays],
  decimals: 6,
  action: MORPHO_BUY_FIXED_ACTION,
});

/**
 * Pools whose LP collateral the keeper alerts on, per network. Morpho cbBTC/USDC BUY_FIXED levels sit just under
 * the gate's break-even (marketCreationRiskParams/morpho_borrow_launch_markets.md §4.3).
 */
export const POOL_DEPTH_ALERTS: Record<string, PoolDepthAlert[]> = {
  mainnet: [
    morphoBuyFixedAlert("0x82f2854839c5a55e025981a640433c467b2cef920f2757e592d7f5af7ec1930d", 30),
    morphoBuyFixedAlert("0xb0b6f5d33abaccae8964e5d443218ca914f5d69b112907385587c82d0326493e", 60),
    morphoBuyFixedAlert("0x6f703fa19e8aec3b5a260df6b56358a8fd24a53663f22de0bdeeb564e65188c0", 90),
  ],
};

/** A wallet the keeper watches for its ETH running low (balance_alert.ts). */
export interface WalletBalanceAlert {
  address: string;
  label: string;
  /** Balance below which to alert, in wei */
  alertBelow: bigint;
  /** What on-call does when it fires */
  action: string;
  /** Key in the keeper's secret holding the Slack webhook of the channel its alerts go to */
  webhookKey: string;
}

/**
 * Wallets other services pay gas from, per network. The order book maker (packages/orderbook-maker) is the address of
 * its KMS key, and has burned about 0.01 ETH a day on three books, up to 0.019.
 */
export const WALLET_BALANCE_ALERTS: Record<string, WalletBalanceAlert[]> = {
  base: [
    {
      address: ORDER_BOOK_MAKER_ADDRESS,
      label: "Order book maker",
      alertBelow: 2n * 10n ** 16n, // 0.02 ETH
      action: "Send it Base ETH: without gas it cannot quote, roll or cancel its orders.",
      webhookKey: "ORDERBOOK_MAKER_SLACK_WEBHOOK_URL",
    },
  ],
};

/**
 * RateUpDown markets (packages/hardhat/contracts/updown) the keeper pokes, per network: one address per market.
 * To add a market:
 *   1. Deploy with packages/hardhat/deploy/updown (tags RateUpDownUSDC / RateUpDownUSDT). Each address is in
 *      packages/hardhat/deployments/mainnet/RateUpDown<USDC|USDT>.json (and in deployedContracts.ts, chain 1).
 *   2. Add it below with a comment naming the market, e.g.
 *        mainnet: [
 *          "0x…", // RateUpDownUSDC: Aave V3 USDC variable borrow (deployments/mainnet/RateUpDownUSDC.json)
 *          "0x…", // RateUpDownUSDT: Aave V3 USDT variable borrow (deployments/mainnet/RateUpDownUSDT.json)
 *        ],
 *   3. Make sure the RateUpDown upkeep runs on the network: it must be in KEEPER_RATE_UPDOWN_CHAINS, or in
 *      KEEPER_CHAINS when that is unset (prod: "mainnet"). See TODO.md for what else KEEPER_CHAINS turns on.
 * The markets launch separately, so it is fine to add one address now and the other later.
 * KEEPER_RATE_UPDOWN_MARKETS ("mainnet:0x…,mainnet:0x…") replaces this whole map without a code change.
 */
export const RATE_UPDOWN_MARKETS: Record<string, string[]> = {
  mainnet: [
    "0xCc05fAc305e63E0eC9Eb2a893Dc3952533dfe18f", // RateUpDownUSDC: Aave V3 USDC variable borrow (deployments/mainnet/RateUpDownUSDC.json)
    "0x8936F4fab770887CFB1658CfBf95a25D6b4f86a1", // RateUpDownUSDT: Aave V3 USDT variable borrow (deployments/mainnet/RateUpDownUSDT.json)
  ],
};

/** RateUpDown ABI fragments the upkeep uses (packages/hardhat/contracts/updown/RateUpDown.sol). */
export const RATE_UPDOWN_ABI = [
  // Read functions
  "function openRound() view returns (uint256 t)",
  "function checkpointDue() view returns (bool)",
  "function dueRound() view returns (uint256)",
  // Hour of the latest recorded checkpoint: round t has its closing checkpoint once lastHour >= t + 48h.
  "function lastHour() view returns (uint256)",
  "function checkpoints(uint256 hour) view returns (uint40 timestamp, uint160 index, bool curveChanged, uint24 prevGap, uint24 nextGap)",
  "function getRound(uint256 t) view returns (tuple(uint128 poolUp, uint128 poolDown, uint128 maxPerSide, uint128 median1, uint128 median2, uint128 fee, bool started, uint8 outcome, bool curveChanged, uint8 filled1, uint8 filled2))",
  "function TOKEN() view returns (address)",
  // Write functions
  // poke() never reverts; it records the hour's checkpoint and settles one due round, whichever are due.
  "function poke() returns (bool checkpointed, uint256 settledRound)",
  // settle(t) settles any started round past its settlement time (the sweep uses it for rounds dueRound() no
  // longer reaches). Reverts NothingToSettle / TooEarly / AwaitingReading (no checkpoint at or after T + 48h yet,
  // and not a dead-source refund); a no-op once settled.
  "function settle(uint256 t)",
  // Errors (so a reverted preflight names its reason)
  "error NothingToSettle()",
  "error TooEarly()",
  "error AwaitingReading()",
  // Events
  "event Checkpointed(uint256 indexed hour, uint256 timestamp, uint256 index, bool curveChanged)",
  "event RoundSettled(uint256 indexed round, uint8 outcome, uint256 median1, uint256 median2, uint256 poolUp, uint256 poolDown, uint256 fee, bool curveChanged, uint256 filled1, uint256 filled2)",
];

/** ERC20 metadata, for readable RateUpDown settlement logs. */
export const ERC20_METADATA_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

/**
 * Rate order books the order book upkeep looks after, per network (packages/hardhat/contracts/rateorderbook).
 * None are listed until the books are deployed: KEEPER_ORDERBOOKS ("base:0x…,base:0x…") replaces this whole map
 * without a code change, and is how they are first turned on (see TODO.md).
 */
export const ORDER_BOOKS: Record<string, string[]> = {};

/** Calls both kinds of order book share (RateOrderBookCore), and the order book upkeep's writes. */
export const ORDER_BOOK_ABI = [
  "function seriesSpacing() view returns (uint32)",
  "function expiryOffset() view returns (uint32)",
  "function seriesLength() view returns (uint32)",
  "function cutoff() view returns (uint32)",
  "function paused() view returns (bool)",
  // Write functions: anyone may call them. finalize and openSeries revert until they can run.
  "function finalize(uint64 expiry)",
  "function openSeries(uint64 expiry)",
  // Errors (so a reverted preflight names its reason)
  "error SeriesExists()",
  "error SeriesNotOpenYet()",
  "error SeriesNotOpen()",
  "error SeriesFinalized()",
  "error TradingClosed()",
  "error MisalignedExpiry()",
  "error NotExpired()",
  "error NoSettlementObservation()",
  "error EnforcedPause()",
  "error IndexUnavailable()",
  "error IndexRollback()",
  "error BandExhausted()",
  "error NoBandCheckpoint()",
  "error HourNotReported()",
  "error NoBandHistory()",
];

/**
 * A cumulative-index book (RateOrderBook: Aave, Compound): its series view and the band checkpoints a new series
 * is centred on. `poke()` records one at most every CHECKPOINT_SPACING and never reverts for being early.
 */
export const CUMULATIVE_ORDER_BOOK_ABI = [
  "function getSeries(uint64 expiry) view returns (tuple(uint64 openedAt, uint64 preTimestamp, uint64 postTimestamp, bool finalized, bool fallbackSettled, uint64 takerFeeRate, uint64 makerRebateRate, uint128 maxOpenInterest, uint256 bandCentre, uint256 indexOpen, uint256 indexLo, uint256 indexHi, uint256 preIndex, uint256 postIndex, uint256 settlementIndex, uint256 indexUnitsPos))",
  "function latestCheckpoint() view returns (uint64 timestamp, uint256 index)",
  "function poke() returns (bool written)",
];

/** A funding book (FundingRateOrderBook: Hyperliquid): its series view, and `minRate`, which only it has. */
export const FUNDING_ORDER_BOOK_ABI = [
  "function getSeries(uint64 expiry) view returns (tuple(uint64 openedAt, bool finalized, bool fallbackSettled, uint64 takerFeeRate, uint64 makerRebateRate, uint128 maxOpenInterest, int256 bandCentre, uint256 indexOpen, uint256 indexLo, uint256 indexHi, uint256 settlementIndex, uint256 indexUnitsPos))",
  "function minRate() view returns (int64)",
];
