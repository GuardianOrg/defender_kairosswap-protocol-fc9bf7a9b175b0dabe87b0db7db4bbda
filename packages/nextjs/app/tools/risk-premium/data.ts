/**
 * Data layer for the Risk Premium tools page — every fetch is read-only against
 * things that already exist: the indexer's `riskPremiumPosted` table (one row per
 * on-chain post per tenor), the indexer's market wiring, and the REST history
 * endpoint the market page already consumes. No lambda, indexer or API change.
 *
 * Kept free of React so the reductions (realized rate over a post's window,
 * base rate at post time) are plain functions.
 */
import { API_BASE, INDEXER_URL } from "~~/utils/apiBase";

export const DAY = 86_400;
const WAD = 1e18;

export type Post = { ts: number; tenor: number; up: number; lo: number; block: number };

export type MarketRow = {
  marketId: string;
  referenceRateOracle: string;
  baseSwapRateOracle: string;
  riskPremiumOracle: string | null;
  swapTerm: number;
  rateType: number;
  swapToken: string;
};

/** One REST history sample: rates are decimal APY fractions (0.05 = 5%). */
export type RateSample = { ts: number; reference: number | null; base: number | null };

async function gql<T>(query: string): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(INDEXER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`indexer HTTP ${res.status}`);
    const json = await res.json();
    if (json.errors?.length) throw new Error(json.errors[0].message);
    return json.data as T;
  } finally {
    clearTimeout(timeoutId);
  }
}

/** int256 WAD string → decimal fraction. Posts are premiums, so |value| < 1e3. */
export function wadToNumber(s: string): number {
  return Number(BigInt(s)) / WAD;
}

export async function fetchMarkets(chain: string): Promise<MarketRow[]> {
  type Resp = {
    marketCreateds: {
      items: {
        marketId: string;
        referenceRateOracle: string;
        baseSwapRateOracle: string;
        swapToken: string;
        swapTerm: string | number;
        rateType: string | number;
      }[];
    };
    marketConfigureds: { items: { marketId: string; riskPremiumOracle: string }[] };
  };
  const data = await gql<Resp>(`{
    marketCreateds(where: { chain: "${chain}" }, orderBy: "timestamp", orderDirection: "desc", limit: 1000) {
      items { marketId referenceRateOracle baseSwapRateOracle swapToken swapTerm rateType }
    }
    marketConfigureds(where: { chain: "${chain}" }, orderBy: "timestamp", orderDirection: "desc", limit: 1000) {
      items { marketId riskPremiumOracle }
    }
  }`);
  const premiumByMarket = new Map<string, string>();
  for (const c of data.marketConfigureds.items) {
    if (!premiumByMarket.has(c.marketId)) premiumByMarket.set(c.marketId, c.riskPremiumOracle.toLowerCase());
  }
  return data.marketCreateds.items.map(m => ({
    marketId: m.marketId,
    referenceRateOracle: m.referenceRateOracle.toLowerCase(),
    baseSwapRateOracle: m.baseSwapRateOracle.toLowerCase(),
    riskPremiumOracle: premiumByMarket.get(m.marketId) ?? null,
    swapTerm: Number(m.swapTerm),
    rateType: Number(m.rateType),
    swapToken: m.swapToken,
  }));
}

/** Oracles that have posted recently on this chain — derived from the data, so a
 * new market shows up with its first post. */
export async function fetchRecentOracles(chain: string): Promise<string[]> {
  type Resp = { riskPremiumPosteds: { items: { oracleAddress: string }[] } };
  const data = await gql<Resp>(`{
    riskPremiumPosteds(where: { chain: "${chain}" }, orderBy: "timestamp", orderDirection: "desc", limit: 1000) {
      items { oracleAddress }
    }
  }`);
  const seen = new Set<string>();
  for (const it of data.riskPremiumPosteds.items) seen.add(it.oracleAddress.toLowerCase());
  return [...seen].sort();
}

/** Every post by `oracle` since `sinceTs`, ascending, all tenors. Filtered
 * server-side and paged until the indexer reports no next page, so a long
 * range is never silently cut. */
export async function fetchPosts(chain: string, oracle: string, sinceTs: number): Promise<Post[]> {
  type Resp = {
    riskPremiumPosteds: {
      items: {
        oracleAddress: string;
        tenorSeconds: string;
        upRate: string;
        loRate: string;
        blockNumber: string;
        timestamp: number;
      }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  };
  // The indexer stores log addresses lowercase (t.text(), no normalisation):
  // fetchRecentOracles already lowercases, so the filter matches as stored.
  const lower = oracle.toLowerCase();
  const out: Post[] = [];
  let after: string | null = null;
  for (;;) {
    const afterArg: string = after ? `, after: "${after}"` : "";
    const data: Resp = await gql<Resp>(`{
      riskPremiumPosteds(
        where: { chain: "${chain}", oracleAddress: "${lower}", timestamp_gte: ${Math.floor(sinceTs)} },
        orderBy: "timestamp", orderDirection: "asc", limit: 1000${afterArg}
      ) {
        items { oracleAddress tenorSeconds upRate loRate blockNumber timestamp }
        pageInfo { hasNextPage endCursor }
      }
    }`);
    const conn = data.riskPremiumPosteds;
    for (const it of conn.items) {
      out.push({
        ts: Number(it.timestamp),
        tenor: Number(it.tenorSeconds),
        up: wadToNumber(it.upRate),
        lo: wadToNumber(it.loRate),
        block: Number(it.blockNumber),
      });
    }
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

/** Hourly reference/base rate samples for one market+tenor from the REST history
 * (the same endpoint the public market chart reads). Read-only. */
export async function fetchRateHistory(
  network: string,
  marketId: string,
  tenorSec: number,
  sinceTs: number,
): Promise<RateSample[]> {
  type Row = { reference_rate: number | null; base_rate: number | null; timestamp: string };
  const url = new URL(`${API_BASE}/historical_swap_rates`);
  url.searchParams.append("market_id", marketId);
  url.searchParams.append("beginstamp", new Date(Math.floor(sinceTs / 3600) * 3600 * 1000).toISOString());
  url.searchParams.append("network", network);
  url.searchParams.append("timeframe", "1h");
  url.searchParams.append("tenor", String(tenorSec));
  const res = await fetch(url.toString(), { headers: { "Content-Type": "application/json" } });
  // The API answers 404 when the window holds no rows (a market younger than the range start).
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`history HTTP ${res.status}`);
  const json = (await res.json()) as { data: Row[] };
  return (json.data ?? [])
    .map(r => ({
      ts: Math.floor(new Date(r.timestamp).getTime() / 1000),
      reference: r.reference_rate,
      base: r.base_rate,
    }))
    .sort((a, b) => a.ts - b.ts);
}

/** Mean reference rate over [ts, ts + tenor], or null while the window is still
 * open, the samples stop short of its end (history fetched before the post
 * matured), or fewer than half the expected hourly samples are present. */
export function realizedOver(ts: number, tenorSec: number, samples: RateSample[], nowTs: number): number | null {
  const end = ts + tenorSec;
  if (end > nowTs) return null;
  let sum = 0;
  let n = 0;
  let last = -Infinity;
  for (const s of samples) {
    if (s.ts < ts) continue;
    if (s.ts > end) break;
    if (s.reference == null) continue;
    sum += s.reference;
    n++;
    last = s.ts;
  }
  const covered = last >= end - 2 * 3600;
  const dense = n >= Math.max(2, Math.floor(tenorSec / 3600 / 2));
  return covered && dense ? sum / n : null;
}

/** Base rate at `ts`: the nearest sample within two hours, else null. */
export function baseAt(ts: number, samples: RateSample[]): number | null {
  let best: RateSample | null = null;
  for (const s of samples) {
    if (s.base == null) continue;
    if (!best || Math.abs(s.ts - ts) < Math.abs(best.ts - ts)) best = s;
    if (s.ts > ts + 2 * 3600) break;
  }
  return best && Math.abs(best.ts - ts) <= 2 * 3600 ? best.base : null;
}

export function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v == null || !isFinite(v)) return "—";
  return `${(v * 100).toFixed(digits)}%`;
}

export function fmtBp(v: number | null | undefined): string {
  if (v == null || !isFinite(v)) return "—";
  const bp = v * 1e4;
  return `${bp >= 0 ? "+" : ""}${bp.toFixed(1)}bp`;
}

export function fmtTenor(sec: number): string {
  if (sec % DAY === 0) return `${sec / DAY}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

export function fmtAgo(sec: number): string {
  if (sec < 60) return `${Math.floor(sec)}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < DAY) return `${(sec / 3600).toFixed(1)}h ago`;
  return `${(sec / DAY).toFixed(1)}d ago`;
}

export function fmtDate(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(5, 16).replace("T", " ");
}
