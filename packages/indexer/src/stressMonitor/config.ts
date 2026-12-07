/**
 * Stress event detection thresholds, windows, and routing config.
 * All tunable knobs live here — change a value, redeploy, no DB wipe needed.
 *
 * ─── Rule catalogue ─────────────────────────────────────────────────────────
 *
 * Threshold rules (windowed, dedup = window length):
 *   • LP Exodus         — >25% of a market's pool TVL withdrawn in 1h
 *   • LP Inflow         — >10% of a market's pool collateral supplied in 1h
 *   • Liquidation Rate  — >5% of a market's active swaps liquidated in 24h
 *                         (guarded by 20-swap minimum to avoid tripping sparse markets)
 *   • Concentration Buy — >10% of a market's LP collateral bought in 15min
 *                         (front-running / arb detection)
 *
 * Order book rules (always alert, except where noted):
 *   • Order Book Setters    — every RateOrderBook/FundingRateOrderBook owner setter, pause and
 *                             ownership change
 *   • Order Book Settlement — a series settled on the fallback index, or clamped to its band
 *   • Funding Feed          — CreFundingFeed pause, forwarder/workflow ID, checkpoint target and
 *                             ownership changes; failed market checkpoints (deduped per market)
 *
 * Always-alert rules (no threshold, no dedup):
 *   • Pool Zeroed          — fires on every PoolCollateralZeroed event
 *   • Share Price Floor    — fires when a pool's share price hits MIN_SHARE_PRICE_WAD
 *   • Admin Changes        — every MarketAdminChange on a listed or retired market
 *   • Protocol Setters     — every Admin-contract & oracle setter (fees, signers, ownership)
 *   • Market Setters       — market-level setters on a listed or retired market, and every
 *                            new market
 *   • Base Rate Oracles    — IndexBaseRateV1/MorphoBaseRateV1 max live gap and ownership
 *
 * Which markets count as listed or retired, and which oracles and books are watched, comes
 * from watchlist.ts.
 */

// ─── Thresholds (numerator/denominator pairs preserve bigint precision) ───

/**
 * LP Exodus: alert when more than 25% of a market's pool TVL is withdrawn
 * within any rolling 1-hour window. Fires per market; deduped for 1 hour so a
 * single exodus event pages once per hour, but a fresh exodus later the same
 * day still alerts.
 */
export const LP_EXODUS_WITHDRAWN_PCT_NUM = 25n;
export const LP_EXODUS_WITHDRAWN_PCT_DEN = 100n;
export const LP_EXODUS_WINDOW_SEC = 3600;

/**
 * LP Inflow: alert when more than 10% of a market's pool collateral is
 * supplied within any rolling 1-hour window. Catches sudden LP share dilution
 * and possible oracle-update front-running. Per market; 1-hour dedup.
 */
export const LP_INFLOW_SUPPLIED_PCT_NUM = 10n;
export const LP_INFLOW_SUPPLIED_PCT_DEN = 100n;
export const LP_INFLOW_WINDOW_SEC = 3600;

/**
 * Liquidation Rate: alert when more than 5% of a market's active swaps are
 * liquidated within any rolling 24-hour window. The MIN_ACTIVE floor avoids
 * noisy alerts on low-volume markets (e.g., 1-of-5 liquidations tripping 20%).
 * Per market; 24-hour dedup.
 */
export const LIQUIDATION_RATE_PCT_NUM = 5n;
export const LIQUIDATION_RATE_PCT_DEN = 100n;
export const LIQUIDATION_RATE_WINDOW_SEC = 86400;
export const LIQUIDATION_RATE_MIN_ACTIVE = 20n;

/**
 * Concentration Buy: alert when more than 10% of a market's LP-supplied
 * collateral is bought within any rolling 15-minute window. Short window is
 * intentional — targets arbitrageurs front-running pending rate updates rather
 * than organic demand. Per market; 15-minute dedup.
 */
export const CONCENTRATION_BUY_PCT_NUM = 10n;
export const CONCENTRATION_BUY_PCT_DEN = 100n;
export const CONCENTRATION_BUY_WINDOW_SEC = 900;

/**
 * Minimum share price floor (1e-6 of 1e18 WAD). When `sharePrice` in a
 * CollateralSupplied/CollateralTokenWithdrawn event equals this value, the
 * pool has taken enough losses to hit its write-down floor — critical alert.
 * Mirrors the on-chain constant in `packages/hardhat/contracts/lib/Utils.sol`.
 */
export const MIN_SHARE_PRICE_WAD = 10n ** 12n;

/**
 * Funding Feed CheckpointFailed: a feed failed to update its SwapCore market's index. A broken
 * market fails on every hourly report, so alert at most once per market per 6 hours.
 */
export const FUNDING_CHECKPOINT_FAILED_DEDUP_SEC = 6 * 3600;

// ─── Runtime routing / gating ─────────────────────────────────────────────

/**
 * Chains for which stress alerts are suppressed entirely. Typical use:
 * STRESS_DISABLED_CHAINS=hardhat in local dev so test-script trades don't
 * spam Slack. Leave unset in prod to alert on all chains.
 */
export const DISABLED_CHAINS = new Set(
  (process.env.STRESS_DISABLED_CHAINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);

/**
 * When true, stress alerts log to console instead of posting to Slack. The
 * stress_event_detected audit row is still written. Use to validate detection
 * logic without paging Slack — the freshness gate below handles redeploy
 * backfills automatically, so DRY_RUN is now mostly for local development.
 */
export const DRY_RUN = process.env.STRESS_DRY_RUN === "true";

/**
 * Stress alerts are suppressed when the event's block timestamp is older than
 * this many seconds vs wall-clock now. The stress_event_detected audit row is
 * still written so historical detection stays queryable.
 *
 * Why: blue/green redeploys reindex from the contract startBlock under a
 * fresh schema. Without this gate, every redeploy would re-page Slack with
 * months of historical alerts that are no longer actionable. With it, only
 * recent events (within 24h by default) actually notify.
 *
 * Comparing event timestamps to wall-clock time is equivalent to "within X
 * blocks of chain head" but avoids per-chain block-time math and a chain-head
 * lookup. During backfill: event timestamps are far in the past → suppressed.
 * During realtime: event timestamps are within seconds of now → alerts.
 *
 * Set STRESS_ALERT_FRESHNESS_SECONDS=0 to disable the gate (every event
 * alerts, including historical replay).
 */
export const ALERT_FRESHNESS_SECONDS = (() => {
  const raw = process.env.STRESS_ALERT_FRESHNESS_SECONDS;
  if (raw === undefined || raw === "") return 86400;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 86400;
})();

/**
 * Per-rule kill switches. Set STRESS_RULE_<NAME>=false to disable that rule
 * without a code deploy — useful for silencing a noisy rule while tuning its
 * threshold. Default (unset) = enabled.
 */
export const RULE_FLAGS = {
  lpExodus: process.env.STRESS_RULE_LP_EXODUS !== "false",
  lpInflow: process.env.STRESS_RULE_LP_INFLOW !== "false",
  poolZeroed: process.env.STRESS_RULE_POOL_ZEROED !== "false",
  sharePriceFloor: process.env.STRESS_RULE_SHARE_PRICE_FLOOR !== "false",
  liquidationRate: process.env.STRESS_RULE_LIQUIDATION_RATE !== "false",
  concentrationBuy: process.env.STRESS_RULE_CONCENTRATION_BUY !== "false",
  adminChanges: process.env.STRESS_RULE_ADMIN_CHANGES !== "false",
  protocolSetters: process.env.STRESS_RULE_PROTOCOL_SETTERS !== "false",
  marketSetters: process.env.STRESS_RULE_MARKET_SETTERS !== "false",
  wrapperGovernance: process.env.STRESS_RULE_WRAPPER_GOVERNANCE !== "false",
  expiryExtrapolated: process.env.STRESS_RULE_EXPIRY_EXTRAPOLATED !== "false",
  governorGovernance: process.env.STRESS_RULE_GOVERNOR_GOVERNANCE !== "false",
  orderBooks: process.env.STRESS_RULE_ORDER_BOOKS !== "false",
  baseRateOracles: process.env.STRESS_RULE_BASE_RATE_ORACLES !== "false",
  fundingFeeds: process.env.STRESS_RULE_FUNDING_FEEDS !== "false",
};
