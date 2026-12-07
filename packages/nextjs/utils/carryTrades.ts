/**
 * Carry-trade catalog for /carry: the USD yield assets a borrower can fund with a fixed-rate stablecoin
 * loan, and the parsers that turn DefiLlama's yields feed and Pendle's market list into live cards.
 *
 * Pure module — no React, no fetch — so the API route and the unit test share it. Entries that the
 * live feeds don't return simply don't render; symbols are matched case-insensitively.
 */

export type CarryCategory =
  | "Fixed-yield token"
  | "Synthetic dollar"
  | "Savings rate"
  | "Private credit"
  | "Tokenized T-bills"
  | "Lending market"
  | "Basis trade";

export type CarryOpportunity = {
  id: string;
  name: string;
  category: CarryCategory;
  chain: string;
  /** Yield the asset pays without incentives, in percent (e.g. 7.5). This is what the carry is priced on. */
  apyPct: number;
  /** Incentive yield on top, in percent — shown, never counted toward profitability. */
  rewardApyPct: number;
  tvlUsd: number;
  /**
   * True when `apyPct` is a compounded APY (DefiLlama, Pendle implied APY); false for a simple
   * annualized rate (Hyperliquid funding). Drives how the yield accrues over a lock term.
   */
  apyCompounded: boolean;
  /** True when the asset's yield is fixed to maturity (Pendle PTs). */
  fixedYield: boolean;
  /** Unix seconds; fixed-yield tokens only. */
  maturity?: number;
  url: string;
  note: string;
  source: "DefiLlama" | "Pendle" | "Hyperliquid";
};

type CatalogEntry = {
  id: string;
  name: string;
  category: CarryCategory;
  symbols: string[];
  /** Restrict to these DefiLlama project slugs (e.g. to pick lending venues for a bare USDC symbol). */
  projects?: string[];
  /** Pick the highest-APY pool instead of the deepest one (for "best venue" cards). */
  pick?: "tvl" | "apy";
  note: string;
};

const CATEGORY_NOTES: Record<CarryCategory, string> = {
  "Fixed-yield token": "Fixed on both legs when the lock term matches maturity. Price moves before maturity.",
  "Synthetic dollar": "Yield floats with perp funding and can turn low or negative. Depeg risk.",
  "Savings rate": "Governance-set rate that moves slowly. Smart-contract and issuer risk.",
  "Private credit": "Higher yield for borrower default risk. Withdrawals can queue.",
  "Tokenized T-bills": "Tracks short-term US rates. Usually permissioned — KYC before you can hold it.",
  "Lending market": "Supply on another venue. Variable rate, can fall when utilization drops.",
  "Basis trade":
    "Buy spot, short the perp, collect funding. Delta-neutral, but funding flips negative and the perp needs margin.",
};

const LENDING_VENUES = [
  "morpho-blue",
  "morpho-v1",
  "euler-v2",
  "fluid-lending",
  "compound-v3",
  "sparklend",
  "spark-savings",
];

export const CARRY_CATALOG: CatalogEntry[] = [
  { id: "susde", name: "Ethena sUSDe", category: "Synthetic dollar", symbols: ["SUSDE"], note: "" },
  { id: "susdf", name: "Falcon sUSDf", category: "Synthetic dollar", symbols: ["SUSDF"], note: "" },
  { id: "stusr", name: "Resolv stUSR", category: "Synthetic dollar", symbols: ["STUSR", "WSTUSR"], note: "" },
  { id: "slvlusd", name: "Level slvlUSD", category: "Synthetic dollar", symbols: ["SLVLUSD"], note: "" },
  { id: "savusd", name: "Avant savUSD", category: "Synthetic dollar", symbols: ["SAVUSD"], note: "" },
  { id: "stcusd", name: "Cap stcUSD", category: "Synthetic dollar", symbols: ["STCUSD"], note: "" },
  { id: "siusd", name: "infiniFi siUSD", category: "Synthetic dollar", symbols: ["SIUSD"], note: "" },
  { id: "usd0pp", name: "Usual USD0++", category: "Synthetic dollar", symbols: ["USD0++"], note: "" },
  { id: "susds", name: "Sky sUSDS", category: "Savings rate", symbols: ["SUSDS"], note: "" },
  { id: "sdai", name: "Sky sDAI", category: "Savings rate", symbols: ["SDAI"], note: "" },
  { id: "susdc", name: "Spark sUSDC", category: "Savings rate", symbols: ["SUSDC"], note: "" },
  { id: "sfrxusd", name: "Frax sfrxUSD", category: "Savings rate", symbols: ["SFRXUSD"], note: "" },
  { id: "wsrusd", name: "Reservoir wsrUSD", category: "Savings rate", symbols: ["WSRUSD", "SRUSD"], note: "" },
  { id: "syrupusdc", name: "Maple syrupUSDC", category: "Private credit", symbols: ["SYRUPUSDC"], note: "" },
  { id: "syrupusdt", name: "Maple syrupUSDT", category: "Private credit", symbols: ["SYRUPUSDT"], note: "" },
  { id: "susdai", name: "USD.AI sUSDai", category: "Private credit", symbols: ["SUSDAI"], note: "" },
  { id: "usdy", name: "Ondo USDY", category: "Tokenized T-bills", symbols: ["USDY"], note: "" },
  { id: "ousg", name: "Ondo OUSG", category: "Tokenized T-bills", symbols: ["OUSG"], note: "" },
  { id: "buidl", name: "BlackRock BUIDL", category: "Tokenized T-bills", symbols: ["BUIDL"], note: "" },
  { id: "ustb", name: "Superstate USTB", category: "Tokenized T-bills", symbols: ["USTB"], note: "" },
  {
    id: "uscc",
    name: "Superstate USCC",
    category: "Tokenized T-bills",
    symbols: ["USCC"],
    note: "A crypto basis-trade fund, not T-bills: yield follows funding rates. Permissioned.",
  },
  { id: "usyc", name: "Hashnote USYC", category: "Tokenized T-bills", symbols: ["USYC"], note: "" },
  { id: "mtbill", name: "Midas mTBILL", category: "Tokenized T-bills", symbols: ["MTBILL"], note: "" },
  { id: "tbill", name: "OpenEden TBILL", category: "Tokenized T-bills", symbols: ["TBILL"], note: "" },
  { id: "benji", name: "Franklin BENJI", category: "Tokenized T-bills", symbols: ["BENJI"], note: "" },
  {
    id: "best-usdc-lending",
    name: "Best USDC lending market",
    category: "Lending market",
    symbols: ["USDC"],
    projects: LENDING_VENUES,
    pick: "apy",
    note: "",
  },
  {
    id: "best-usdt-lending",
    name: "Best USDT lending market",
    category: "Lending market",
    symbols: ["USDT"],
    projects: LENDING_VENUES,
    pick: "apy",
    note: "",
  },
];

/** Chains the feeds are filtered to (DefiLlama names). Mainnet only — Base is a test deployment. */
export const CARRY_CHAINS = ["Ethereum"];
/** Pools below this TVL are too thin to carry size, and are where feed outliers live. */
export const MIN_TVL_USD = 5_000_000;
/** APYs above this are treated as feed noise (reward spikes, bad data), not carry. */
const MAX_SANE_APY_PCT = 60;

/** The subset of a DefiLlama `/pools` row this module reads. */
export type LlamaPool = {
  pool: string;
  chain: string;
  project: string;
  symbol: string;
  tvlUsd: number;
  apy?: number | null;
  apyBase?: number | null;
  apyReward?: number | null;
  poolMeta?: string | null;
};

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/**
 * A pool's yield without incentives. DefiLlama's `apy` is the total (base + rewards), so when
 * `apyBase` is missing the known rewards are subtracted; a pool whose base can't be established
 * (no total either) yields undefined and is skipped rather than counting rewards as carry.
 */
const baseApyOf = (p: LlamaPool): number | undefined => {
  if (finite(p.apyBase)) return p.apyBase;
  if (!finite(p.apy)) return undefined;
  return p.apy - (finite(p.apyReward) ? p.apyReward : 0);
};

/** One card per catalog entry that DefiLlama has a qualifying pool for. */
export const opportunitiesFromLlama = (pools: LlamaPool[]): CarryOpportunity[] => {
  const out: CarryOpportunity[] = [];
  for (const entry of CARRY_CATALOG) {
    const symbols = new Set(entry.symbols.map(s => s.toUpperCase()));
    const candidates = pools.filter(p => {
      if (!p || !CARRY_CHAINS.includes(p.chain) || !(p.tvlUsd >= MIN_TVL_USD)) return false;
      if (!symbols.has(String(p.symbol).toUpperCase())) return false;
      if (entry.projects && !entry.projects.includes(p.project)) return false;
      const base = baseApyOf(p);
      return base !== undefined && base > 0 && base < MAX_SANE_APY_PCT;
    });
    if (candidates.length === 0) continue;
    const baseOf = (p: LlamaPool) => baseApyOf(p) as number;
    const best = candidates.reduce((a, b) =>
      (entry.pick === "apy" ? baseOf(b) > baseOf(a) : b.tvlUsd > a.tvlUsd) ? b : a,
    );
    const venue = entry.projects ? ` · ${best.project}` : "";
    out.push({
      id: entry.id,
      name: `${entry.name}${venue}`,
      category: entry.category,
      chain: best.chain,
      apyPct: baseOf(best),
      rewardApyPct: finite(best.apyReward) ? best.apyReward : 0,
      tvlUsd: best.tvlUsd,
      apyCompounded: true,
      fixedYield: false,
      url: `https://defillama.com/yields/pool/${best.pool}`,
      note: entry.note || CATEGORY_NOTES[entry.category],
      source: "DefiLlama",
    });
  }
  return out;
};

/** The subset of a Pendle `/core/v1/{chainId}/markets/active` market this module reads. */
export type PendleMarket = {
  name: string;
  address: string;
  expiry: string;
  details?: { liquidity?: number; impliedApy?: number } | null;
};

/** Stablecoin-denominated PTs: the name has to read as a dollar. */
const USD_PT = /usd|dai|gho/i;
/** Skip PTs about to mature — the lock term can't sensibly match them. */
const MIN_DAYS_TO_MATURITY = 7;
export const MAX_PENDLE_CARDS = 12;

export const opportunitiesFromPendle = (
  markets: PendleMarket[],
  chain: { id: number; name: string },
  nowSec: number,
): CarryOpportunity[] =>
  markets
    .filter(m => {
      const expiry = Date.parse(m?.expiry) / 1000;
      const apy = m?.details?.impliedApy;
      return (
        USD_PT.test(m?.name ?? "") &&
        Number.isFinite(expiry) &&
        expiry - nowSec > MIN_DAYS_TO_MATURITY * 86400 &&
        (m.details?.liquidity ?? 0) >= MIN_TVL_USD &&
        finite(apy) &&
        apy > 0 &&
        apy * 100 < MAX_SANE_APY_PCT
      );
    })
    .sort((a, b) => (b.details?.liquidity ?? 0) - (a.details?.liquidity ?? 0))
    .slice(0, MAX_PENDLE_CARDS)
    .map(m => ({
      id: `pendle-${chain.id}-${m.address.toLowerCase()}`,
      name: `Pendle PT-${m.name}`,
      category: "Fixed-yield token" as const,
      chain: chain.name,
      apyPct: (m.details!.impliedApy as number) * 100,
      rewardApyPct: 0,
      tvlUsd: m.details?.liquidity ?? 0,
      apyCompounded: true,
      fixedYield: true,
      maturity: Math.floor(Date.parse(m.expiry) / 1000),
      url: `https://app.pendle.finance/trade/markets/${m.address}/swap?view=pt&chain=${chain.name.toLowerCase()}`,
      note: CATEGORY_NOTES["Fixed-yield token"],
      source: "Pendle",
    }));

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;

/**
 * Carry over one lock term, as a simple annualized rate on the notional (so `notional × rate × term`
 * is the net profit). Priced on the base yield only — incentives are upside, not the trade.
 *
 * - The asset accrues only while it earns: a fixed-yield token that matures inside the term stops at
 *   maturity, while the lock costs the full term.
 * - A compounded APY is converted to its actual return over that period, (1 + APY)^(t/yr) − 1, rather
 *   than pro-rated linearly (which overstates short periods); simple rates accrue linearly.
 * - The borrow leg (Kairos fixed rate + annualized fee) is a simple rate, accrued linearly.
 */
export const effectiveCarryPct = (
  o: Pick<CarryOpportunity, "apyPct" | "maturity" | "apyCompounded">,
  borrowPct: number,
  termSeconds: number,
  nowSec: number,
): number => {
  const earnSeconds = o.maturity ? Math.max(0, Math.min(termSeconds, o.maturity - nowSec)) : termSeconds;
  const earnYears = earnSeconds / SECONDS_PER_YEAR;
  const assetReturn = o.apyCompounded ? Math.pow(1 + o.apyPct / 100, earnYears) - 1 : (o.apyPct / 100) * earnYears;
  const borrowReturn = (borrowPct / 100) * (termSeconds / SECONDS_PER_YEAR);
  return ((assetReturn - borrowReturn) * SECONDS_PER_YEAR * 100) / termSeconds;
};

/** One row of Hyperliquid's `fundingHistory` info response (hourly funding, as a decimal string). */
export type HyperFundingRow = { coin?: string; fundingRate?: string | number; time?: number };

/** Hours of funding history averaged into the basis-trade yield — a week smooths out hourly noise. */
export const FUNDING_LOOKBACK_HOURS = 7 * 24;

/**
 * Annualized average hourly funding → a basis-trade card (mean hourly rate × 24 × 365). Negative or
 * empty funding yields no card.
 */
export const opportunityFromFunding = (coin: "BTC" | "ETH", rows: HyperFundingRow[]): CarryOpportunity | null => {
  const rates = (Array.isArray(rows) ? rows : []).map(r => Number(r?.fundingRate)).filter(Number.isFinite);
  if (rates.length === 0) return null;
  const hourly = rates.reduce((a, b) => a + b, 0) / rates.length;
  const apyPct = hourly * 24 * 365 * 100;
  if (!(apyPct > 0) || apyPct >= MAX_SANE_APY_PCT) return null;
  return {
    id: `hl-basis-${coin.toLowerCase()}`,
    name: `${coin} basis trade · Hyperliquid`,
    category: "Basis trade",
    chain: "Hyperliquid",
    apyPct,
    rewardApyPct: 0,
    tvlUsd: 0,
    apyCompounded: false,
    fixedYield: false,
    url: `https://app.hyperliquid.xyz/trade/${coin}`,
    note: `${CATEGORY_NOTES["Basis trade"]} Yield is the ${FUNDING_LOOKBACK_HOURS / 24}-day average funding.`,
    source: "Hyperliquid",
  };
};
