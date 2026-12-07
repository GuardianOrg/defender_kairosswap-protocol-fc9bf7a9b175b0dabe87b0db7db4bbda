/**
 * LP net rate exposure.
 *
 * An LP funds pools, and every pool is the counterparty to every swap in its market.
 * A BUY_FIXED market's pool receives fixed and pays floating on each swap, so it
 * loses when the floating rate rises (short the rate). A BUY_FLOATING market's pool
 * is the mirror image (long the rate). Within one pool every swap points the same
 * way, so nothing nets inside a pool; netting happens only across the pools one LP
 * holds, and only between pools that settle on the same underlying rate.
 *
 * A swap settles on the floating index growth over its term, paid once at maturity,
 * with no discounting. The days already elapsed are locked in; what remains at risk
 * is the growth over the remaining days. So a position's sensitivity to a 1bp move in
 * the rate sustained over the rest of its life is sign × notional × remaining days,
 * with no dependence on its entry rates, and the natural object is a PROFILE: how
 * much signed notional is still alive at each future instant. DV01 (value of one
 * basis point over the whole remaining life) is the area under that profile ÷ 365 × 1e-4.
 *
 * Convention note (SwapFormulas.deriveRateFromIndex). SpotRate and SpotCompoundRate
 * pay notional × (CRT_T − CRT_entry) / year, linear in the rate path, so the formula
 * above is exact. Cumulative pays notional × (I_T / I_entry − 1): a 1bp move over the
 * remaining days changes it by notional × (I_T / I_entry) × remaining / year × 1bp, so a
 * swap that has already accrued more growth is slightly more sensitive. The caller passes
 * `growth` = I_now / I_entry per swap; the remaining-growth part (≤ rate × remaining / year,
 * about 1% at 90 days and 5%) is left at first order.
 *
 * Everything here is unit-agnostic: notionals are plain numbers in whatever unit the
 * caller chooses (token units or USD), and the outputs come back in the same unit.
 */

/** 0 = BUY_FIXED (pool short the rate), 1 = BUY_FLOATING (pool long the rate). Mirrors Types.RateType. */
export type RateType = 0 | 1;

export interface ExposureSwap {
  marketId: string;
  /** Notional in the caller's unit. */
  notional: number;
  entryTimestamp: number;
  swapTerm: number;
  /**
   * Index growth since entry, currentIndex / entryIndex, for markets settled on the Cumulative
   * convention; omit (= 1) for SpotRate and SpotCompoundRate. See the convention note above.
   */
  growth?: number;
}

export interface ExposurePool {
  marketId: string;
  /** Pools that settle on the same underlying rate share a key (e.g. the reference-rate oracle address). */
  rateKey: string;
  rateType: RateType;
  /** This LP's fraction of the pool, 0..1 (shares ÷ totalShares). */
  share: number;
  /** Fraction of the pool's capacity currently consumed, 0..1, display only. */
  utilization?: number;
}

/** A step in a profile: from `t` onward (until the next point) the signed notional alive is `net`. */
export interface ProfilePoint {
  t: number;
  net: number;
}

export interface PoolExposure {
  marketId: string;
  rateKey: string;
  rateType: RateType;
  share: number;
  utilization?: number;
  /** Gross notional open in the pool right now (all swaps, whole pool). */
  poolOpenNotional: number;
  /** Signed, share-weighted: what this LP carries from this pool right now. */
  lpNetNotional: number;
  /** Share-weighted DV01 contribution, signed. */
  lpDv01: number;
  openSwaps: number;
}

export interface RateExposure {
  rateKey: string;
  pools: PoolExposure[];
  /** Signed net notional alive per future instant, share-weighted, summed over this rate's pools. */
  profile: ProfilePoint[];
  /** Net signed notional right now. */
  netNow: number;
  /** Area under the profile ÷ 365 × 1e-4: value of a 1bp move in the remaining-term average. Signed. */
  dv01: number;
  /** Σ |pool DV01| — what the LP carries if the two sides of this rate did not offset. */
  grossDv01: number;
  /** Timestamp at which the last position on this rate matures. */
  lastMaturity: number;
}

export interface LpExposure {
  rates: RateExposure[];
  /** Σ |per-rate DV01|: what the LP carries if every rate moved independently against them. */
  grossDv01: number;
  /** Σ signed per-rate DV01: what the LP carries if every rate moved as one. */
  netIfTogetherDv01: number;
}

export const SECONDS_PER_YEAR = 365 * 86_400;
export const ONE_BP = 1e-4;

/** +1 when the pool gains from a rate rise, −1 when it loses. */
export const poolSign = (rateType: RateType): 1 | -1 => (rateType === 1 ? 1 : -1);

export const maturityOf = (s: ExposureSwap): number => s.entryTimestamp + s.swapTerm;

/**
 * Signed, share-weighted step profile for one pool: the notional still alive after each
 * maturity. Swaps already matured (maturity ≤ now) are ignored. The first point is at
 * `now`; the last point has net 0 at the final maturity.
 */
export function poolProfile(pool: ExposurePool, swaps: ExposureSwap[], now: number): ProfilePoint[] {
  const alive = swaps.filter(s => s.marketId === pool.marketId && maturityOf(s) > now);
  const weight = poolSign(pool.rateType) * pool.share;
  const size = (s: ExposureSwap) => s.notional * (s.growth ?? 1);
  let net = alive.reduce((acc, s) => acc + size(s), 0) * weight;
  const points: ProfilePoint[] = [{ t: now, net }];
  const byMaturity = [...alive].sort((a, b) => maturityOf(a) - maturityOf(b));
  for (const s of byMaturity) {
    net -= size(s) * weight;
    const t = maturityOf(s);
    const last = points[points.length - 1];
    if (last.t === t) last.net = net;
    else points.push({ t, net });
  }
  // Ensure the final step is exactly zero (floating-point drift).
  if (points.length > 1) points[points.length - 1].net = 0;
  return points;
}

/** Sum step profiles: the union of breakpoints, net added at each. */
export function sumProfiles(profiles: ProfilePoint[][]): ProfilePoint[] {
  const times = Array.from(new Set(profiles.flatMap(p => p.map(pt => pt.t)))).sort((a, b) => a - b);
  return times.map(t => ({
    t,
    net: profiles.reduce((acc, p) => acc + netAt(p, t), 0),
  }));
}

/** Value of a step profile at time t (the net of the last point with t' ≤ t; 0 before the first). */
export function netAt(profile: ProfilePoint[], t: number): number {
  let value = 0;
  for (const pt of profile) {
    if (pt.t > t) break;
    value = pt.net;
  }
  return value;
}

/** Area under a step profile ÷ year × 1bp — the DV01 over the whole remaining life. */
export function profileDv01(profile: ProfilePoint[]): number {
  let area = 0;
  for (let i = 0; i + 1 < profile.length; i++) {
    area += profile[i].net * (profile[i + 1].t - profile[i].t);
  }
  return (area / SECONDS_PER_YEAR) * ONE_BP;
}

export function computeLpExposure(pools: ExposurePool[], swaps: ExposureSwap[], now: number): LpExposure {
  const byRate = new Map<string, { pools: PoolExposure[]; profiles: ProfilePoint[][] }>();

  for (const pool of pools) {
    const profile = poolProfile(pool, swaps, now);
    const openSwaps = swaps.filter(s => s.marketId === pool.marketId && maturityOf(s) > now);
    const poolOpenNotional = openSwaps.reduce((acc, s) => acc + s.notional, 0);
    const exposure: PoolExposure = {
      marketId: pool.marketId,
      rateKey: pool.rateKey,
      rateType: pool.rateType,
      share: pool.share,
      utilization: pool.utilization,
      poolOpenNotional,
      lpNetNotional: profile[0]?.net ?? 0,
      lpDv01: profileDv01(profile),
      openSwaps: openSwaps.length,
    };
    const bucket = byRate.get(pool.rateKey) ?? { pools: [], profiles: [] };
    bucket.pools.push(exposure);
    bucket.profiles.push(profile);
    byRate.set(pool.rateKey, bucket);
  }

  const rates: RateExposure[] = Array.from(byRate.entries()).map(([rateKey, { pools: ps, profiles }]) => {
    const profile = sumProfiles(profiles);
    return {
      rateKey,
      pools: ps,
      profile,
      netNow: profile[0]?.net ?? 0,
      dv01: profileDv01(profile),
      grossDv01: ps.reduce((acc, p) => acc + Math.abs(p.lpDv01), 0),
      lastMaturity: profile.length ? profile[profile.length - 1].t : now,
    };
  });

  return {
    rates,
    grossDv01: rates.reduce((acc, r) => acc + Math.abs(r.dv01), 0),
    netIfTogetherDv01: rates.reduce((acc, r) => acc + r.dv01, 0),
  };
}

/**
 * What it would take to fully offset this rate's exposure by supplying to the pool on the
 * other side. Ownership is unbounded (a deposit dilutes everyone else), but the offset a
 * pool can give is capped by its total open notional, so a full hedge may be out of reach
 * until traders consume more of that pool.
 *
 * Only defined for exactly two pools on the rate (one per side); null otherwise or when
 * nothing is open on the larger side.
 */
export interface HedgePlan {
  /** The pool to add to. */
  targetMarketId: string;
  /** Ownership of the target pool at which the two sides cancel exactly (may exceed 1). */
  requiredShare: number;
  /** Whether that ownership is strictly below 100% (reachable by a finite deposit while others hold shares). */
  reachable: boolean;
  /** Best hedged fraction (same definition as the Hedged statistic) with the target pool fully owned, 0..1. */
  maxHedged: number;
  /** Hedged fraction today, 0..1. */
  hedgedNow: number;
}

export function hedgePlan(rate: RateExposure): HedgePlan | null {
  if (rate.pools.length !== 2) return null;
  const [a, b] = rate.pools;
  if (a.rateType === b.rateType) return null;
  // The larger exposure (by |DV01|) is the one to offset; the other pool is the target.
  const [big, target] = Math.abs(a.lpDv01) >= Math.abs(b.lpDv01) ? [a, b] : [b, a];
  if (big.lpDv01 === 0) return null;
  const gross = Math.abs(a.lpDv01) + Math.abs(b.lpDv01);
  const hedgedNow = gross > 0 ? 1 - Math.abs(a.lpDv01 + b.lpDv01) / gross : 0;
  // Target pool's DV01 at full ownership = its per-share DV01 × 1.
  const targetFullDv01 = target.share > 0 ? Math.abs(target.lpDv01) / target.share : 0;
  if (targetFullDv01 === 0) {
    return { targetMarketId: target.marketId, requiredShare: Infinity, reachable: false, maxHedged: 0, hedgedNow };
  }
  const requiredShare = Math.abs(big.lpDv01) / targetFullDv01;
  // Same definition as the displayed Hedged statistic (1 − |net| / gross), evaluated with the target
  // pool fully owned: net = |big| − t, gross = |big| + t → hedged = 2t / (|big| + t). Exactly 1 when
  // the target can be sized to cancel |big| (reachable).
  const bigAbs = Math.abs(big.lpDv01);
  const maxHedged = targetFullDv01 >= bigAbs ? 1 : (2 * targetFullDv01) / (bigAbs + targetFullDv01);
  // Strictly below 100%: while any other LP holds shares, no finite deposit reaches full ownership.
  return { targetMarketId: target.marketId, requiredShare, reachable: requiredShare < 1, maxHedged, hedgedNow };
}

/**
 * Shares to mint so that ownership of a pool rises from `shares / totalShares` to `targetShare`
 * (< 1): a deposit of D shares gives (S + D) / (T + D) = target → D = (target·T − S) / (1 − target).
 */
export function sharesToReachOwnership(shares: number, totalShares: number, targetShare: number): number {
  if (targetShare >= 1) return Infinity;
  return Math.max(0, (targetShare * totalShares - shares) / (1 - targetShare));
}
