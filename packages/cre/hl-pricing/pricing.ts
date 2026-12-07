/**
 * Hyperliquid BTC funding: the per-tenor center the fixed leg is quoted around, as specified in
 * research/hyperliquid_funding/hyperliquid_funding_oracle_pipeline_note.md, with that study's
 * quote_today.py as the answer key. Pure bigint fixed point: every rate is an annualized
 * fraction in WAD (0.0833e18 = 8.33% a year).
 */
import { WAD } from "./decimal";

export const MS_PER_HOUR = 3_600_000n;
export const MS_PER_DAY = 86_400_000n;
const HOURS_PER_YEAR = 8760n;
const DAYS_PER_YEAR = 365n;

export const TENORS = [30, 60, 90] as const;
export type Tenor = (typeof TENORS)[number];

/** Venue spread: mean of hourly (Hyperliquid − basis venue funding) over 90 days, on at least 70% of them. */
export const SPREAD_WINDOW_HOURS = 2160n;
export const SPREAD_MIN_HOURS = 1512n;
/** A gap in Hyperliquid's hourly prints is interpolated for at most its first 3 hours. */
export const HL_MAX_FILLED_HOURS = 3n;
/**
 * A funding print stands for the following hours, up to this age (Binance prints every 8h).
 * Model check: 15 reproduces quote_today.py, whose two forward-fills let the last Binance print
 * cover 15 hours; it only matters while prints are missing.
 */
export const FUNDING_PRINT_MAX_AGE_HOURS = 15n;
/** A future in its last 7 days is not used for basis. */
export const BASIS_MIN_DAYS = 7n;
/** A Boros contract in its last 3 days, or with no trade in 24 hours, is not used. */
export const BOROS_MIN_DAYS = 3n;
/** With no bracket around 30 days, one Boros contract within 20-45 days is used as is. */
export const BOROS_NEAREST_MIN_DAYS = 20n;
export const BOROS_NEAREST_MAX_DAYS = 45n;
/** Boros lists a dollar-stable and a BTC-collateralized market per maturity; the dollar one is deep. */
export const BOROS_PREFERRED_TOKEN_ID = 3;
/** The rate funding prints when the perp trades at spot: 0.01% per 8 hours. */
export const REVERSION_ANCHOR_WAD = 1095n * 10n ** 14n;
const REVERSION_BETA_BPS: Record<Tenor, bigint> = { 30: 3000n, 60: 2000n, 90: 2000n };

// ── Funding series ──────────────────────────────────────────────────────

export type HourlyRate = { timeMs: bigint; rateWad: bigint };
export type FundingPrint = { timeMs: bigint; rateWad: bigint; intervalHours: bigint };

/**
 * Hyperliquid hourly prints → annualized rate per hour index. Prints carry millisecond jitter
 * and are bucketed by hour (averaged if an hour has two); a gap between two known hours is
 * linearly interpolated for at most its first `HL_MAX_FILLED_HOURS` hours.
 */
export function hyperliquidHourlyApr(prints: readonly HourlyRate[]): Map<bigint, bigint> {
  const buckets = new Map<bigint, { sum: bigint; n: bigint }>();
  for (const p of prints) {
    const hour = p.timeMs / MS_PER_HOUR;
    const b = buckets.get(hour) ?? { sum: 0n, n: 0n };
    buckets.set(hour, { sum: b.sum + p.rateWad, n: b.n + 1n });
  }
  const hours = [...buckets.keys()].sort((a, b) => (a < b ? -1 : 1));
  const apr = new Map<bigint, bigint>();
  for (const h of hours) {
    const b = buckets.get(h)!;
    apr.set(h, (b.sum * HOURS_PER_YEAR) / b.n);
  }
  for (let i = 0; i + 1 < hours.length; i++) {
    const [a, z] = [hours[i], hours[i + 1]];
    const [va, vz] = [apr.get(a)!, apr.get(z)!];
    const span = z - a;
    for (let k = 1n; k < span && k <= HL_MAX_FILLED_HOURS; k++) apr.set(a + k, va + ((vz - va) * k) / span);
  }
  return apr;
}

/** Annualized funding rate in effect at each hour: the latest print at or before it, if recent enough. */
function fundingAprAt(prints: readonly FundingPrint[]): (hour: bigint) => bigint | null {
  const byHour: { hour: bigint; apr: bigint }[] = [];
  for (const p of [...prints].sort((a, b) => (a.timeMs < b.timeMs ? -1 : 1))) {
    const hour = p.timeMs / MS_PER_HOUR;
    if (byHour.length > 0 && byHour[byHour.length - 1].hour === hour) continue; // first print of an hour wins
    byHour.push({ hour, apr: (p.rateWad * 24n * DAYS_PER_YEAR) / p.intervalHours });
  }
  return (hour) => {
    let lo = 0;
    let hi = byHour.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (byHour[mid].hour <= hour) [found, lo] = [mid, mid + 1];
      else hi = mid - 1;
    }
    if (found < 0 || hour - byHour[found].hour > FUNDING_PRINT_MAX_AGE_HOURS) return null;
    return byHour[found].apr;
  };
}

/** Mean of (Hyperliquid − venue funding) over the 90 days ending at `asOfHour`; null below 70% coverage. */
export function venueSpread(
  hlApr: ReadonlyMap<bigint, bigint>,
  venue: readonly FundingPrint[],
  asOfHour: bigint,
): bigint | null {
  const venueAt = fundingAprAt(venue);
  let sum = 0n;
  let n = 0n;
  for (let h = asOfHour - SPREAD_WINDOW_HOURS + 1n; h <= asOfHour; h++) {
    const hl = hlApr.get(h);
    const v = venueAt(h);
    if (hl === undefined || v === null) continue;
    sum += hl - v;
    n++;
  }
  return n >= SPREAD_MIN_HOURS ? sum / n : null;
}

/**
 * The hour the spread window ends: the venue's latest print, or Hyperliquid's if earlier. The
 * Binance archive is monthly, so the window can end up to a month back (agreed with the model).
 */
export function spreadEndHour(hlAsOfHour: bigint, venue: readonly FundingPrint[]): bigint | null {
  if (venue.length === 0) return null;
  const latest = venue.reduce((a, p) => (p.timeMs > a ? p.timeMs : a), venue[0].timeMs) / MS_PER_HOUR;
  return latest < hlAsOfHour ? latest : hlAsOfHour;
}

/** Mean Hyperliquid rate over the 24 hours ending at `asOfHour`; null unless all 24 are known. */
export function trailing24hMean(hlApr: ReadonlyMap<bigint, bigint>, asOfHour: bigint): bigint | null {
  let sum = 0n;
  for (let h = asOfHour - 23n; h <= asOfHour; h++) {
    const v = hlApr.get(h);
    if (v === undefined) return null;
    sum += v;
  }
  return sum / 24n;
}

// ── Term rates ──────────────────────────────────────────────────────────

/** Linear in time-to-maturity between the two points around `target`, flat outside them. */
function interpolate(points: readonly { ttmMs: bigint; rateWad: bigint }[], targetMs: bigint): bigint {
  const first = points[0];
  const last = points[points.length - 1];
  if (targetMs <= first.ttmMs) return first.rateWad;
  if (targetMs >= last.ttmMs) return last.rateWad;
  const i = points.findIndex((p) => p.ttmMs >= targetMs);
  const [a, b] = [points[i - 1], points[i]];
  return a.rateWad + ((b.rateWad - a.rateWad) * (targetMs - a.ttmMs)) / (b.ttmMs - a.ttmMs);
}

export type Future = { expiryMs: bigint; priceWad: bigint };

/**
 * Futures basis at `tenorDays`: per future (F / S − 1) × 365 / days to expiry, then
 * interpolated across futures. A future in its last `BASIS_MIN_DAYS` is ignored.
 */
export function basisAtTenor(
  futures: readonly Future[],
  spotWad: bigint,
  timeMs: bigint,
  tenorDays: bigint,
): bigint | null {
  const points = futures
    .map((f) => ({ ttmMs: f.expiryMs - timeMs, priceWad: f.priceWad }))
    .filter((f) => f.ttmMs >= BASIS_MIN_DAYS * MS_PER_DAY)
    .sort((a, b) => (a.ttmMs < b.ttmMs ? -1 : 1))
    .map((f) => ({
      ttmMs: f.ttmMs,
      rateWad: ((f.priceWad - spotWad) * DAYS_PER_YEAR * MS_PER_DAY * WAD) / (spotWad * f.ttmMs),
    }));
  return points.length === 0 ? null : interpolate(points, tenorDays * MS_PER_DAY);
}

/**
 * Model check: live, `aprWad` is read from the markets API's `data.lastTradedApr` (it equals the
 * hourly candle close the study uses) and `volume24h` from `data.volume24h` (the study sums 24
 * hourly candle volumes).
 */
export type BorosMarket = { tokenId: number; maturityMs: bigint; aprWad: bigint; volume24h: bigint };

/**
 * Boros implied rate at a constant 30 days: the two usable contracts around 30 days
 * interpolated, else one usable contract within 20-45 days, else null. Dollar-collateral
 * markets are used whenever one is usable.
 */
export function boros30d(markets: readonly BorosMarket[], nowMs: bigint): bigint | null {
  const target = 30n * MS_PER_DAY;
  const usable = markets.filter(
    (m) => m.aprWad !== 0n && m.volume24h > 0n && m.maturityMs - nowMs >= BOROS_MIN_DAYS * MS_PER_DAY,
  );
  const preferred = usable.filter((m) => m.tokenId === BOROS_PREFERRED_TOKEN_ID);
  const seen = new Set<bigint>();
  const pool = (preferred.length > 0 ? preferred : usable)
    .filter((m) => !seen.has(m.maturityMs) && seen.add(m.maturityMs))
    .map((m) => ({ ttmMs: m.maturityMs - nowMs, rateWad: m.aprWad }))
    .sort((a, b) => (a.ttmMs < b.ttmMs ? -1 : 1));
  if (pool.length === 0) return null;

  if (pool[0].ttmMs <= target && pool[pool.length - 1].ttmMs >= target) return interpolate(pool, target);
  const abs = (x: bigint) => (x < 0n ? -x : x);
  const nearest = pool.reduce((a, b) => (abs(b.ttmMs - target) < abs(a.ttmMs - target) ? b : a));
  const inRange =
    nearest.ttmMs >= BOROS_NEAREST_MIN_DAYS * MS_PER_DAY && nearest.ttmMs <= BOROS_NEAREST_MAX_DAYS * MS_PER_DAY;
  return inRange ? nearest.rateWad : null;
}

// ── Centers ─────────────────────────────────────────────────────────────

export type CenterSource = "boros" | "basis+spread" | "midpoint" | "reversion";
export type Center = { rateWad: bigint; source: CenterSource };

export type CenterInputs = {
  boros30: bigint | null;
  basis30: bigint | null;
  basis90: bigint | null;
  spread: bigint | null;
  hl24hMean: bigint | null;
  /**
   * Boros is set aside when it differs from 30d basis + spread by more than this; null = no check.
   * Model check: the note leaves the threshold to be set from the history of the gap.
   */
  borosMaxGapWad: bigint | null;
};

/** 24-hour mean moved part of the way toward the anchor: anchor + β × (mean − anchor). */
export function reversionCenter(hl24hMean: bigint, tenor: Tenor): bigint {
  return REVERSION_ANCHOR_WAD + (REVERSION_BETA_BPS[tenor] * (hl24hMean - REVERSION_ANCHOR_WAD)) / 10_000n;
}

/**
 * 30d: Boros, else 30d basis + spread, else reversion. 90d: 90d basis + spread, else reversion.
 * 60d: the midpoint of the 30d and 90d centers, or reversion when 90d has fallen back to it
 * (no basis venue is available).
 * Model check: with Boros up and no basis venue this gives 60d reversion, not the midpoint of
 * Boros and the 90d reversion; the note lists reversion as 60d's last fallback.
 */
export function computeCenters(inputs: CenterInputs): Record<Tenor, Center> {
  const reversion = (tenor: Tenor): Center => {
    if (inputs.hl24hMean === null) throw new Error(`no ${tenor}d center: market inputs and the 24h mean are missing`);
    return { rateWad: reversionCenter(inputs.hl24hMean, tenor), source: "reversion" };
  };
  const plusSpread = (basis: bigint | null) =>
    basis === null || inputs.spread === null ? null : basis + inputs.spread;

  const basisSpread30 = plusSpread(inputs.basis30);
  const borosSuspect =
    inputs.boros30 !== null &&
    basisSpread30 !== null &&
    inputs.borosMaxGapWad !== null &&
    (inputs.boros30 > basisSpread30 ? inputs.boros30 - basisSpread30 : basisSpread30 - inputs.boros30) >
      inputs.borosMaxGapWad;

  const c30: Center =
    inputs.boros30 !== null && !borosSuspect
      ? { rateWad: inputs.boros30, source: "boros" }
      : basisSpread30 !== null
        ? { rateWad: basisSpread30, source: "basis+spread" }
        : reversion(30);
  const basisSpread90 = plusSpread(inputs.basis90);
  const c90: Center = basisSpread90 !== null ? { rateWad: basisSpread90, source: "basis+spread" } : reversion(90);
  const c60: Center =
    c90.source === "reversion" ? reversion(60) : { rateWad: (c30.rateWad + c90.rateWad) / 2n, source: "midpoint" };
  return { 30: c30, 60: c60, 90: c90 };
}
