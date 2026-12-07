/**
 * Response parsing for the pricing inputs. Every function takes a decoded JSON body (the archive
 * parser, the zip's bytes) and returns the pricing.ts input types, throwing on a shape it does not
 * expect.
 */
import { strFromU8, unzipSync } from "fflate";
import { z } from "zod";
import { parseDecimalWad } from "./decimal";
import { MS_PER_HOUR, type FundingPrint, type BorosMarket, type Future, type HourlyRate } from "./pricing";

const DEFAULT_BINANCE_INTERVAL_HOURS = 8n;
const QUARTER_END_MONTHS = [2, 5, 8, 11]; // March, June, September, December (0-based)
const QUARTERLY_EXPIRY_HOUR_UTC = 8;

const decimal = z.union([z.string(), z.number()]).transform((v) => parseDecimalWad(String(v)));

const hlFundingSchema = z.array(z.object({ coin: z.string(), fundingRate: z.string(), time: z.number().int() }));

export function parseHyperliquidFunding(body: unknown, coin: string): HourlyRate[] {
  return hlFundingSchema
    .parse(body)
    .filter((r) => r.coin === coin)
    .map((r) => ({ timeMs: BigInt(r.time), rateWad: parseDecimalWad(r.fundingRate) }));
}

const borosSchema = z.object({
  results: z.array(
    z.object({
      tokenId: z.number().int(),
      imData: z.object({ symbol: z.string(), maturity: z.number().int() }),
      data: z.object({ lastTradedApr: decimal, volume24h: decimal }),
    }),
  ),
  resumeToken: z.string().nullish(),
});

/** Live Boros markets for one underlying, e.g. symbol prefix `HYPERLIQUID-BTC-`. */
export function parseBorosMarkets(body: unknown, symbolPrefix: string): { markets: BorosMarket[]; resumeToken?: string } {
  const page = borosSchema.parse(body);
  const markets = page.results
    .filter((m) => m.imData.symbol.startsWith(symbolPrefix))
    .map((m) => ({
      tokenId: m.tokenId,
      maturityMs: BigInt(m.imData.maturity) * 1000n,
      aprWad: m.data.lastTradedApr,
      volume24h: m.data.volume24h,
    }));
  return { markets, resumeToken: page.resumeToken ?? undefined };
}

const binanceFundingSchema = z.array(z.object({ fundingTime: z.number().int(), fundingRate: z.string() }));

/**
 * Binance funding history. The endpoint does not report the interval, so each print's interval is
 * the gap to the previous print in whole hours (8 for the first).
 * Model check: the study reads the interval from the archive's `funding_interval_hours`.
 */
export function parseBinanceFunding(body: unknown): FundingPrint[] {
  const rows = binanceFundingSchema.parse(body).sort((a, b) => a.fundingTime - b.fundingTime);
  return rows.map((r, i) => {
    const gapHours = i === 0 ? 0n : (BigInt(r.fundingTime - rows[i - 1].fundingTime) + MS_PER_HOUR / 2n) / MS_PER_HOUR;
    return {
      timeMs: BigInt(r.fundingTime),
      rateWad: parseDecimalWad(r.fundingRate),
      intervalHours: gapHours > 0n ? gapHours : DEFAULT_BINANCE_INTERVAL_HOURS,
    };
  });
}

const ARCHIVE_HEADER = "calc_time,funding_interval_hours,last_funding_rate";

/**
 * A monthly `fundingRate` file from Binance's public archive (data.binance.vision): a zip holding
 * one CSV with the funding interval on every print.
 */
export function parseBinanceArchiveFunding(zip: Uint8Array): FundingPrint[] {
  const entries = Object.values(unzipSync(zip));
  if (entries.length !== 1) throw new Error(`expected one CSV in the archive, found ${entries.length}`);
  const [header, ...rows] = strFromU8(entries[0]).trim().split(/\r?\n/);
  if (header !== ARCHIVE_HEADER) throw new Error(`unexpected archive header: ${header}`);
  return rows.map((row) => {
    const m = /^(\d+),(\d+),(-?[\d.]+(?:[eE][+-]?\d+)?)$/.exec(row);
    if (!m || m[2] === "0") throw new Error(`bad archive row: ${row}`);
    return { timeMs: BigInt(m[1]), rateWad: parseDecimalWad(m[3]), intervalHours: BigInt(m[2]) };
  });
}

/** The `count` calendar months before the one containing `nowMs`, latest first, as `YYYY-MM`. */
export function archiveMonths(nowMs: bigint, count: number): string[] {
  const now = new Date(Number(nowMs));
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

const tickerSchema = z.object({ symbol: z.string(), price: z.string() });

export function parseTickerPrice(body: unknown, symbol: string): bigint {
  const t = tickerSchema.parse(body);
  if (t.symbol !== symbol) throw new Error(`ticker for ${t.symbol}, expected ${symbol}`);
  return parseDecimalWad(t.price);
}

export type Quarterly = { symbol: string; expiryMs: bigint };

function lastFridayExpiryMs(year: number, month: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0));
  const back = (lastDay.getUTCDay() - 5 + 7) % 7;
  return Date.UTC(year, month, lastDay.getUTCDate() - back, QUARTERLY_EXPIRY_HOUR_UTC);
}

/** The two live USDT-margined quarterlies (`<base>_YYMMDD`, last Friday of the quarter, 08:00 UTC). */
export function liveQuarterlies(base: string, nowMs: bigint): Quarterly[] {
  const out: Quarterly[] = [];
  const now = Number(nowMs);
  for (let year = new Date(now).getUTCFullYear(); out.length < 2; year++) {
    for (const month of QUARTER_END_MONTHS) {
      const expiry = lastFridayExpiryMs(year, month);
      if (expiry <= now || out.length === 2) continue;
      const d = new Date(expiry);
      const yymmdd = [d.getUTCFullYear() % 100, d.getUTCMonth() + 1, d.getUTCDate()]
        .map((n) => String(n).padStart(2, "0"))
        .join("");
      out.push({ symbol: `${base}_${yymmdd}`, expiryMs: BigInt(expiry) });
    }
  }
  return out;
}

export const toFuture = (q: Quarterly, priceWad: bigint): Future => ({ expiryMs: q.expiryMs, priceWad });

// ── Deribit (stand-in basis venue while the DON cannot reach Binance futures) ──

const MONTHS: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};
const DERIBIT_EXPIRY_HOUR_UTC = 8;

/** `BTC-27NOV26` → its 08:00 UTC expiry; null for the perpetual or an unknown name. */
export function deribitExpiryMs(instrument: string): bigint | null {
  const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})$/.exec(instrument);
  if (!m || MONTHS[m[2]] === undefined) return null;
  return BigInt(Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), DERIBIT_EXPIRY_HOUR_UTC));
}

const deribitSummarySchema = z.object({
  result: z.array(
    z.object({
      instrument_name: z.string(),
      mark_price: z.number().nullable(),
      estimated_delivery_price: z.number().nullable(),
    }),
  ),
});

/**
 * `get_book_summary_by_currency?kind=future`: every dated future at its mark price, and the index
 * they deliver against as spot.
 * Model check: mark price stands in for the study's last-trade close, and Deribit's BTC index for
 * Binance spot; Deribit futures are BTC-margined (inverse).
 */
export function parseDeribitFutures(body: unknown): { futures: Future[]; indexWad: bigint } {
  const rows = deribitSummarySchema.parse(body).result;
  const index = rows.find((r) => r.estimated_delivery_price !== null)?.estimated_delivery_price;
  if (index === undefined || index === null) throw new Error("no Deribit index price");
  const futures = rows.flatMap((r) => {
    const expiryMs = deribitExpiryMs(r.instrument_name);
    return expiryMs === null || r.mark_price === null
      ? []
      : [{ expiryMs, priceWad: parseDecimalWad(String(r.mark_price)) }];
  });
  return { futures, indexWad: parseDecimalWad(String(index)) };
}
