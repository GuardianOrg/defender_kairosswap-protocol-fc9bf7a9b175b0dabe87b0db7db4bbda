"use client";

/**
 * Risk Premium — what the pricing lambda actually posted, as it landed on chain.
 *
 * Ops view for the RiskRateOracles the risk-premium lambda feeds: every post
 * (indexer `riskPremiumPosted`), per tenor, both sides; liveness of the quote
 * against the oracle's own `maxAgeSec`; and the "now" panel — base rate per
 * tenor from the market's base-rate oracle, spot Aave utilization, and the
 * composed offer/bid.
 *
 * Optional "realized" overlay: the same chart in absolute terms — the quote band
 * (base − lo … base + up) at each post, with the average reference rate that
 * actually prevailed over the post's tenor drawn through it. Approximate: it is
 * integrated from the REST history's hourly samples, not the settlement index.
 * Only posts whose tenor has elapsed can be scored.
 *
 * What this page cannot know: anything only the lambda sees (skipped ticks,
 * clamps, anomalies, the 12h utilization it priced on). That is the daily digest.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  DAY,
  type MarketRow,
  type Post,
  type RateSample,
  baseAt,
  fetchMarkets,
  fetchPosts,
  fetchRateHistory,
  fetchRecentOracles,
  fmtAgo,
  fmtBp,
  fmtDate,
  fmtPct,
  fmtTenor,
  realizedOver,
} from "./data";
import type { NextPage } from "next";
import { Area, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { type Abi, isAddress } from "viem";
import * as chains from "viem/chains";
import { usePublicClient } from "wagmi";

// ── constants ─────────────────────────────────────────────────────────

// Sepolia is dry-run by construction: the lambda never posts there.
const CHAIN_NAMES: Record<number, string> = { 1: "mainnet", 8453: "base" };
const SUPPORTED_CHAINS = [chains.mainnet, chains.base];
const RANGES: { label: string; days: number }[] = [
  { label: "1w", days: 7 },
  { label: "1m", days: 30 },
  { label: "3m", days: 90 },
  { label: "6m", days: 180 },
  { label: "1y", days: 365 },
];
const ZERO = "0x0000000000000000000000000000000000000000";
// The lambda reposts at least every HEARTBEAT_HOURS (config.py, default 6h) and
// runs every 15 minutes, so a quote older than that means the lambda is not
// doing its job even though consumers still accept the quote until maxAgeSec.
const HEARTBEAT_SEC = 6 * 3600;
const TICK_SEC = 15 * 60;
const NOW_POLL_MS = 60_000;

const TEXT_COLOR = "var(--color-base-content)";
const FAINT_GRID = "color-mix(in srgb, var(--color-base-content) 10%, transparent)";
const FAINT_TICK = "color-mix(in srgb, var(--color-base-content) 50%, transparent)";
const tooltipContentStyle = {
  backgroundColor: "var(--color-base-100)",
  border: "1px solid color-mix(in srgb, var(--color-base-content) 20%, transparent)",
  fontSize: 12,
  fontFamily: "monospace",
};

// ── tiny ABI builder + safe reader (same pattern as oracles-v2) ───────

const fn = (name: string, inputs: string[] = [], outputs: string[] = []) => ({
  type: "function" as const,
  name,
  stateMutability: "view" as const,
  inputs: inputs.map((t, i) => ({ name: `a${i}`, type: t })),
  outputs: outputs.map(t => ({ type: t })),
});
const RISK_ABI = [
  fn("description", [], ["string"]),
  fn("maxAgeSec", [], ["uint256"]),
  fn("minUpdateIntervalSec", [], ["uint256"]),
  fn("lastPostTimestamp", [], ["uint256"]),
  fn("tenorBucketCount", [], ["uint256"]),
  fn("tenorBuckets", ["uint256"], ["uint256"]),
  fn("riskPremiums", ["uint256"], ["int256", "int256", "uint256"]),
] as unknown as Abi;
const WRAPPER_ABI = [fn("downstream", [], ["address"])] as unknown as Abi;
const TENOR_RATE_ABI = [fn("getRateByTenor", ["uint256"], ["int256", "bool"])] as unknown as Abi;
const ADAPTER_ABI = [fn("aavePool", [], ["address"]), fn("asset", [], ["address"])] as unknown as Abi;
const POOL_ABI = [fn("ADDRESSES_PROVIDER", [], ["address"])] as unknown as Abi;
const PROVIDER_ABI = [fn("getPoolDataProvider", [], ["address"])] as unknown as Abi;
const DATA_PROVIDER_ABI = [
  fn(
    "getReserveData",
    ["address"],
    [
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint256",
      "uint40",
    ],
  ),
] as unknown as Abi;

type ReadClient = NonNullable<ReturnType<typeof usePublicClient>>;

async function readOr<T>(
  client: ReadClient,
  address: string,
  abi: Abi,
  functionName: string,
  args: readonly unknown[],
  fallback: T,
): Promise<T> {
  try {
    if (!isAddress(address)) return fallback;
    const out = (await client.readContract({ address: address as `0x${string}`, abi, functionName, args })) as T;
    return out ?? fallback;
  } catch {
    return fallback;
  }
}

const isNonZero = (a: string) => isAddress(a) && a.toLowerCase() !== ZERO;

/** "Aave V3 USDC Variable Borrow Risk Premium" → "Aave V3 USDC Borrow";
 *  "… Risk Premium (1d, signal engine)" → "Aave V3 USDC Borrow · 1d signal engine". */
const label = (description: string) =>
  description
    .replace(/\bVariable\s+/i, "")
    .replace(/\s*Risk Premium\s*/i, " ")
    .replace(/\s*\(([^)]*)\)\s*$/, (_, x: string) => ` · ${x.replace(/,\s*/g, " ")}`)
    .replace(/\s+/g, " ")
    .trim();

/** Follow an upgradability wrapper to its downstream, else the address itself. */
async function resolveDownstream(client: ReadClient, address: string): Promise<string> {
  const d = await readOr<string>(client, address, WRAPPER_ABI, "downstream", [], ZERO);
  return isNonZero(d) ? d.toLowerCase() : address.toLowerCase();
}

// ── on-chain "now" per oracle ─────────────────────────────────────────

type TenorNow = {
  tenor: number;
  up: number;
  lo: number;
  updatedAt: number;
  baseFix: number | null;
  baseFixValid: boolean;
  baseVar: number | null;
  baseVarValid: boolean;
};

type OracleNow = {
  description: string;
  maxAgeSec: number;
  minUpdateIntervalSec: number;
  lastPostTimestamp: number;
  tenors: TenorNow[];
  utilization: number | null;
};

async function readOracleNow(client: ReadClient, oracle: string, markets: MarketRow[]): Promise<OracleNow> {
  const [description, maxAge, minUpd, lastPost, count] = await Promise.all([
    readOr<string>(client, oracle, RISK_ABI, "description", [], ""),
    readOr<bigint>(client, oracle, RISK_ABI, "maxAgeSec", [], 0n),
    readOr<bigint>(client, oracle, RISK_ABI, "minUpdateIntervalSec", [], 0n),
    readOr<bigint>(client, oracle, RISK_ABI, "lastPostTimestamp", [], 0n),
    readOr<bigint>(client, oracle, RISK_ABI, "tenorBucketCount", [], 0n),
  ]);
  const buckets = await Promise.all(
    Array.from({ length: Number(count) }, (_, i) =>
      readOr<bigint>(client, oracle, RISK_ABI, "tenorBuckets", [BigInt(i)], 0n),
    ),
  );
  const tenors: TenorNow[] = await Promise.all(
    buckets.map(async b => {
      const tenor = Number(b);
      const [up, lo, updatedAt] = await readOr<readonly [bigint, bigint, bigint]>(
        client,
        oracle,
        RISK_ABI,
        "riskPremiums",
        [b],
        [0n, 0n, 0n],
      );
      // Each tenor has a pay-fixed (rateType 0) and a pay-variable (rateType 1)
      // market with its own base-rate wrapper; the offer composes with the
      // fixed side's base, the bid with the variable side's.
      const fixMarket = markets.find(m => m.swapTerm === tenor && m.rateType === 0) ?? null;
      const varMarket = markets.find(m => m.swapTerm === tenor && m.rateType === 1) ?? null;
      const readBase = async (m: MarketRow | null) => {
        if (!m) return { rate: null as number | null, valid: false };
        const r = await readOr<readonly [bigint, boolean] | null>(
          client,
          m.baseSwapRateOracle,
          TENOR_RATE_ABI,
          "getRateByTenor",
          [b],
          null,
        );
        return r ? { rate: Number(r[0]) / 1e18, valid: r[1] } : { rate: null, valid: false };
      };
      const [baseFix, baseVar] = await Promise.all([readBase(fixMarket), readBase(varMarket)]);
      return {
        tenor,
        up: Number(up) / 1e18,
        lo: Number(lo) / 1e18,
        updatedAt: Number(updatedAt),
        baseFix: baseFix.rate,
        baseFixValid: baseFix.valid,
        baseVar: baseVar.rate,
        baseVarValid: baseVar.valid,
      };
    }),
  );
  return {
    description,
    maxAgeSec: Number(maxAge),
    minUpdateIntervalSec: Number(minUpd),
    lastPostTimestamp: Number(lastPost),
    tenors,
    utilization: await readSpotUtilization(client, markets[0]?.referenceRateOracle),
  };
}

/** Spot Aave utilization discovered from the reference-rate adapter: adapter →
 * pool → addresses provider → data provider → reserve totals. Null for any
 * non-Aave market or a broken hop. */
async function readSpotUtilization(client: ReadClient, referenceOracle: string | undefined): Promise<number | null> {
  if (!referenceOracle) return null;
  const adapter = await resolveDownstream(client, referenceOracle);
  const [pool, asset] = await Promise.all([
    readOr<string>(client, adapter, ADAPTER_ABI, "aavePool", [], ZERO),
    readOr<string>(client, adapter, ADAPTER_ABI, "asset", [], ZERO),
  ]);
  if (!isNonZero(pool) || !isNonZero(asset)) return null;
  const provider = await readOr<string>(client, pool, POOL_ABI, "ADDRESSES_PROVIDER", [], ZERO);
  const dataProvider = await readOr<string>(client, provider, PROVIDER_ABI, "getPoolDataProvider", [], ZERO);
  const r = await readOr<readonly bigint[] | null>(
    client,
    dataProvider,
    DATA_PROVIDER_ABI,
    "getReserveData",
    [asset],
    null,
  );
  if (!r || r.length < 5) return null;
  const totalAToken = Number(r[2]);
  const debt = Number(r[3]) + Number(r[4]);
  return totalAToken > 0 ? debt / totalAToken : null;
}

// ── page ──────────────────────────────────────────────────────────────

function StatCard({
  title,
  value,
  sub,
  tone,
}: {
  title: string;
  value: string;
  sub?: string;
  tone?: "success" | "warning" | "error";
}) {
  return (
    <div className="stat bg-base-200 p-4">
      <div className="stat-title text-xs uppercase tracking-wider">{title}</div>
      <div className={`stat-value text-xl font-mono ${tone ? `text-${tone}` : ""}`}>{value}</div>
      {sub && <div className="stat-desc text-xs mt-1">{sub}</div>}
    </div>
  );
}

const RiskPremiumPage: NextPage = () => {
  // Mainnet by default (the deep link may override); the wallet's network is irrelevant here.
  const [chainId, setChainId] = useState<number>(chains.mainnet.id);
  const chainName = CHAIN_NAMES[chainId];
  const publicClient = usePublicClient({ chainId });

  const [markets, setMarkets] = useState<MarketRow[]>([]);
  // Oracles seen in the latest posts (indexer). Not the whole list — see `oracles`.
  const [recentOracles, setRecentOracles] = useState<string[]>([]);
  // Each market's risk-premium source resolved through its wrapper, by market index.
  const [resolved, setResolved] = useState<string[]>([]);
  // Deep-linked oracle, scoped to the chain the link named: listed only while
  // that chain is selected (it came from a real card), force-selected once.
  const [linked, setLinked] = useState<{ chainId: number; oracle: string } | null>(null);
  const wantedApplied = useRef(false);
  const [oracle, setOracle] = useState<string>("");
  const [descriptions, setDescriptions] = useState<Record<string, string>>({});
  const [rangeDays, setRangeDays] = useState(30);
  const [tenor, setTenor] = useState<number | null>(null);
  const [showRealized, setShowRealized] = useState(false);

  const [posts, setPosts] = useState<Post[]>([]);
  const [now, setNow] = useState<OracleNow | null>(null);
  // Hourly history per side: the pay-fixed market's base is tenor-bumped, the
  // receive-fixed market's is raw, so each edge of the band composes on its own.
  const [samples, setSamples] = useState<{ fix: RateSample[]; flt: RateSample[] }>({ fix: [], flt: [] });
  const [loading, setLoading] = useState({ discover: false, posts: false, now: false, realized: false });
  const [error, setError] = useState<string | null>(null);
  const [nowTs, setNowTs] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const id = setInterval(() => setNowTs(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);

  // Deep link from the Slack post card: ?chain=mainnet&oracle=0x… Read once on
  // mount (not via useSearchParams, which would need a Suspense boundary).
  // True while the selection is the discovery default (not chosen by the user or
  // the deep link), so the USDC oracle can take over once labels are known.
  const oracleAuto = useRef(true);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const chain = q.get("chain");
    const id = Object.entries(CHAIN_NAMES).find(([, n]) => n === chain)?.[0];
    if (id) setChainId(Number(id));
    const o = q.get("oracle")?.toLowerCase();
    if (o && isAddress(o)) setLinked({ chainId: id ? Number(id) : chains.mainnet.id, oracle: o });
  }, []);
  const wanted = linked && linked.chainId === chainId ? linked.oracle : null;

  // 1. Discover recent posters + markets for the chain (indexer).
  useEffect(() => {
    let cancelled = false;
    setLoading(l => ({ ...l, discover: true }));
    setError(null);
    Promise.all([fetchRecentOracles(chainName), fetchMarkets(chainName)])
      .then(([os, ms]) => {
        if (cancelled) return;
        setRecentOracles(os);
        setMarkets(ms);
        setResolved([]);
      })
      .catch(e => !cancelled && setError(String(e?.message ?? e)))
      .finally(() => !cancelled && setLoading(l => ({ ...l, discover: false })));
    return () => {
      cancelled = true;
    };
  }, [chainName]);

  // 1a. Resolve every market's premium source through its wrapper, once per chain.
  useEffect(() => {
    if (!publicClient || markets.length === 0) {
      setResolved([]);
      return;
    }
    let cancelled = false;
    Promise.all(
      markets.map(m =>
        m.riskPremiumOracle ? resolveDownstream(publicClient, m.riskPremiumOracle) : Promise.resolve(""),
      ),
    ).then(r => !cancelled && setResolved(r));
    return () => {
      cancelled = true;
    };
  }, [publicClient, markets]);

  // The selector: recent posters ∪ every oracle a market points at ∪ the deep-linked
  // address. Recent posts alone would drop an oracle that stopped posting — the
  // one this page most needs to show — as active oracles fill the result set.
  const oracles = useMemo(() => {
    const set = new Set(recentOracles);
    for (const r of resolved) if (r) set.add(r);
    if (wanted) set.add(wanted);
    return [...set].sort();
  }, [recentOracles, resolved, wanted]);

  // Selection: the deep link wins once; otherwise keep the current choice while it
  // exists on this chain, else fall back to the first (the USDC label effect may retarget).
  // `linked` is never cleared, so the linked oracle survives discovery completing;
  // `wanted` is null on any other chain, so it never leaks across a network switch.
  useEffect(() => {
    if (oracles.length === 0) {
      setOracle("");
      return;
    }
    if (wanted && !wantedApplied.current && oracles.includes(wanted)) {
      wantedApplied.current = true;
      oracleAuto.current = false;
      setOracle(wanted);
      return;
    }
    setOracle(prev => {
      if (oracles.includes(prev)) return prev;
      oracleAuto.current = true;
      return oracles[0];
    });
  }, [oracles, wanted]);

  // Markets that reference the selected oracle — gives tenor → market for base rate and realized.
  const marketsForOracle = useMemo(
    () => markets.filter((_, i) => resolved[i] === oracle.toLowerCase()),
    [markets, resolved, oracle],
  );

  // 1b. Label each oracle by its on-chain description (unique per chain today: USDC, USDT).
  useEffect(() => {
    if (!publicClient || oracles.length === 0) return;
    let cancelled = false;
    Promise.all(oracles.map(o => readOr<string>(publicClient, o, RISK_ABI, "description", [], ""))).then(ds => {
      if (cancelled) return;
      setDescriptions(Object.fromEntries(oracles.map((o, i) => [o, ds[i]])));
      // Default = the USDC oracle that is actually posting (a market-wired oracle
      // the indexer has no rows for, e.g. the 1d signal oracle, must not win by sort order).
      const isUsdc = (i: number) => /\bUSDC\b/.test(ds[i]);
      const usdc = oracles.find((o, i) => isUsdc(i) && recentOracles.includes(o)) ?? oracles.find((_, i) => isUsdc(i));
      if (oracleAuto.current && usdc) setOracle(usdc);
    });
    return () => {
      cancelled = true;
    };
  }, [publicClient, oracles, recentOracles]);

  // 3. Posts for the oracle over the range.
  useEffect(() => {
    if (!oracle) {
      setPosts([]);
      return;
    }
    let cancelled = false;
    // Drop the previous selection's posts first: a failed fetch must leave the
    // chart empty, never showing another oracle's history under this name.
    setPosts([]);
    setLoading(l => ({ ...l, posts: true }));
    fetchPosts(chainName, oracle, nowTs - rangeDays * DAY)
      .then(ps => {
        if (cancelled) return;
        setPosts(ps);
        const tenors = [...new Set(ps.map(p => p.tenor))].sort((a, b) => a - b);
        setTenor(t => (t && tenors.includes(t) ? t : (tenors[0] ?? null)));
      })
      .catch(e => !cancelled && setError(String(e?.message ?? e)))
      .finally(() => !cancelled && setLoading(l => ({ ...l, posts: false })));
    return () => {
      cancelled = true;
    };
    // nowTs intentionally excluded: the range re-fetches on user action, not every 30s.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainName, oracle, rangeDays]);

  // 4. On-chain "now" for the oracle: read on selection change and once a
  // minute after, so liveness tracks new posts while the page stays open. A
  // read that outlives its selection (or its interval slot) is discarded.
  useEffect(() => {
    if (!publicClient || !oracle) {
      setNow(null);
      return;
    }
    let cancelled = false;
    const read = () => {
      setLoading(l => ({ ...l, now: true }));
      readOracleNow(publicClient, oracle, marketsForOracle)
        .then(n => !cancelled && setNow(n))
        .catch(e => !cancelled && setError(String(e?.message ?? e)))
        .finally(() => !cancelled && setLoading(l => ({ ...l, now: false })));
    };
    read();
    const id = setInterval(read, NOW_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [publicClient, oracle, marketsForOracle]);

  // 5. Realized overlay: hourly history for both markets at this tenor.
  const fixMarket = useMemo(
    () => marketsForOracle.find(m => m.swapTerm === tenor && m.rateType === 0) ?? null,
    [marketsForOracle, tenor],
  );
  const fltMarket = useMemo(
    () => marketsForOracle.find(m => m.swapTerm === tenor && m.rateType === 1) ?? null,
    [marketsForOracle, tenor],
  );
  const tenorMarket = fixMarket ?? fltMarket;
  useEffect(() => {
    if (!showRealized || !tenorMarket || !tenor) {
      setSamples({ fix: [], flt: [] });
      return;
    }
    let cancelled = false;
    // Drop the previous selection's history first: a failed fetch must leave the
    // overlay empty, never scoring these posts against another market's rates.
    setSamples({ fix: [], flt: [] });
    setLoading(l => ({ ...l, realized: true }));
    const since = nowTs - rangeDays * DAY;
    const fetchSide = (m: MarketRow | null) =>
      m ? fetchRateHistory(chainName, m.marketId, tenor, since) : Promise.resolve([] as RateSample[]);
    Promise.all([fetchSide(fixMarket), fetchSide(fltMarket)])
      .then(([fix, flt]) => !cancelled && setSamples({ fix, flt }))
      .catch(e => !cancelled && setError(String(e?.message ?? e)))
      .finally(() => !cancelled && setLoading(l => ({ ...l, realized: false })));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showRealized, tenorMarket, fixMarket, fltMarket, tenor, chainName, rangeDays]);

  // ── derived ──────────────────────────────────────────────────────

  const tenors = useMemo(() => [...new Set(posts.map(p => p.tenor))].sort((a, b) => a - b), [posts]);
  const tenorPosts = useMemo(() => posts.filter(p => p.tenor === tenor), [posts, tenor]);

  const chartData = useMemo(
    () =>
      tenorPosts.map(p => {
        const baseFix = showRealized ? baseAt(p.ts, samples.fix) : null;
        const baseFlt = showRealized ? baseAt(p.ts, samples.flt) : null;
        // The reference rate is the same on both sides; score from whichever has history.
        const ref = samples.fix.length ? samples.fix : samples.flt;
        const realized = showRealized && tenor ? realizedOver(p.ts, tenor, ref, nowTs) : null;
        return {
          date: fmtDate(p.ts),
          up: p.up * 100,
          lo: p.lo * 100,
          baseFix: baseFix == null ? undefined : baseFix * 100,
          baseFlt: baseFlt == null ? undefined : baseFlt * 100,
          band: baseFix == null || baseFlt == null ? undefined : [(baseFlt - p.lo) * 100, (baseFix + p.up) * 100],
          realized: realized == null ? undefined : realized * 100,
        };
      }),
    [tenorPosts, showRealized, samples, tenor, nowTs],
  );

  // Consumers judge freshness by each bucket's updatedAt (the lambda's signed
  // observedAt), not by the relay's block time in lastPostTimestamp — use the
  // oldest bucket, falling back to lastPostTimestamp for an oracle with no buckets.
  const freshTs = now ? (now.tenors.length ? Math.min(...now.tenors.map(t => t.updatedAt)) : now.lastPostTimestamp) : 0;
  const age = freshTs ? nowTs - freshTs : null;
  // Green: within the lambda's heartbeat. Yellow: the lambda missed a heartbeat
  // but the quote is still valid. Red: past maxAgeSec, consumers reject it.
  const expectedBy = now?.maxAgeSec ? Math.min(HEARTBEAT_SEC, now.maxAgeSec / 2) + TICK_SEC : HEARTBEAT_SEC + TICK_SEC;
  const liveness: { tone: "success" | "warning" | "error"; label: string } | null =
    age == null || !now
      ? null
      : now.maxAgeSec && age > now.maxAgeSec
        ? { tone: "error", label: "stale: consumers reject the quote" }
        : age > expectedBy
          ? { tone: "warning", label: "lambda missed its heartbeat" }
          : { tone: "success", label: "" };

  // Latest post per tenor with the move vs the previous one (from the indexer).
  const latestByTenor = useMemo(() => {
    const out = new Map<number, { last: Post; prev: Post | null }>();
    for (const p of posts) {
      const cur = out.get(p.tenor);
      out.set(p.tenor, { last: p, prev: cur ? cur.last : null });
    }
    return out;
  }, [posts]);

  const explorer = SUPPORTED_CHAINS.find(c => c.id === chainId)?.blockExplorers?.default?.url;
  const short = (a: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "—");
  const deltaTone = (d: number | null) =>
    d == null || Math.abs(d) < 5e-7 ? "text-base-content/60" : d > 0 ? "text-success" : "text-error";

  // ── render ───────────────────────────────────────────────────────

  return (
    <div className="container mx-auto p-4 md:p-6 max-w-6xl">
      <div className="flex items-start justify-between mb-4 gap-4 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold uppercase tracking-wider">Risk Premium</h1>
          {oracle && (
            <div className="font-mono text-sm mt-1 flex items-center gap-2 flex-wrap">
              <span>{label(descriptions[oracle] || now?.description || "") || "RiskRateOracle"}</span>
              <span className="text-base-content/60 break-all">{oracle}</span>
              {explorer && (
                <a
                  className="link text-base-content/60"
                  href={`${explorer}/address/${oracle}`}
                  target="_blank"
                  rel="noreferrer"
                  title="Open on block explorer"
                  aria-label="Open on block explorer"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="w-3.5 h-3.5"
                  >
                    <path d="M14 3h7v7" />
                    <path d="M21 3 10 14" />
                    <path d="M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5" />
                  </svg>
                </a>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Controls */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="join">
          {SUPPORTED_CHAINS.map(c => (
            <button
              key={c.id}
              className={`btn btn-sm join-item ${chainId === c.id ? "btn-primary" : "btn-ghost"}`}
              onClick={() => setChainId(c.id)}
            >
              {CHAIN_NAMES[c.id]}
            </button>
          ))}
        </div>
        <select
          className="select select-sm select-bordered font-mono"
          value={oracle}
          onChange={e => {
            oracleAuto.current = false;
            setOracle(e.target.value);
          }}
          disabled={oracles.length === 0}
        >
          {oracles.length === 0 && <option value="">no posts on {chainName}</option>}
          {oracles.map(o => (
            <option key={o} value={o}>
              {label(descriptions[o] || "") || short(o)}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <div className="alert alert-error font-mono text-sm mb-4">
          <span>{error}</span>
        </div>
      )}
      {loading.discover && <div className="text-base-content/60 font-mono text-sm mb-4">Discovering oracles…</div>}

      {/* Liveness + now */}
      {oracle && (
        <div className="grid grid-cols-2 gap-4 mb-4">
          <StatCard
            title="Last post"
            value={age == null ? "—" : fmtAgo(age)}
            sub={liveness && liveness.tone !== "success" ? liveness.label : undefined}
            tone={liveness?.tone}
          />
          <StatCard title="Spot utilization" value={now?.utilization == null ? "—" : fmtPct(now.utilization, 1)} />
        </div>
      )}

      {/* Per-tenor table: on-chain now + move vs previous post */}
      {now && now.tenors.length > 0 && (
        <div className="card bg-base-200 p-4 mb-4">
          <h3 className="font-mono text-xs uppercase tracking-wider text-base-content/60 mb-3">Current quote</h3>
          <div className="overflow-x-auto">
            <table className="table table-sm font-mono whitespace-nowrap">
              <thead>
                <tr>
                  <th>tenor</th>
                  <th className="text-right">pay-fixed premium</th>
                  <th className="text-right">receive-fixed premium</th>
                  <th className="text-right">pay-fixed base</th>
                  <th className="text-right">pay-fixed rate</th>
                  <th className="text-right">receive-fixed base</th>
                  <th className="text-right">receive-fixed rate</th>
                </tr>
              </thead>
              <tbody>
                {now.tenors.map(t => {
                  const hist = latestByTenor.get(t.tenor);
                  const dUp = hist?.prev ? hist.last.up - hist.prev.up : null;
                  const dLo = hist?.prev ? hist.last.lo - hist.prev.lo : null;
                  return (
                    <tr key={t.tenor} className={t.tenor === tenor ? "bg-base-300" : ""}>
                      <td>
                        <button className="link link-hover" onClick={() => setTenor(t.tenor)}>
                          {fmtTenor(t.tenor)}
                        </button>
                      </td>
                      <td className="text-right whitespace-nowrap">
                        {fmtPct(t.up)} <span className={`text-xs ${deltaTone(dUp)}`}>({fmtBp(dUp)})</span>
                      </td>
                      <td className="text-right whitespace-nowrap">
                        {fmtPct(t.lo)} <span className={`text-xs ${deltaTone(dLo)}`}>({fmtBp(dLo)})</span>
                      </td>
                      <td className={`text-right ${t.baseFix != null && !t.baseFixValid ? "text-error" : ""}`}>
                        {fmtPct(t.baseFix)}
                      </td>
                      <td className="text-right text-success">{t.baseFix == null ? "—" : fmtPct(t.baseFix + t.up)}</td>
                      <td className={`text-right ${t.baseVar != null && !t.baseVarValid ? "text-error" : ""}`}>
                        {fmtPct(t.baseVar)}
                      </td>
                      <td className="text-right text-warning">{t.baseVar == null ? "—" : fmtPct(t.baseVar - t.lo)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Chart */}
      {oracle && (
        <div className="card bg-base-200 p-4 mb-4">
          <div className="flex items-center justify-between gap-3 mb-3 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-xs uppercase tracking-wider text-base-content/60 font-mono">Tenor:</span>
              <div role="tablist" className="tabs tabs-boxed bg-base-300">
                {tenors.map(t => (
                  <button
                    key={t}
                    role="tab"
                    className={`tab font-mono text-xs ${tenor === t ? "tab-active" : ""}`}
                    onClick={() => setTenor(t)}
                  >
                    {fmtTenor(t)}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs uppercase tracking-wider text-base-content/60 font-mono">Range:</span>
              <div className="join">
                {RANGES.map(r => (
                  <button
                    key={r.days}
                    className={`btn btn-xs join-item ${rangeDays === r.days ? "btn-primary" : "btn-ghost"}`}
                    onClick={() => setRangeDays(r.days)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>
            <label className="label cursor-pointer gap-2">
              <span className="label-text font-mono text-xs">realized (approx.)</span>
              <input
                type="checkbox"
                className="toggle toggle-sm toggle-primary"
                checked={showRealized}
                onChange={e => setShowRealized(e.target.checked)}
              />
            </label>
          </div>

          {showRealized && !tenorMarket && (
            <div className="alert alert-warning text-xs font-mono mb-3">
              <span>
                No market on {chainName} references this oracle at {tenor ? fmtTenor(tenor) : "this tenor"} — no base or
                reference history to score against.
              </span>
            </div>
          )}

          {loading.posts ? (
            <div className="flex items-center justify-center h-[360px] text-base-content/40 text-sm">
              Loading posts…
            </div>
          ) : chartData.length === 0 ? (
            <div className="flex items-center justify-center h-[360px] text-base-content/40 text-sm">
              No posts in range
            </div>
          ) : (
            <ResponsiveContainer width="100%" height={380}>
              <ComposedChart data={chartData} margin={{ top: 8, right: 16, bottom: 0, left: 8 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} minTickGap={40} />
                <YAxis
                  tick={{ fontSize: 10, fill: FAINT_TICK }}
                  tickLine={false}
                  tickFormatter={v => `${Number(v).toFixed(2)}%`}
                  domain={["auto", "auto"]}
                  width={64}
                />
                <Tooltip
                  contentStyle={tooltipContentStyle}
                  itemStyle={{ color: TEXT_COLOR }}
                  labelStyle={{ color: TEXT_COLOR, fontWeight: 600 }}
                  formatter={(value, name) => {
                    if (value == null) return ["—", name];
                    if (Array.isArray(value))
                      return [`${Number(value[0]).toFixed(3)}% – ${Number(value[1]).toFixed(3)}%`, name];
                    return [`${Number(value).toFixed(3)}%`, name];
                  }}
                />
                <Legend
                  wrapperStyle={{ fontSize: 11, fontFamily: "monospace", paddingTop: 8 }}
                  iconType="rect"
                  formatter={v => <span style={{ color: TEXT_COLOR }}>{v}</span>}
                />
                {showRealized ? (
                  <>
                    <Area
                      dataKey="band"
                      name="quote band"
                      fill="color-mix(in srgb, var(--color-primary) 22%, transparent)"
                      stroke="none"
                      isAnimationActive={false}
                    />
                    <Line
                      type="stepAfter"
                      dataKey="baseFix"
                      name="pay-fixed base"
                      stroke="var(--color-primary)"
                      strokeWidth={2}
                      dot={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="stepAfter"
                      dataKey="baseFlt"
                      name="receive-fixed base"
                      stroke="var(--color-primary)"
                      strokeWidth={1}
                      strokeDasharray="4 3"
                      dot={false}
                      isAnimationActive={false}
                    />
                    <Line
                      type="monotone"
                      dataKey="realized"
                      name="realized (approx.)"
                      stroke="var(--color-error)"
                      strokeWidth={2}
                      dot={{ r: 2 }}
                      connectNulls
                      isAnimationActive={false}
                    />
                  </>
                ) : (
                  <>
                    <Line
                      type="stepAfter"
                      dataKey="up"
                      name="pay-fixed premium"
                      stroke="var(--color-success)"
                      strokeWidth={2}
                      dot={{ r: 2 }}
                      isAnimationActive={false}
                    />
                    <Line
                      type="stepAfter"
                      dataKey="lo"
                      name="receive-fixed premium"
                      stroke="var(--color-warning)"
                      strokeWidth={2}
                      dot={{ r: 2 }}
                      isAnimationActive={false}
                    />
                  </>
                )}
              </ComposedChart>
            </ResponsiveContainer>
          )}
          <div className="text-xs text-base-content/50 mt-2 font-mono">
            {tenorPosts.length} posts in the last {RANGES.find(r => r.days === rangeDays)?.label ?? `${rangeDays}d`} ·
            source: indexer riskPremiumPosted
          </div>
        </div>
      )}
    </div>
  );
};

export default RiskPremiumPage;
