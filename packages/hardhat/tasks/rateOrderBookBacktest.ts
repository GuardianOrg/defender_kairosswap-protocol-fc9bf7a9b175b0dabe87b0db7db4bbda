import fs from "fs";
import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import path from "path";
import { BOOKS, bookName } from "./rateOrderBook";
import { seriesLengthOf } from "../deploy/rateorderbook/01_deploy_rate_order_book";
import { indexReader } from "../../orderbook-maker/src/rates";
import {
  type ForecastInput,
  type ForecastWeights,
  TWAR_WINDOWS,
  forecastFrom,
  validateForecast,
} from "../../orderbook-maker/src/strategy";

/**
 * Backtests the forecasts a market maker could quote an order book around. For every hour of the last
 * --days, as a fill in that hour's series would see it, each model forecasts the rate the fill settles on
 * (the floating rate's average from then to expiry) from what was known then, and is scored against what
 * was realized.
 *
 * Errors are realized minus forecast, in bp of annual rate: a positive bias means paying fixed at the
 * forecast made money on average. The best model (lowest RMSE), and any --forecast given, are then broken
 * down by time left in the series, with the spread also in dollars per $1M notional, and printed as the
 * strategy's forecast and sigma (packages/orderbook-maker/src/strategy.ts). Hours of one series share most of their path,
 * so the series count, not the hour count, is the effective sample size.
 *
 *   npx hardhat orderbook-backtest --book aave --network base      (Aave and Compound need an archive RPC)
 *   npx hardhat orderbook-backtest --book funding --days 180       (Hyperliquid's API, on any network)
 *   npx hardhat orderbook-backtest --book ethfunding --days 365    (ETH's funding, the same way)
 *   npx hardhat orderbook-backtest --book compound --forecast '{"spot":0.3,"twar24h":0.7}' --network base
 *   npx hardhat orderbook-backtest --book aave7d --days 365 --network base   (a 7-day book's series)
 *
 * Samples are cached under cache/orderbook-backtest/, so a rerun fetches only the hours it lacks.
 */
const HOUR = 3600;
const DAY = 24 * HOUR;
const YEAR = 365 * DAY;
const BASE_CHAIN_ID = 8453n;
/** Every book's series close 15 min before expiry (deploy/rateorderbook). */
const CUTOFF = 15 * 60;
/** The longest model window, fetched ahead of the first hour scored. */
const LOOKBACK = 7 * DAY;
/** Base's block time, for a first guess at the block of an hour. */
const BASE_BLOCK_SEC = 2;
const HL_INFO = "https://api.hyperliquid.xyz/info";
/** Hyperliquid's fundingHistory page size. */
const HL_PAGE = 500;
const SAVE_EVERY = 200;
/** Time-left buckets: the strategy's sigma entries, every 6h of a day's series, then by day across a longer one. */
const tauBuckets = (term: number) =>
  (term <= DAY ? [6, 12, 18, 24] : [6, 12, ...Array.from({ length: term / DAY }, (_, i) => (i + 1) * 24)]).map(
    h => h * HOUR,
  );

/** A cumulative book's index at an hour: the time read, the index (as a decimal string) and the annual rate. */
type CumulativeSample = { t: number; index: string; spot: number };
/** A funding book's payment at an hour: the hourly rate reported. */
type FundingSample = { t: number; rate: number };
type Samples = Record<number, CumulativeSample | FundingSample>;

/** The floating leg over the window, by hour (unix seconds, on the hour). */
type FloatingPath = {
  time: (hour: number) => number | undefined;
  spot: (hour: number) => number | undefined;
  /** Floating accrued per unit notional from one hour to a later one, if both are known. */
  growth: (from: number, to: number) => number | undefined;
};

/** A forecast scored: weights over the spot rate and trailing TWARs, as the market maker's strategy sets them. */
type Model = { name: string; weights: ForecastWeights };

/** The annual rate realized between two hours. */
const twar = (p: FloatingPath, from: number, to: number) => {
  const g = p.growth(from, to);
  const a = p.time(from);
  const b = p.time(to);
  return g === undefined || a === undefined || b === undefined || b <= a ? undefined : (g * YEAR) / (b - a);
};

/** Every input a forecast can weight, as known at `hour`. */
const inputsAt = (p: FloatingPath, hour: number): Partial<Record<ForecastInput, number>> => ({
  spot: p.spot(hour),
  ...Object.fromEntries(
    Object.entries(TWAR_WINDOWS).map(([input, hours]) => [input, twar(p, hour - hours * HOUR, hour)]),
  ),
});

const MODELS: Model[] = [
  { name: "spot", weights: { spot: 1 } },
  { name: "1h TWAR", weights: { twar1h: 1 } },
  { name: "6h TWAR", weights: { twar6h: 1 } },
  { name: "24h TWAR", weights: { twar24h: 1 } },
  { name: "7d TWAR", weights: { twar7d: 1 } },
  { name: "spot/24h blend", weights: { spot: 0.5, twar24h: 0.5 } },
  { name: "spot/24h 30/70", weights: { spot: 0.3, twar24h: 0.7 } },
  { name: "spot/24h 20/80", weights: { spot: 0.2, twar24h: 0.8 } },
  // No spot: one block's rate can't move it, only hours of borrowing.
  { name: "1h/24h blend", weights: { twar1h: 0.5, twar24h: 0.5 } },
  { name: "6h/24h blend", weights: { twar6h: 0.5, twar24h: 0.5 } },
];

type Score = { model: string; err: number; tau: number; expiry: number };

task("orderbook-backtest", "Backtest rate forecasts for an order book's series")
  .addOptionalParam(
    "book",
    "aave, compound, aave7d, compound7d, funding or ethfunding (default: ORDER_BOOK, else aave)",
  )
  .addOptionalParam("days", "Days of series to score, ending at the last full series", 90, types.int)
  .addOptionalParam(
    "forecast",
    'Also score these forecast weights, as the strategy writes them, e.g. \'{"spot":0.7,"twar24h":0.3}\'',
  )
  .addOptionalParam("concurrency", "Archive reads in flight at once", 8, types.int)
  .addOptionalParam("out", "Write the summary as JSON to this path")
  .setAction(async (args, hre) => {
    const name = bookName(args.book);
    if (args.days < 1) throw new Error("--days must be at least 1");
    if (args.concurrency < 1) throw new Error("--concurrency must be at least 1");
    const profile = BOOKS[name];
    if (profile.source === "mock") throw new Error("The mock book has no history to backtest");
    const { source } = profile;
    const funding = profile.kind === "funding";
    // Expiries at 00:00 UTC, a 7-day book's on Thursdays: its deployed weekday is the deploy's, which shifts
    // the series but not their statistics.
    const term = seriesLengthOf(BOOKS[name].deployment);
    const expiryOf = (t: number) => (Math.floor(t / term) + 1) * term;
    const custom: Model | undefined = args.forecast
      ? { name: "--forecast", weights: JSON.parse(args.forecast) as ForecastWeights }
      : undefined;
    if (custom) validateForecast(custom.weights, "--forecast");
    const models = custom ? [...MODELS, custom] : MODELS;

    // Score whole series only: the window ends at the last expiry that has passed.
    const now = Math.floor(Date.now() / 1000) - 5 * 60;
    const to = Math.floor(now / term) * term;
    const from = to - Math.ceil((args.days * DAY) / term) * term;
    const hours: number[] = [];
    for (let h = from - LOOKBACK; h <= to; h += HOUR) hours.push(h);

    // By rate, so a 7-day book reuses its daily book's samples.
    const cacheFile = path.join(hre.config.paths.cache, "orderbook-backtest", `${source}.json`);
    const samples: Samples = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")).samples : {};
    const save = () => {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(cacheFile, JSON.stringify({ book: source, samples }));
    };
    const missing = hours.filter(h => samples[h] === undefined);
    if (missing.length > 0) {
      console.log(`Fetching ${missing.length} of ${hours.length} hours (${name})…`);
      if (profile.kind === "funding") await fetchFunding(profile.coin, samples, missing);
      else await fetchCumulative(hre, profile.source, samples, missing, args.concurrency, save);
      save();
    }

    const floating = funding ? fundingPath(samples, hours) : cumulativePath(samples);
    const scores: Score[] = [];
    for (let h = from; h < to; h += HOUR) {
      const expiry = expiryOf(h);
      if (expiry - h <= CUTOFF) continue;
      const realized = twar(floating, h, expiry);
      if (realized === undefined) continue;
      const inputs = inputsAt(floating, h);
      for (const m of models) {
        const f = forecastFrom(m.weights, inputs);
        if (f !== undefined) scores.push({ model: m.name, err: realized - f, tau: expiry - h, expiry });
      }
    }
    if (scores.length === 0) throw new Error("No hour could be scored: the samples have gaps across the window");

    const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
    console.log(`\n${name}: series ending ${day(from + term)} to ${day(to)}. Error = realized − forecast, bp/yr.`);
    const overall = models
      .map(m => {
        const own = scores.filter(s => s.model === m.name);
        return { model: m.name, weights: m.weights, ...stats(own), byTimeLeft: byTimeLeft(own, tauBuckets(term)) };
      })
      .filter(r => r.n > 0);
    printTable(
      ["model", "hours", "series", "bias", "σ", "MAE", "RMSE", "p5", "p50", "p95", "skew", "above", "below"],
      overall.map(r => [
        r.model,
        String(r.n),
        String(r.series),
        bp(r.mean),
        bp(r.std),
        bp(r.mae),
        bp(r.rmse),
        bp(r.p5),
        bp(r.p50),
        bp(r.p95),
        r.skew.toFixed(2),
        pct(r.above),
        pct(r.below),
      ]),
    );

    const best = overall.reduce((a, b) => (b.rmse < a.rmse ? b : a));
    const shown =
      custom && best.model !== custom.name ? [best, ...overall.filter(r => r.model === custom.name)] : [best];
    for (const r of shown) {
      console.log(`\n${r.model}${r === best ? " (lowest RMSE)" : ""}, by time left in the series:`);
      printTable(
        ["time left", "hours", "bias", "σ", "p5", "p95", "above", "below", "σ $ / $1M"],
        r.byTimeLeft.map(b => [
          `${b.hoursFrom}–${b.hoursLeft}h`,
          String(b.n),
          bp(b.mean),
          bp(b.std),
          bp(b.p5),
          bp(b.p95),
          pct(b.above),
          pct(b.below),
          `$${b.usdStd.toFixed(2)}`,
        ]),
      );
      // Ready to paste into the strategy (packages/orderbook-maker/src/strategy.ts) next to the same forecast.
      console.log(`  strategy: forecast: ${JSON.stringify(r.weights)},`);
      console.log(
        `            sigma: [${r.byTimeLeft.map(b => `{ hoursLeft: ${b.hoursLeft}, bp: ${bp(b.std)} }`).join(", ")}],`,
      );
    }
    console.log(
      "\nbias > 0: floating came in above the forecast, so paying fixed at it gained. above / below: the share of hours it came in above or below the forecast (the rest matched it).",
    );

    if (args.out) {
      const summary = {
        book: name,
        from,
        to,
        generatedAt: now,
        unit: "annual rate, decimal (0.0001 = 1 bp)",
        best: best.model,
        models: overall,
      };
      fs.writeFileSync(args.out, JSON.stringify(summary, null, 2));
      console.log(`Summary written to ${args.out}`);
    }
  });

/** A model's scores by time left in the series, with the spread as a dollar result on $1M notional. */
function byTimeLeft(scores: Score[], buckets: number[]) {
  return buckets
    .map((hi, i) => {
      const lo = i === 0 ? 0 : buckets[i - 1];
      const inBucket = scores.filter(s => s.tau > lo && s.tau <= hi);
      return {
        hoursFrom: lo / HOUR,
        hoursLeft: hi / HOUR,
        ...stats(inBucket),
        // Over the time the fill has left to run.
        usdStd: stats(inBucket.map(s => ({ ...s, err: (s.err * s.tau * 1e6) / YEAR }))).std,
      };
    })
    .filter(b => b.n > 0);
}

/** Reads each hour's index and rate from the archive node, at a block on the hour. */
async function fetchCumulative(
  hre: HardhatRuntimeEnvironment,
  source: "aave" | "compound",
  samples: Samples,
  hours: number[],
  concurrency: number,
  save: () => void,
) {
  const { ethers } = hre;
  const provider = ethers.provider;
  if ((await provider.getNetwork()).chainId !== BASE_CHAIN_ID)
    throw new Error(`The ${source} books read Base's history: run with --network base (an archive RPC)`);
  const latest = (await provider.getBlock("latest"))!;

  const read = await indexReader(hre.ethers.provider, source);

  let done = 0;
  await mapLimit(hours, concurrency, async hour => {
    const block = await retry(() => blockNear(hre, hour, latest.number, latest.timestamp));
    const { index, spot } = await retry(() => read(block));
    samples[hour] = { t: block.timestamp, index: index.toString(), spot };
    if (++done % SAVE_EVERY === 0) {
      save();
      console.log(`  ${done}/${hours.length}`);
    }
  });
}

/**
 * A block within a block time of `t`, from Base's block time: one read while it holds. Samples keep the
 * block's own time, so landing exactly on the hour does not matter.
 */
async function blockNear(hre: HardhatRuntimeEnvironment, t: number, latestNumber: number, latestTime: number) {
  const provider = hre.ethers.provider;
  let n = latestNumber - Math.floor((latestTime - t) / BASE_BLOCK_SEC);
  for (let i = 0; ; i++) {
    const block = await provider.getBlock(Math.max(0, n));
    if (!block) throw new Error(`getBlock(${n}) returned nothing`);
    const off = block.timestamp - t;
    if (Math.abs(off) <= BASE_BLOCK_SEC || i === 4) return block;
    n -= Math.trunc(off / BASE_BLOCK_SEC);
  }
}

/** Every hourly payment in the missing range, from Hyperliquid's fundingHistory. */
async function fundingSamples(coin: string, start: number, end: number): Promise<Samples> {
  const out: Samples = {};
  let cursor = start * 1000;
  for (;;) {
    const page = await retry(async () => {
      const response = await fetch(HL_INFO, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "fundingHistory", coin, startTime: cursor, endTime: end * 1000 }),
      });
      if (!response.ok) throw new Error(`Hyperliquid fundingHistory: HTTP ${response.status}`);
      return (await response.json()) as { time: number; fundingRate: string }[];
    });
    for (const row of page) {
      // Payments land a few ms after the hour; key them by the hour they settle.
      const hour = Math.round(row.time / 1000 / HOUR) * HOUR;
      out[hour] = { t: hour, rate: Number(row.fundingRate) };
    }
    if (page.length < HL_PAGE) return out;
    cursor = page[page.length - 1].time + 1;
  }
}

async function fetchFunding(coin: string, samples: Samples, missing: number[]) {
  Object.assign(samples, await fundingSamples(coin, Math.min(...missing) - HOUR, Math.max(...missing) + HOUR));
}

/** A cumulative book's floating leg: index growth between two reads. */
function cumulativePath(samples: Samples): FloatingPath {
  const at = (h: number) => samples[h] as CumulativeSample | undefined;
  return {
    time: h => at(h)?.t,
    spot: h => at(h)?.spot,
    growth: (from, to) => {
      const a = at(from);
      const b = at(to);
      if (!a || !b) return undefined;
      const ia = BigInt(a.index);
      // 18 decimals of the ratio, exact in bigint, before it becomes a float.
      return Number(((BigInt(b.index) - ia) * 10n ** 18n) / ia) / 1e18;
    },
  };
}

/**
 * A funding book's floating leg: the payments after one hour up to and including a later one, as the book's
 * hourly index sums them. A fill in hour h uses the index through h, so it earns h+1 onwards. Unknown across
 * a missing hour.
 */
function fundingPath(samples: Samples, hours: number[]): FloatingPath {
  const sum = new Map<number, number>();
  const gaps = new Map<number, number>();
  let total = 0;
  let missing = 0;
  for (const h of hours) {
    const s = samples[h] as FundingSample | undefined;
    if (s) total += s.rate;
    else missing++;
    sum.set(h, total);
    gaps.set(h, missing);
  }
  return {
    time: h => (sum.has(h) ? h : undefined),
    // The last hour's payment is the funding book's spot, which the 1h TWAR already is.
    spot: () => undefined,
    growth: (from, to) => {
      if (!sum.has(from) || !sum.has(to) || gaps.get(to) !== gaps.get(from)) return undefined;
      return sum.get(to)! - sum.get(from)!;
    },
  };
}

function stats(scores: Score[]) {
  const errs = scores.map(s => s.err).sort((a, b) => a - b);
  const n = errs.length;
  if (n === 0)
    return { n, series: 0, mean: 0, std: 0, mae: 0, rmse: 0, p5: 0, p50: 0, p95: 0, skew: 0, above: 0, below: 0 };
  const mean = errs.reduce((a, b) => a + b, 0) / n;
  const variance = errs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1);
  const std = Math.sqrt(variance);
  const q = (p: number) => errs[Math.min(n - 1, Math.max(0, Math.round(p * (n - 1))))];
  return {
    n,
    series: new Set(scores.map(s => s.expiry)).size,
    mean,
    std,
    mae: errs.reduce((a, b) => a + Math.abs(b), 0) / n,
    rmse: Math.sqrt(errs.reduce((a, b) => a + b * b, 0) / n),
    p5: q(0.05),
    p50: q(0.5),
    p95: q(0.95),
    skew: std > 0 ? errs.reduce((a, b) => a + ((b - mean) / std) ** 3, 0) / n : 0,
    above: errs.filter(e => e > 0).length / n,
    below: errs.filter(e => e < 0).length / n,
  };
}

const bp = (rate: number) => (rate * 1e4).toFixed(1);
const pct = (share: number) => `${(share * 100).toFixed(0)}%`;

function printTable(head: string[], rows: string[][]) {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join("  ");
  console.log(line(head));
  rows.forEach(r => console.log(line(r)));
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

async function retry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (error) {
      if (i >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** i));
    }
  }
}
