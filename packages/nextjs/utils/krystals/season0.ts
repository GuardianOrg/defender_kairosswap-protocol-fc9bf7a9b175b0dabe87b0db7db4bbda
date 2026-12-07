import { type LeaderboardPricing, type LeaderboardSwap, scorePoints } from "../leaderboard";
import { type Address, getAddress } from "viem";

/**
 * Season 0: the Points every wallet had earned by the cutoff, as Krystals 1:1.
 *
 * Points are the Score the leaderboard ranked by until Season 1 (`scorePoints` in utils/leaderboard.ts,
 * also behind the portfolio's Points card then), evaluated as of the cutoff: swaps opened at or after it
 * are left out, and a swap that closed after it counts as still open at it. Run on the same rows and
 * prices, this returns exactly the Points the app showed at the cutoff.
 *
 * Pure and import-light so `season0.test.ts` runs under plain tsx.
 */

/** KTK has 18 decimals. */
export const KRYSTAL_DECIMALS = 18;
/** Krystals keep six decimals of a point; the remaining digits are zero. */
const POINT_PRECISION = 1_000_000;
const UNIT_PER_PRECISION = 10n ** BigInt(KRYSTAL_DECIMALS) / BigInt(POINT_PRECISION);

/** Points (a float) to KTK units, floored to six decimals so the conversion is exact and repeatable. */
export function pointsToKrystals(points: number): bigint {
  if (!Number.isFinite(points) || points < 0) throw new Error(`Invalid points value: ${points}`);
  const scaled = Math.floor(points * POINT_PRECISION);
  if (!Number.isSafeInteger(scaled)) throw new Error(`Points value too large to convert exactly: ${points}`);
  return BigInt(scaled) * UNIT_PER_PRECISION;
}

/**
 * The swaps as they stood at `cutoffSec`: only those opened before it, and any that closed after it
 * (or report no close time) put back to open, so the scorer accrues them up to the cutoff.
 */
export function swapsAsOf(swaps: readonly LeaderboardSwap[], cutoffSec: number): LeaderboardSwap[] {
  return swaps
    .filter(swap => swap.entryTimestamp < cutoffSec)
    .map(swap =>
      swap.status !== "open" && (swap.closedTimestamp === null || swap.closedTimestamp > cutoffSec)
        ? { ...swap, status: "open", closedTimestamp: null }
        : swap,
    );
}

export interface Season0Options {
  cutoffSec: number;
  /** Mainnet wallets that earn nothing (team, treasury, deployer), lowercased. */
  exclude?: ReadonlySet<string>;
  /**
   * Mainnet wallet (lowercased) → Base recipient, for wallets that cannot receive at the same
   * address on Base (a Safe or other contract wallet not deployed there). Several wallets may map
   * to one recipient; their Krystals add up.
   */
  recipients?: ReadonlyMap<string, Address>;
}

export interface Season0Account {
  /** Base recipient, lowercased. */
  account: string;
  /** Mainnet wallets credited to it, lowercased and sorted. */
  sources: string[];
  points: number;
  /** KTK units (18 decimals). */
  krystals: bigint;
}

export interface Season0Result {
  /** Recipients with a non-zero balance, most Krystals first, then by address. */
  accounts: Season0Account[];
  /** Excluded wallets and the Points they would have had, for the published record. */
  excluded: { trader: string; points: number }[];
  totalKrystals: bigint;
}

export function buildSeason0(
  swaps: readonly LeaderboardSwap[],
  pricing: LeaderboardPricing,
  { cutoffSec, exclude = new Set(), recipients = new Map() }: Season0Options,
): Season0Result {
  const entries = scorePoints(swapsAsOf(swaps, cutoffSec), pricing, cutoffSec);

  const byRecipient = new Map<string, Season0Account>();
  const excluded: Season0Result["excluded"] = [];
  for (const entry of entries) {
    if (exclude.has(entry.trader)) {
      excluded.push({ trader: entry.trader, points: entry.score });
      continue;
    }
    const krystals = pointsToKrystals(entry.score);
    if (krystals === 0n) continue;
    const mapped = recipients.get(entry.trader);
    const account = (mapped ? getAddress(mapped) : getAddress(entry.trader)).toLowerCase();
    const row = byRecipient.get(account) ?? { account, sources: [], points: 0, krystals: 0n };
    row.sources.push(entry.trader);
    row.points += entry.score;
    row.krystals += krystals;
    byRecipient.set(account, row);
  }

  const accounts = [...byRecipient.values()];
  for (const row of accounts) row.sources.sort();
  accounts.sort((a, b) =>
    a.krystals !== b.krystals
      ? b.krystals > a.krystals
        ? 1
        : -1
      : a.account < b.account
        ? -1
        : a.account > b.account
          ? 1
          : 0,
  );
  excluded.sort((a, b) => (a.trader < b.trader ? -1 : a.trader > b.trader ? 1 : 0));

  return { accounts, excluded, totalKrystals: accounts.reduce((sum, row) => sum + row.krystals, 0n) };
}
