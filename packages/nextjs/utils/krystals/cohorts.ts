import { KRYSTAL_DECIMALS } from "./season0";
import { formatUnits } from "viem";

/**
 * Cohort arithmetic for the Krystals beta report (`scripts/krystals/betaReport.ts`): how KTK already
 * on Base is spread, where it came from, and how it compares with the mainnet Points a Season 0
 * snapshot would mint. Pure and import-light so `cohorts.test.ts` runs under plain tsx.
 */

export interface Distribution {
  count: number;
  /** KTK units (18 decimals). */
  total: bigint;
  median: bigint;
  p90: bigint;
  max: bigint;
  /** Share of `total` held by the 10 largest, 0..1. */
  top10Share: number;
  /** 0 = perfectly even, 1 = one holder has everything. */
  gini: number;
}

const toWhole = (units: bigint) => Number(formatUnits(units, KRYSTAL_DECIMALS));

/** Nearest-rank percentile of an ascending list. */
const percentile = (sorted: readonly bigint[], p: number): bigint =>
  sorted.length === 0 ? 0n : sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)];

export function distribution(amounts: readonly bigint[]): Distribution {
  const sorted = amounts.filter(a => a > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const total = sorted.reduce((sum, a) => sum + a, 0n);
  const top10 = sorted.slice(-10).reduce((sum, a) => sum + a, 0n);
  // Gini over whole Krystals: Σ (2i − n − 1)·x_i / (n · Σx), i = 1..n ascending.
  const n = sorted.length;
  const whole = sorted.map(toWhole);
  const sumWhole = whole.reduce((sum, x) => sum + x, 0);
  const gini =
    n === 0 || sumWhole === 0 ? 0 : whole.reduce((acc, x, i) => acc + (2 * (i + 1) - n - 1) * x, 0) / (n * sumWhole);
  return {
    count: n,
    total,
    median: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    max: n ? sorted[n - 1] : 0n,
    top10Share: total === 0n ? 0 : toWhole(top10) / toWhole(total),
    gini,
  };
}

export interface KrystalMintRow {
  to: string;
  amount: bigint;
  reason: string;
  isBatch: boolean;
  timestamp: number;
}

export interface MintSource {
  reason: string;
  isBatch: boolean;
  mints: number;
  wallets: number;
  total: bigint;
  firstAt: number;
  lastAt: number;
}

/** Every mint grouped by (reason, batch or single), largest total first. */
export function mintSources(mints: readonly KrystalMintRow[]): MintSource[] {
  const groups = new Map<string, MintSource & { recipients: Set<string> }>();
  for (const mint of mints) {
    const key = `${mint.isBatch ? "batch" : "single"}:${mint.reason}`;
    const group = groups.get(key) ?? {
      reason: mint.reason,
      isBatch: mint.isBatch,
      mints: 0,
      wallets: 0,
      total: 0n,
      firstAt: mint.timestamp,
      lastAt: mint.timestamp,
      recipients: new Set<string>(),
    };
    group.mints += 1;
    group.total += mint.amount;
    group.recipients.add(mint.to.toLowerCase());
    group.firstAt = Math.min(group.firstAt, mint.timestamp);
    group.lastAt = Math.max(group.lastAt, mint.timestamp);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map(({ recipients, ...group }) => ({ ...group, wallets: recipients.size }))
    .sort((a, b) => (a.total !== b.total ? (b.total > a.total ? 1 : -1) : a.reason.localeCompare(b.reason)));
}

export interface CohortComparison {
  beta: Distribution;
  season0: Distribution;
  /** Wallets holding beta KTK that also have mainnet Points, lowercased. */
  overlap: string[];
  /** Beta's share of all Krystals if Season 0 mints 1:1 on top of today's KTK, 0..1. */
  betaShareAfterSeason0: number;
  /** Mainnet collateral-days (USD × days) a newcomer needs to match the median beta wallet at `pointsPerCollateralDay`. */
  collateralDaysToMatchMedianBeta: number;
}

/**
 * Today's KTK balances against the Krystals a Season 0 snapshot would mint (both keyed by lowercased
 * address, KTK units), excluding `exclude` from both sides.
 */
export function compareCohorts(
  betaBalances: ReadonlyMap<string, bigint>,
  season0: ReadonlyMap<string, bigint>,
  pointsPerCollateralDay: number,
  exclude: ReadonlySet<string> = new Set(),
): CohortComparison {
  const keep = (map: ReadonlyMap<string, bigint>) =>
    [...map].filter(([address, amount]) => amount > 0n && !exclude.has(address.toLowerCase()));
  const betaRows = keep(betaBalances);
  const s0Rows = keep(season0);
  const beta = distribution(betaRows.map(([, amount]) => amount));
  const s0 = distribution(s0Rows.map(([, amount]) => amount));
  const s0Wallets = new Set(s0Rows.map(([address]) => address.toLowerCase()));
  const all = toWhole(beta.total) + toWhole(s0.total);
  return {
    beta,
    season0: s0,
    overlap: betaRows
      .map(([address]) => address.toLowerCase())
      .filter(address => s0Wallets.has(address))
      .sort(),
    betaShareAfterSeason0: all === 0 ? 0 : toWhole(beta.total) / all,
    collateralDaysToMatchMedianBeta: toWhole(beta.median) / pointsPerCollateralDay,
  };
}
