import fs from "fs";
import type { BookName } from "./books";

/**
 * The market maker's strategy (orderbook-make): what it forecasts, how wide and deep it quotes, and the
 * limits on its risk. Edit the defaults here, or pass a JSON file to orderbook-make with --strategy:
 *
 *   { "default": { "maxDailyLoss": 10 }, "compound": { "collateralBudget": 25 } }
 *
 * Each key overrides the one below it: the file's book entry, the file's "default", BOOK_STRATEGY's
 * book entry, DEFAULT_STRATEGY. Amounts are whole USDC; rates are annual.
 */

/**
 * A goodTill must be at least the book's MIN_ORDER_LIFETIME (15 minutes) past the block that places it;
 * the extra minute covers the transaction landing a few blocks after the bot reads the time.
 */
export const MIN_QUOTE_LIFETIME_MINUTES = 16;

export const PAY_FIXED = 0;
export const RECEIVE_FIXED = 1;
export type Side = typeof PAY_FIXED | typeof RECEIVE_FIXED;

/** Trailing windows a forecast can weight, in hours. */
export const TWAR_WINDOWS = { twar1h: 1, twar6h: 6, twar24h: 24, twar7d: 168 } as const;
export type ForecastInput = "spot" | keyof typeof TWAR_WINDOWS;
/** A forecast of the rate a fill settles on: weights over the spot rate and trailing TWARs, summing to 1. */
export type ForecastWeights = Partial<Record<ForecastInput, number>>;

export type Strategy = {
  forecast: ForecastWeights;
  /**
   * How far the realized rate typically lands from the forecast (σ), in bp per year, by time left in the
   * series: each entry covers up to `hoursLeft`. From orderbook-backtest, for the same forecast.
   */
  sigma: { hoursLeft: number; bp: number }[];
  /**
   * Quotes per side, nearest first: each one's edge from the forecast in σ (0 is the nearest tick) and
   * its share of the side's collateral (weights, in any units).
   */
  ladder: { sigma: number; weight: number }[];
  /**
   * Margin the bot may use in a series, USDC: its position plus its quotes. The book margins a bid's loss
   * at the low end of the band and an ask's at the high end, so each side's quotes can use the budget the
   * position leaves at that end: a position losing at one end leaves less there, and more at the other.
   * The bot re-quotes to keep it in use. A series can never lose more than the collateral in it.
   */
  collateralBudget: number;
  /**
   * Collateral kept deposited on top of the budget, as a fraction of it: room for the margin to drift
   * between quoting and filling. Short of it (a wallet that cannot cover it), the budget shrinks to fit.
   */
  depositBuffer: number;
  /** Largest position, USDC notional. The side that adds to it is quoted only up to here. */
  maxPosition: number;
  /**
   * How far the ladder slides at maxPosition, in σ, toward the side that brings the position back: the
   * levels it pushes past the forecast (the unprofitable ones) are only ever on that side.
   */
  lean: number;
  /**
   * Loss in a series (a day, or a week on a 7-day book), the position marked at the forecast, in USDC. Past
   * it the bot quotes only the side that reduces the position, and only up to its size.
   */
  maxDailyLoss: number;
  /** Re-quote when the ladder's centre moves this many ticks, a quote fills, or every requoteMinutes. */
  requoteTicks: number;
  requoteMinutes: number;
  /**
   * Each quote's goodTill, minutes after it is placed: the dead man's switch. While the bot runs it
   * replaces its quotes every requoteMinutes, before they lapse; if it stops, they stop filling within
   * this long instead of resting at stale prices. At least MIN_QUOTE_LIFETIME_MINUTES, and longer than
   * requoteMinutes.
   */
  quoteLifetimeMinutes: number;
};

/**
 * Aave USDC borrow, 1h/24h blend (orderbook-backtest, 90 series to 2026-10-29): within 0.6 bp of the spot
 * blend's RMSE, and a borrow must be held for an hour to move it, not just until the next quote.
 */
export const DEFAULT_STRATEGY: Strategy = {
  forecast: { twar1h: 0.5, twar24h: 0.5 },
  sigma: [
    { hoursLeft: 6, bp: 11.9 },
    { hoursLeft: 12, bp: 18.4 },
    { hoursLeft: 18, bp: 18.4 },
    { hoursLeft: 24, bp: 16.3 },
  ],
  // Six prices a side, evenly spaced out to 0.5σ, each a step bigger than the one inside it.
  ladder: [
    { sigma: 0, weight: 1 },
    { sigma: 0.1, weight: 2 },
    { sigma: 0.2, weight: 3 },
    { sigma: 0.3, weight: 4 },
    { sigma: 0.4, weight: 5 },
    { sigma: 0.5, weight: 6 },
  ],
  collateralBudget: 50,
  depositBuffer: 0.25,
  maxPosition: 5_000_000,
  lean: 1,
  maxDailyLoss: 15,
  requoteTicks: 2,
  requoteMinutes: 15,
  quoteLifetimeMinutes: 30,
};

export const BOOK_STRATEGY: Record<BookName, Partial<Strategy>> = {
  aave: { collateralBudget: 60 },
  // Compound USDC borrow, the default's 1h/24h blend: it scored best here too (orderbook-backtest, 90 series to
  // 2026-10-29). Past its kink one borrow moves the spot rate by points, so a forecast with spot would follow it.
  compound: {
    collateralBudget: 40,
    sigma: [
      { hoursLeft: 6, bp: 65.0 },
      { hoursLeft: 12, bp: 76.6 },
      { hoursLeft: 18, bp: 80.9 },
      { hoursLeft: 24, bp: 78.2 },
    ],
  },
  // The 7-day books, the daily books' 1h/24h blend (orderbook-backtest, 53 weekly series to 2026-10-29): within
  // 1 bp (Aave) and 4 bp (Compound) of the best RMSE, and the closest near expiry, where the ladder is tightest.
  aave7d: {
    collateralBudget: 60,
    sigma: [
      { hoursLeft: 6, bp: 20.7 },
      { hoursLeft: 12, bp: 30.9 },
      { hoursLeft: 24, bp: 38.8 },
      { hoursLeft: 48, bp: 31.4 },
      { hoursLeft: 72, bp: 33.1 },
      { hoursLeft: 96, bp: 27.6 },
      { hoursLeft: 120, bp: 20.4 },
      { hoursLeft: 144, bp: 19.3 },
      { hoursLeft: 168, bp: 24.0 },
    ],
  },
  // Sigma from the 90 days to 2026-11-03, pooled over all seven expiry weekdays. Leaving out 10-22 to 11-02 lowers it
  // by 3-13 bp, so this is mostly Compound's usual level, not that spike's.
  compound7d: {
    collateralBudget: 40,
    sigma: [
      { hoursLeft: 6, bp: 72.7 },
      { hoursLeft: 12, bp: 83.2 },
      { hoursLeft: 24, bp: 81.9 },
      { hoursLeft: 48, bp: 82.1 },
      { hoursLeft: 72, bp: 81.4 },
      { hoursLeft: 96, bp: 85.0 },
      { hoursLeft: 120, bp: 88.1 },
      { hoursLeft: 144, bp: 91.5 },
      { hoursLeft: 168, bp: 92.7 },
    ],
  },
  // HL BTC funding: the last hour alone is too noisy to forecast with, so the 24h TWAR.
  funding: {
    forecast: { twar24h: 1 },
    sigma: [
      { hoursLeft: 6, bp: 468.2 },
      { hoursLeft: 12, bp: 412.7 },
      { hoursLeft: 18, bp: 354.6 },
      { hoursLeft: 24, bp: 326.8 },
    ],
  },
  // HL ETH funding, the 1h/24h blend: RMSE 448 bp against the 24h TWAR's 515 (orderbook-backtest, 365 series to
  // 2026-11-05). Its own forecast, so a default one fitted to Aave can't stand in for it.
  ethfunding: {
    forecast: { twar1h: 0.5, twar24h: 0.5 },
    sigma: [
      { hoursLeft: 6, bp: 449.2 },
      { hoursLeft: 12, bp: 473.3 },
      { hoursLeft: 18, bp: 433.2 },
      { hoursLeft: 24, bp: 432.7 },
    ],
  },
};

/** The book's strategy: the defaults, overridden by `file` (see the top of this file) when given. */
/** Most levels a side: the re-quote multicall places two sides of them in one transaction. */
export const MAX_LADDER_LEVELS = 12;
/** Least deposit buffer: room for the margin to drift between quoting and filling. */
export const MIN_DEPOSIT_BUFFER = 0.05;

export function loadStrategy(book: BookName, file?: string): Strategy {
  const overrides = file ? (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, Partial<Strategy>>) : {};
  return strategyFrom(book, overrides);
}

/**
 * Settings fitted to one book's rate (orderbook-backtest). A sheet's or file's default never replaces a
 * book's own from BOOK_STRATEGY: a book whose rate moves 40 times more would quote at the other's width.
 */
const CALIBRATED = ["forecast", "sigma"] as const;

/** The book's strategy from overrides keyed as in a --strategy file (default, or a book). */
export function strategyFrom(book: BookName, overrides: Record<string, Partial<Strategy>>): Strategy {
  checkOverrideKeys(overrides);
  for (const key of CALIBRATED)
    if (BOOK_STRATEGY[book][key] && overrides.default?.[key] && !overrides[book]?.[key])
      throw new Error(
        `${book} strategy: default sets ${key}, which would replace ${book}'s own; set ${key} for ${book} as well`,
      );
  const strategy: Strategy = {
    ...DEFAULT_STRATEGY,
    ...BOOK_STRATEGY[book],
    ...overrides.default,
    ...overrides[book],
  };
  validate(strategy, book);
  return strategy;
}

/**
 * Throws on a strategy file entry the bot would silently ignore: an unknown book, or a misspelt setting
 * (which would leave the default in force).
 */
function checkOverrideKeys(overrides: Record<string, unknown>) {
  const books = ["default", ...Object.keys(BOOK_STRATEGY)];
  const settings = Object.keys(DEFAULT_STRATEGY);
  for (const [entry, value] of Object.entries(overrides)) {
    if (!books.includes(entry)) throw new Error(`strategy file: unknown entry "${entry}" (${books.join(", ")})`);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error(`strategy file: "${entry}" must be an object of settings`);
    for (const key of Object.keys(value))
      if (!settings.includes(key)) throw new Error(`strategy file: "${entry}" has unknown setting "${key}"`);
  }
}

/** A finite number: JSON strings, null and overflowing literals (Infinity) are not. */
const isNumber = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);

/** Throws unless `weights` name known inputs with positive weights summing to 1. */
export function validateForecast(weights: ForecastWeights, label = "forecast") {
  const inputs = Object.entries(weights);
  if (inputs.length === 0) throw new Error(`${label} needs at least one input`);
  for (const [input, weight] of inputs) {
    if (input !== "spot" && !(input in TWAR_WINDOWS))
      throw new Error(`${label}: unknown input "${input}" (spot, ${Object.keys(TWAR_WINDOWS).join(", ")})`);
    if (!isNumber(weight) || !(weight > 0))
      throw new Error(`${label}: the weight for ${input} must be a positive number`);
  }
  const total = inputs.reduce((sum, [, w]) => sum + w!, 0);
  if (Math.abs(total - 1) > 1e-9) throw new Error(`${label}: weights must sum to 1, got ${total}`);
}

function validate(s: Strategy, book: BookName) {
  const fail = (message: string) => {
    throw new Error(`${book} strategy: ${message}`);
  };
  if (typeof s.forecast !== "object" || s.forecast === null) fail("forecast must be an object of weights");
  validateForecast(s.forecast, `${book} strategy forecast`);
  if (!Array.isArray(s.sigma) || s.sigma.length === 0) fail("sigma needs at least one entry");
  s.sigma.forEach((b, i) => {
    if (!isNumber(b.bp) || !isNumber(b.hoursLeft)) fail("sigma entries need numeric hoursLeft and bp");
    if (!(b.bp > 0)) fail("sigma bp must be positive");
    if (i > 0 && b.hoursLeft <= s.sigma[i - 1].hoursLeft) fail("sigma entries must be in rising hoursLeft order");
  });
  if (!Array.isArray(s.ladder) || s.ladder.length === 0) fail("ladder needs at least one level");
  if (s.ladder.length > MAX_LADDER_LEVELS) fail(`ladder has at most ${MAX_LADDER_LEVELS} levels a side`);
  s.ladder.forEach((l, i) => {
    if (!isNumber(l.sigma) || !isNumber(l.weight)) fail("ladder levels need numeric sigma and weight");
    if (!(l.sigma >= 0)) fail("ladder sigma must be zero or more");
    if (!(l.weight > 0)) fail("ladder weight must be positive");
    if (i > 0 && l.sigma <= s.ladder[i - 1].sigma) fail("ladder levels must be in rising sigma order");
  });
  const numbers = [
    "collateralBudget",
    "depositBuffer",
    "maxPosition",
    "lean",
    "maxDailyLoss",
    "requoteTicks",
    "requoteMinutes",
    "quoteLifetimeMinutes",
  ] as const;
  for (const key of numbers) if (!isNumber(s[key])) fail(`${key} must be a number, got ${JSON.stringify(s[key])}`);
  for (const key of ["collateralBudget", "maxPosition", "maxDailyLoss", "requoteTicks", "requoteMinutes"] as const)
    if (!(s[key] > 0)) fail(`${key} must be positive`);
  if (!(s.lean >= 0)) fail("lean must be zero or more");
  if (!(s.depositBuffer >= MIN_DEPOSIT_BUFFER))
    fail(`depositBuffer must be at least ${MIN_DEPOSIT_BUFFER}, room for the margin to drift before a fill`);
  if (!(s.quoteLifetimeMinutes >= MIN_QUOTE_LIFETIME_MINUTES))
    fail(
      `quoteLifetimeMinutes must be at least ${MIN_QUOTE_LIFETIME_MINUTES} (the book's 15-minute minimum, plus a minute)`,
    );
  if (!(s.quoteLifetimeMinutes > s.requoteMinutes))
    fail("quoteLifetimeMinutes must be longer than requoteMinutes, or quotes lapse before they are replaced");
}

/**
 * The weighted forecast, annual and decimal. With `partial`, inputs that could not be read drop out and
 * the rest are reweighted; otherwise any missing input leaves it undefined.
 */
export function forecastFrom(
  weights: ForecastWeights,
  inputs: Partial<Record<ForecastInput, number>>,
  partial = false,
): number | undefined {
  let sum = 0;
  let weight = 0;
  for (const [input, w] of Object.entries(weights) as [ForecastInput, number][]) {
    const value = inputs[input];
    if (value === undefined) {
      if (!partial) return undefined;
      continue;
    }
    sum += w * value;
    weight += w;
  }
  return weight > 0 ? sum / weight : undefined;
}

/** σ for a fill with `secondsLeft` to expiry, annual and decimal. */
export function sigmaAt(s: Strategy, secondsLeft: number): number {
  const bucket = s.sigma.find(b => secondsLeft <= b.hoursLeft * 3600) ?? s.sigma[s.sigma.length - 1];
  return bucket.bp / 1e4;
}

export type LadderInput = {
  strategy: Strategy;
  /** Annual, decimal. */
  forecast: number;
  sigma: number;
  /** USDC notional: positive pays fixed (a bid filled), negative receives it. */
  position: number;
  /** The series' position marked at the forecast, USDC. */
  dailyPnl: number;
  /** The book's tick grid: rate = minRate + tick * tickSize, ticks 0 to maxTick. */
  tickSize: number;
  minRate: number;
  maxTick: number;
  /** Others' best resting ticks, kept clear so the ladder only rests. */
  bestBid?: number;
  bestAsk?: number;
  /**
   * The floating rates the rest of the series can still pay (rateRange). No bid rests above the most and
   * no ask below the least, wherever the lean slides the centre: past them a fill loses whatever the rate
   * does, and its margin is no longer one side's.
   */
  range?: { min: number; max: number };
};

export type PlannedLevel = { side: Side; tick: number; weight: number };

export type LadderPlan = {
  /** The rate the ladder is centred on: the forecast, slid by the lean. */
  centre: number;
  reduceOnly: boolean;
  /** Nearest first on each side. */
  levels: PlannedLevel[];
  /** How much more notional each side may fill before it reaches its limit, USDC. */
  room: Record<Side, number>;
};

/** Where each level of the ladder rests, and how much each side may fill. */
export function planLadder(x: LadderInput): LadderPlan {
  const s = x.strategy;
  const reduceOnly = x.dailyPnl <= -s.maxDailyLoss;
  const fraction = Math.max(-1, Math.min(1, x.position / s.maxPosition));
  const centre = x.forecast - s.lean * fraction * x.sigma;
  const tickOf = (rate: number) => (rate - x.minRate) / x.tickSize;

  const bids: number[] = [];
  const asks: number[] = [];
  for (const level of s.ladder) {
    const edge = level.sigma * x.sigma;
    // A hair of slack so a rate a float's width off a tick still lands on it.
    let bid = Math.floor(tickOf(centre - edge) + 1e-9);
    let ask = Math.ceil(tickOf(centre + edge) - 1e-9);
    if (x.bestAsk !== undefined) bid = Math.min(bid, x.bestAsk - 1);
    if (x.bestBid !== undefined) ask = Math.max(ask, x.bestBid + 1);
    if (x.range) {
      bid = Math.min(bid, Math.floor(tickOf(x.range.max) + 1e-9));
      ask = Math.max(ask, Math.ceil(tickOf(x.range.min) - 1e-9));
    }
    // Each level a tick past the one before it, and the two sides never meeting.
    if (bids.length > 0) bid = Math.min(bid, bids[bids.length - 1] - 1);
    if (asks.length > 0) ask = Math.max(ask, asks[asks.length - 1] + 1);
    else if (ask <= bid) ask = bid + 1;
    bids.push(bid);
    asks.push(ask);
  }

  const levels: PlannedLevel[] = [];
  s.ladder.forEach((level, i) => {
    if (bids[i] >= 0 && bids[i] <= x.maxTick) levels.push({ side: PAY_FIXED, tick: bids[i], weight: level.weight });
    if (asks[i] >= 0 && asks[i] <= x.maxTick) levels.push({ side: RECEIVE_FIXED, tick: asks[i], weight: level.weight });
  });

  // A filled bid adds to the position, a filled ask takes from it.
  const room: Record<Side, number> = reduceOnly
    ? { [PAY_FIXED]: Math.max(0, -x.position), [RECEIVE_FIXED]: Math.max(0, x.position) }
    : {
        [PAY_FIXED]: Math.max(0, s.maxPosition - x.position),
        [RECEIVE_FIXED]: Math.max(0, s.maxPosition + x.position),
      };
  return { centre, reduceOnly, levels, room };
}

/** A level with its collateral at risk, in the collateral token's units. */
export type FundedLevel = PlannedLevel & { collateral: bigint };
export type SizedLevel = FundedLevel & { notional: bigint };

/** Splits each side's collateral across its levels by weight. */
export function allocate(levels: PlannedLevel[], budget: Record<Side, bigint>): FundedLevel[] {
  const SCALE = 1_000_000n;
  const share = (w: number) => BigInt(Math.round(w * Number(SCALE)));
  const total = { [PAY_FIXED]: 0n, [RECEIVE_FIXED]: 0n } as Record<Side, bigint>;
  for (const l of levels) total[l.side] += share(l.weight);
  return levels.map(l => ({ ...l, collateral: (budget[l.side] * share(l.weight)) / total[l.side] }));
}

/** Shrinks the `chosen` levels by one factor, if they add up to more than `limit`, so they keep their shape. */
function scaleToFit(levels: SizedLevel[], chosen: (level: SizedLevel) => boolean, limit: bigint): SizedLevel[] {
  const total = levels.filter(chosen).reduce((sum, l) => sum + l.notional, 0n);
  if (total <= limit) return levels;
  return levels.map(l => (chosen(l) ? { ...l, notional: (l.notional * limit) / total } : l));
}

/**
 * Caps the levels that rest past the forecast (an ask below it, a bid above it: the unprofitable ones the
 * lean creates on the side that reduces the position) at the position's size, shrinking them in
 * proportion, so paying to get flat never pays to go past it. Levels on the right side of the forecast are
 * untouched; anything shrunk below the book's minimum order is dropped. `position` is in the token's units,
 * positive paying fixed; rates are annual decimals.
 */
export function capPastForecast(
  levels: SizedLevel[],
  forecast: number,
  position: bigint,
  rateOf: (tick: number) => number,
  minNotional: bigint,
): SizedLevel[] {
  const past = (l: SizedLevel) => (l.side === PAY_FIXED ? rateOf(l.tick) > forecast : rateOf(l.tick) < forecast);
  return scaleToFit(levels, past, position < 0n ? -position : position).filter(l => l.notional >= minNotional);
}

/**
 * Holds each level to `maxNotional`, then shrinks each side in proportion to the notional it has room for,
 * so the ladder keeps its shape at any limit, and drops what falls below the book's minimum order. A level
 * at or past `maxNotional` (one that cannot lose has no size of its own) takes its side's largest other level
 * instead, or it would shrink the levels that can lose below the minimum. Notional in the collateral token's units.
 */
export function fitToRoom(
  levels: SizedLevel[],
  room: Record<Side, bigint>,
  minNotional: bigint,
  maxNotional: bigint,
): SizedLevel[] {
  const largest = (side: Side) =>
    levels.reduce((max, l) => (l.side === side && l.notional < maxNotional && l.notional > max ? l.notional : max), 0n);
  let out = levels.map(l => ({
    ...l,
    notional: l.notional < maxNotional ? l.notional : largest(l.side) || maxNotional,
  }));
  for (const side of [PAY_FIXED, RECEIVE_FIXED] as const) out = scaleToFit(out, l => l.side === side, room[side]);
  return out.filter(l => l.notional >= minNotional);
}

const HOUR = 3600;
const YEAR = 365 * 24 * HOUR;
const WAD = 10n ** 18n;
/** Funding indices are RAY, a billion times a WAD rate's scale. */
const FUNDING_SCALE = 10n ** 9n;

/** Settlement indices, the band's ends (RAY). */
export type Band = { lo: bigint; hi: bigint };

/**
 * The settlement indices still reachable: the series' band, its low end raised (a cumulative book) to the
 * index already observed, as the book's own margin check reads it.
 */
export function reachable(
  funding: boolean,
  series: { preIndex?: bigint; indexLo: bigint; indexHi: bigint },
  index: bigint,
): Band {
  if (funding) return { lo: series.indexLo, hi: series.indexHi };
  const seen = series.preIndex! > index ? series.preIndex! : index;
  return {
    lo: seen < series.indexLo ? series.indexLo : seen > series.indexHi ? series.indexHi : seen,
    hi: series.indexHi,
  };
}

/**
 * The floating rates, annual decimals, that a fill now can still earn by expiry: the rate that takes the
 * index from `index` to each end of `band`. A cumulative book grows by the ratio, a funding book by the
 * difference over the whole hours left.
 */
export function rateRange(
  funding: boolean,
  band: Band,
  index: bigint,
  expiry: number,
  now: number,
): { min: number; max: number } {
  const rateTo = (target: bigint) =>
    funding
      ? (Number((target - index) / FUNDING_SCALE) / 1e18) * (YEAR / (expiry - Math.floor(now / HOUR) * HOUR))
      : (Number(((target - index) * WAD) / index) / 1e18) * (YEAR / (expiry - now));
  return { min: rateTo(band.lo), max: rateTo(band.hi) };
}

/**
 * The rate a fill now settles on, on average: the forecast with its normal miss `sigma`, held inside `range`
 * as settlement holds it. Near an end it sits inside that end, since the outcomes past it pay only the end
 * while those short of it pay in full; clamping the forecast instead quotes there for no edge.
 */
export function expectedSettlement(forecast: number, sigma: number, range: { min: number; max: number }): number {
  const { min, max } = range;
  if (!(sigma > 0) || max <= min) return Math.min(max, Math.max(min, forecast));
  const a = (min - forecast) / sigma;
  const b = (max - forecast) / sigma;
  return min * cdf(a) + max * (1 - cdf(b)) + forecast * (cdf(b) - cdf(a)) + sigma * (pdf(a) - pdf(b));
}

const pdf = (z: number) => Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI);

/** The standard normal CDF (Abramowitz & Stegun 7.1.26, error under 1.5e-7). */
function cdf(z: number) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}
