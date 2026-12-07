/**
 * Keeper Lambda Configuration
 *
 * Thresholds, schedules, and whitelist/blacklist for the keeper.
 * Override via environment variables where noted.
 *
 * IMPORTANT: every env-derived value is a lazy getter, read on access — NOT at
 * module-import time. `initializeSecrets()` populates process.env from Secrets
 * Manager inside the handler, *after* this module is imported, so reading these
 * eagerly (e.g. as plain consts) would capture pre-secret defaults and silently
 * ignore secret-provided values like INDEXER_URL. Always access fields at runtime
 * (inside the handler), after secrets are initialized.
 */

function csv(value: string | undefined): string[] {
  // Deduplicated: a network listed twice must not run twice per invocation.
  return [
    ...new Set(
      (value || "")
        .split(",")
        .map(s => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}

/** A non-negative ETH amount from env, or `fallback` (with an error log) when the value is not one. */
function ethAmount(name: string, raw: string, fallback: number): number {
  const value = Number(raw);
  if (raw.trim() !== "" && Number.isFinite(value) && value >= 0) return value;
  console.error(`${name}=${JSON.stringify(raw)} is not a plain ETH amount (e.g. 0.1); using ${fallback}`);
  return fallback;
}

function keeperChains(): string[] {
  // KEEPER_NETWORK is the deprecated single-network var (pre-multi-chain).
  // Honor it as a fallback so a config that still sets it doesn't silently
  // widen to base,sepolia and submit txs on an unintended chain.
  return csv(process.env.KEEPER_CHAINS || process.env.KEEPER_NETWORK || "base,sepolia");
}

const SWITCH_ON = new Set(["", "true", "1", "on", "yes", "enabled"]);
const SWITCH_OFF = new Set(["false", "0", "off", "no", "disabled"]);

/**
 * Parses an on-by-default kill switch. Unset, blank, true/1/on/yes/enabled (any
 * case, surrounding whitespace ignored) mean on; false/0/off/no/disabled mean
 * off. Anything else also means OFF and is reported in `invalid`: the default is
 * on, so an operator who sets the variable at all almost certainly meant to turn
 * it off, and a typo must not leave the switch on.
 */
export function parseKillSwitch(raw: string | undefined): { enabled: boolean; invalid: string | null } {
  if (raw === undefined) return { enabled: true, invalid: null };
  const value = raw.trim().toLowerCase();
  if (SWITCH_ON.has(value)) return { enabled: true, invalid: null };
  if (SWITCH_OFF.has(value)) return { enabled: false, invalid: null };
  return { enabled: false, invalid: raw };
}

export const KEEPER_CONFIG = {
  /**
   * Networks the keeper runs its SwapCore tasks against (ring pokes, settlement,
   * stale indexes), in order, each invocation. Comma-separated list of network
   * keys (must exist in NETWORK_CONFIGS and have a SwapCore in
   * SWAP_CORE_CONTRACTS). Also the default for rateUpDown.chains. A chain without
   * a SwapCore is skipped with an error log, unless the RateUpDown upkeep covers
   * it.
   */
  get chains(): string[] {
    return keeperChains();
  },

  /**
   * Low-balance alert threshold (ETH). When a chain's keeper wallet is funded
   * but holds less than this, an error-level alert is sent to Slack so on-call
   * can refill — the chain still runs (low balance is not empty).
   */
  get lowBalanceThresholdEth(): number {
    return ethAmount("KEEPER_LOW_BALANCE_ETH", process.env.KEEPER_LOW_BALANCE_ETH || "0.01", 0.01);
  },

  /**
   * The low-balance threshold for one network: KEEPER_LOW_BALANCE_ETH_<NETWORK>
   * (e.g. KEEPER_LOW_BALANCE_ETH_MAINNET) when set, else lowBalanceThresholdEth.
   * Mainnet needs its own: a node only accepts a transaction when the wallet
   * holds gasLimit x gasPrice, which on mainnet is far above the other chains'.
   */
  lowBalanceThresholdEthFor(network: string): number {
    const name = `KEEPER_LOW_BALANCE_ETH_${network.toUpperCase()}`;
    const perNetwork = process.env[name];
    const fallback = this.lowBalanceThresholdEth;
    // A malformed value must never stop the chain's upkeep (it is only an alert threshold).
    return perNetwork && perNetwork.trim() !== "" ? ethAmount(name, perNetwork, fallback) : fallback;
  },

  /** Swap settlement configuration */
  settlement: {
    /** Enable/disable swap settlement */
    get enabled(): boolean {
      return process.env.KEEPER_SETTLEMENT_ENABLED !== "false";
    },

    /**
     * Pool health threshold: settle all expired swaps in a market if
     * total unsettled notional >= this % of pool totalCollateral.
     * Value is a percentage (e.g. 10 = 10%).
     */
    get poolHealthThresholdPct(): number {
      return Number(process.env.KEEPER_POOL_HEALTH_PCT || "10");
    },

    /**
     * Age threshold: settle any individual swap that has been expired
     * and unsettled for longer than this many hours.
     */
    get maxUnsettledAgeHours(): number {
      return Number(process.env.KEEPER_MAX_UNSETTLED_HOURS || "168"); // 7 days
    },

    /**
     * Maximum number of swaps to settle in a single makePayment call.
     * Prevents gas limit issues with very large batches.
     */
    get maxBatchSize(): number {
      return Number(process.env.KEEPER_MAX_BATCH_SIZE || "20");
    },

    /**
     * Indexer GraphQL endpoint. Single endpoint serving all chains; the keeper
     * passes the per-chain network name as the `chain` filter per iteration.
     *
     * TODO(go-live): the default below is the DEV indexer (idxdev). Before the
     * prod launch, set INDEXER_URL in the kairos/lambda/keeper/prod secret to the
     * PROD indexer endpoint — otherwise prod settlement reads dev swap data.
     */
    get indexerUrl(): string {
      return process.env.INDEXER_URL || "https://idxdev.kairosswap.com/graphql";
    },
  },

  /** Base-rate ring poke configuration (see poke_checker.ts) */
  poke: {
    /** Enable/disable the base-rate ring poke check */
    get enabled(): boolean {
      return process.env.KEEPER_POKE_ENABLED !== "false";
    },

    /**
     * Extra seconds past the ring's on-chain minSpacingSec before poking.
     * Guards against submitting a tx the ring would still reject as TooEarly
     * when it mines (clock skew + inclusion delay).
     */
    get advanceBufferSec(): number {
      return Number(process.env.KEEPER_POKE_ADVANCE_BUFFER_SEC || "60");
    },
  },

  /** RateUpDown market upkeep: hourly checkpoints and daily settlement (see rate_updown.ts) */
  rateUpDown: {
    /**
     * Enable/disable the RateUpDown upkeep (KEEPER_RATE_UPDOWN_ENABLED, default
     * on). It gates mainnet gas spend, so it fails closed: see parseKillSwitch.
     */
    get enabled(): boolean {
      return parseKillSwitch(process.env.KEEPER_RATE_UPDOWN_ENABLED).enabled;
    },

    /** KEEPER_RATE_UPDOWN_ENABLED's raw value when it is not a recognised on/off value (the upkeep is then off). */
    get enabledInvalidValue(): string | null {
      return parseKillSwitch(process.env.KEEPER_RATE_UPDOWN_ENABLED).invalid;
    },

    /**
     * Networks the RateUpDown upkeep runs on (KEEPER_RATE_UPDOWN_CHAINS,
     * comma-separated). Unset or blank = the networks in KEEPER_CHAINS. Set it,
     * e.g. to "mainnet", to look after RateUpDown markets on a network without
     * also running the SwapCore tasks there.
     */
    get chains(): string[] {
      const raw = process.env.KEEPER_RATE_UPDOWN_CHAINS;
      return raw !== undefined && raw.trim() !== "" ? csv(raw) : keeperChains();
    },

    /**
     * Optional override of RATE_UPDOWN_MARKETS (constants.ts): comma-separated
     * `network:0xaddress` entries, e.g. "mainnet:0xabc…,mainnet:0xdef…". When
     * non-blank it REPLACES the constants for every network; invalid entries are
     * dropped with an error log (see resolveRateUpDownMarkets). May be set on the
     * function or in the keeper secret.
     */
    get marketsOverride(): string | undefined {
      return process.env.KEEPER_RATE_UPDOWN_MARKETS;
    },
  },

  /** Rate order book upkeep: finalize ended series, band checkpoints, open the next series (see orderbook.ts) */
  orderBooks: {
    /** Enable/disable the order book upkeep (KEEPER_ORDERBOOK_ENABLED, default on; see parseKillSwitch). */
    get enabled(): boolean {
      return parseKillSwitch(process.env.KEEPER_ORDERBOOK_ENABLED).enabled;
    },

    /** KEEPER_ORDERBOOK_ENABLED's raw value when it is not a recognised on/off value (the upkeep is then off). */
    get enabledInvalidValue(): string | null {
      return parseKillSwitch(process.env.KEEPER_ORDERBOOK_ENABLED).invalid;
    },

    /**
     * Optional override of ORDER_BOOKS (constants.ts), in the same `network:0xaddress` form as
     * KEEPER_RATE_UPDOWN_MARKETS. When non-blank it REPLACES the constants. The upkeep runs on each network
     * that has a book listed.
     */
    get booksOverride(): string | undefined {
      return process.env.KEEPER_ORDERBOOKS;
    },

    /**
     * Hours between band checkpoints on a cumulative book (KEEPER_ORDERBOOK_CHECKPOINT_HOURS, default 6, at
     * least 1). A new series is centred on a checkpoint 12–48h old and opening one records another, so this is
     * a backstop that keeps one in range after a missed open.
     */
    get checkpointEveryHours(): number {
      const hours = Number(process.env.KEEPER_ORDERBOOK_CHECKPOINT_HOURS || "6");
      return Number.isFinite(hours) && hours >= 1 ? hours : 6;
    },
  },

  /** Stale rate index configuration */
  staleIndex: {
    /** Enable/disable stale index checking */
    get enabled(): boolean {
      return process.env.KEEPER_STALE_INDEX_ENABLED !== "false";
    },

    /**
     * Maximum allowed age for a rate index update (hours).
     * If an oracle's lastUpdate is older than this, call updateMarketRateIndex.
     */
    get maxStaleHours(): number {
      return Number(process.env.KEEPER_MAX_STALE_HOURS || "6");
    },

    /**
     * Oracle address whitelist. If non-empty, ONLY these oracles are checked.
     * Comma-separated list of addresses.
     */
    get oracleWhitelist(): string[] {
      return csv(process.env.KEEPER_ORACLE_WHITELIST);
    },

    /**
     * Oracle address blacklist. These oracles are always skipped,
     * even if they appear in the whitelist or in active markets.
     * Comma-separated list of addresses.
     */
    get oracleBlacklist(): string[] {
      return csv(process.env.KEEPER_ORACLE_BLACKLIST);
    },
  },

  /** Pool depth alert (depth_alert.ts); the watched pools are POOL_DEPTH_ALERTS in constants.ts */
  depthAlert: {
    /** Enable/disable the pool depth alert */
    get enabled(): boolean {
      return process.env.KEEPER_DEPTH_ALERT_ENABLED !== "false";
    },
  },
};
