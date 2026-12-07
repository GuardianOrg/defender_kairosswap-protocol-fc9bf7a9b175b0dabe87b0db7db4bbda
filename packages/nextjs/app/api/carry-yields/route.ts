import { NextRequest, NextResponse } from "next/server";
import {
  CarryOpportunity,
  FUNDING_LOOKBACK_HOURS,
  HyperFundingRow,
  LlamaPool,
  PendleMarket,
  opportunitiesFromLlama,
  opportunitiesFromPendle,
  opportunityFromFunding,
} from "~~/utils/carryTrades";
import { isAllowedOrigin } from "~~/utils/isAllowedOrigin";

/**
 * Live yield legs for /carry. Server-side because DefiLlama's /pools feed is several MB (too heavy for
 * the browser) and so the client only ever talks to 'self' under the CSP. Sources: DefiLlama's yields
 * feed, Hyperliquid's public fundingHistory, and Pendle's market list for PT fixed yields — all read
 * directly at request time; nothing here depends on an oracle keeper or stored rate. Each source
 * fails independently: a dead feed drops its cards, never the response.
 */

const CACHE_TTL_MS = 10 * 60 * 1000;
// A partial payload (some source down) is retried sooner, so a blip doesn't hide its cards for long.
const DEGRADED_CACHE_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;
// Mainnet only — Base is a test deployment (see CARRY_CHAINS).
const PENDLE_CHAINS = [{ id: 1, name: "Ethereum" }];

type CarryYieldsPayload = { updatedAt: number; opportunities: CarryOpportunity[]; failedSources: string[] };

// Per-instance cache (each warm Lambda has its own) — a cost/latency guard on upstream feeds, not a
// correctness mechanism. The in-flight promise dedupes concurrent cold requests.
let cached: { payload: CarryYieldsPayload; expiresAt: number } | null = null;
let inFlight: Promise<CarryYieldsPayload> | null = null;

const fetchJson = async (url: string, init?: RequestInit): Promise<unknown> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { ...init, signal: controller.signal, cache: "no-store" });
    if (!resp.ok) throw new Error(`${url} → ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timeout);
  }
};

const loadLlama = async () => {
  const json = (await fetchJson("https://yields.llama.fi/pools")) as { data?: LlamaPool[] };
  return opportunitiesFromLlama(Array.isArray(json?.data) ? json.data : []);
};

const loadPendle = async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const perChain = await Promise.all(
    PENDLE_CHAINS.map(async chain => {
      const json = (await fetchJson(`https://api-v2.pendle.finance/core/v1/${chain.id}/markets/active`)) as {
        markets?: PendleMarket[];
      };
      return opportunitiesFromPendle(Array.isArray(json?.markets) ? json.markets : [], chain, nowSec);
    }),
  );
  return perChain.flat();
};

// Hyperliquid public info API: hourly funding prints since startTime.
const loadFunding = async () => {
  const startTime = Date.now() - FUNDING_LOOKBACK_HOURS * 60 * 60 * 1000;
  const coins = ["BTC", "ETH"] as const;
  const rows = await Promise.all(
    coins.map(coin =>
      fetchJson("https://api.hyperliquid.xyz/info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "fundingHistory", coin, startTime }),
      }),
    ),
  );
  return coins
    .map((coin, i) => opportunityFromFunding(coin, rows[i] as HyperFundingRow[]))
    .filter((o): o is CarryOpportunity => o !== null);
};

const SOURCES: [string, () => Promise<CarryOpportunity[]>][] = [
  ["DefiLlama", loadLlama],
  ["Pendle", loadPendle],
  ["Hyperliquid", loadFunding],
];

const build = async (): Promise<CarryYieldsPayload> => {
  const results = await Promise.allSettled(SOURCES.map(([, load]) => load()));
  const opportunities: CarryOpportunity[] = [];
  const failedSources: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") opportunities.push(...r.value);
    else {
      failedSources.push(SOURCES[i][0]);
      console.error(`carry-yields: ${SOURCES[i][0]} failed`, r.reason);
    }
  });
  return { updatedAt: Date.now(), opportunities, failedSources };
};

export async function GET(request: NextRequest) {
  if (!isAllowedOrigin(request.headers.get("origin"), request.headers.get("referer"))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  if (!cached || cached.expiresAt <= Date.now()) {
    inFlight ??= build().finally(() => {
      inFlight = null;
    });
    const payload = await inFlight;
    // Every source down: an error, not "no opportunities" — the page must not claim nothing is
    // profitable when it simply has no data. Never cached, so the next request retries.
    if (payload.failedSources.length === SOURCES.length) {
      return NextResponse.json({ error: "All yield sources unavailable" }, { status: 503 });
    }
    const ttl = payload.failedSources.length > 0 ? DEGRADED_CACHE_TTL_MS : CACHE_TTL_MS;
    cached = { payload, expiresAt: Date.now() + ttl };
  }
  return NextResponse.json(cached.payload);
}
