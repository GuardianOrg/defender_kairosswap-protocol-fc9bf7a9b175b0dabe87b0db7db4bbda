"use client";

/**
 * Oracle Debug v2
 * ----------------
 * Read-only inspector for the v2 oracle stack. There are exactly two oracle
 * implementations we care about:
 *
 *   - Reference rate: `CumulativeIndexBorrow*` / `CumulativeIndexSupply*` adapters.
 *     Markets reference these directly as `referenceRateOracle` — there is no
 *     upgradability wrapper, by design. The adapter returns a RAW, live,
 *     projected-forward cumulative borrow/supply index in RAY (1e27) via
 *     `getCumulativeIndex() -> (uint256 rayIndex, bool isValid)` — it is NOT a rate
 *     or an average. (The page still tolerates a wrapper here if anyone ever
 *     fronts one — discovery walks downstream pointers either way.)
 *   - Base rate: `IndexBaseRateV1` (the "Average Index" oracle), behind an
 *     `UpgradableTenorRateOracle` wrapper that markets reference as
 *     `baseSwapRateOracle`. It keeps an N=8 ring buffer of
 *     `(timestamp, rayIndex)` observations, converts the source index into a
 *     trailing TWAR (`twarWindowSec` — the team's chosen value is 12h) and bumps
 *     it per tenor: `getRates([tenors]) -> (int256[], bool)`.
 *
 * Each card represents one underlying oracle and folds its wrapper's governance
 * state (downstream pointer, pending-downstream timelock, emergency cutoff,
 * upgradability) into a strip at the top. A SwapCore oracle slot that points at
 * anything off-stack (legacy oracle, non-oracle address) is surfaced only in a
 * compact "Unexpected oracle wiring" warning panel.
 *
 * Discovery merges the indexer (market -> oracle wiring), `deployedContracts.ts`,
 * and a manual address box (persisted to localStorage). SwapCore reads go through
 * the indexer; oracle reads are direct on-chain calls.
 */
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import type { NextPage } from "next";
import { type Abi, getAddress, isAddress } from "viem";
import * as chains from "viem/chains";
import { usePublicClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { INDEXER_URL } from "~~/utils/apiBase";

// ────────────────────────────────────────────────────────────────────────────
// Constants
// ────────────────────────────────────────────────────────────────────────────

const ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 24 * 60 * 60;
const YEAR = 365 * DAY;
const RAY = 10n ** 27n;

// Chains the indexer recognizes (must also be in scaffold.config targetNetworks)
const CHAIN_NAMES: Record<number, string> = { 1: "mainnet", 31337: "hardhat", 8453: "base", 11155111: "sepolia" };
const SUPPORTED_CHAINS = [chains.mainnet, chains.base, chains.sepolia, chains.hardhat];

const PROBE_TENORS: { label: string; seconds: number }[] = [
  { label: "7d", seconds: 7 * DAY },
  { label: "30d", seconds: 30 * DAY },
  { label: "60d", seconds: 60 * DAY },
  { label: "90d", seconds: 90 * DAY },
  { label: "180d", seconds: 180 * DAY },
  { label: "1y", seconds: YEAR },
];

// ────────────────────────────────────────────────────────────────────────────
// Tiny ABI builder + safe reader
// ────────────────────────────────────────────────────────────────────────────

type AbiOut = { name?: string; type: string };
const fn = (name: string, inputs: string[] = [], outputs: (string | AbiOut)[] = []) => ({
  type: "function" as const,
  name,
  stateMutability: "view" as const,
  inputs: inputs.map((t, i) => ({ name: `a${i}`, type: t })),
  outputs: outputs.map(o => (typeof o === "string" ? { type: o } : o)),
});

const META_ABI = [fn("description", [], ["string"]), fn("decimals", [], ["uint8"])] as unknown as Abi;
const CUMULATIVE_ABI = [fn("getCumulativeIndex", [], ["uint256", "bool"])] as unknown as Abi;
const TENOR_ABI = [
  fn("getRateByTenor", ["uint256"], ["int256", "bool"]),
  fn("getRates", ["uint256[]"], ["int256[]", "bool"]),
] as unknown as Abi;
const RATE_ABI = [fn("getRate", [], ["int256", "bool"])] as unknown as Abi;
const INDEX_BASE_RATE_ABI = [
  fn("source", [], ["address"]),
  fn("minimum", [], ["address"]),
  fn("twarWindowSec", [], ["uint256"]),
  fn("minSpacingSec", [], ["uint256"]),
  fn("head", [], ["uint8"]),
  fn("count", [], ["uint8"]),
  fn("N", [], ["uint8"]),
  fn(
    "observations",
    ["uint256"],
    [
      { name: "timestamp", type: "uint64" },
      { name: "rayIndex", type: "uint192" },
    ],
  ),
  fn("findLeftAnchorIndex", ["uint256"], ["uint8", "bool"]),
] as unknown as Abi;
const WRAPPER_ABI = [
  fn("downstream", [], ["address"]),
  fn("pendingDownstream", [], ["address"]),
  fn("pendingDownstreamActivation", [], ["uint256"]),
  fn("emergencyCutoff", [], ["bool"]),
  fn("cutoffPermanent", [], ["bool"]),
  fn("upgradabilityRenounced", [], ["bool"]),
  fn("pendingRenouncementActivation", [], ["uint256"]),
  fn("defaultTenorSeconds", [], ["uint256"]),
  fn("owner", [], ["address"]),
  fn("pendingOwner", [], ["address"]),
] as unknown as Abi;
const PROTOCOL_ABI = [
  fn("aavePool", [], ["address"]),
  fn("comet", [], ["address"]),
  fn("morpho", [], ["address"]),
  fn("asset", [], ["address"]),
  fn("marketId", [], ["bytes32"]),
] as unknown as Abi;
const MINIMUM_ABI = [
  fn("getMinimumWad", [], ["uint256", "bool"]),
  fn("asset", [], ["address"]),
  fn("dataProvider", [], ["address"]),
] as unknown as Abi;
const ERC20_ABI = [fn("symbol", [], ["string"])] as unknown as Abi;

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

// ────────────────────────────────────────────────────────────────────────────
// Formatting helpers
// ────────────────────────────────────────────────────────────────────────────

function fmtWadPct(v: bigint | undefined | null, digits = 4): string {
  if (v === undefined || v === null) return "—";
  const neg = v < 0n;
  const abs = neg ? -v : v;
  // abs / 1e18 * 100 = abs / 1e16. Keep precision: scale to millionths of a percent.
  const scaled = (abs * 1_000_000n) / 10n ** 16n;
  return `${neg ? "-" : ""}${(Number(scaled) / 1_000_000).toFixed(digits)}%`;
}

function fmtFloatPct(v: number | undefined | null, digits = 4): string {
  if (v === undefined || v === null || !isFinite(v)) return "—";
  return `${(v * 100).toFixed(digits)}%`;
}

function fmtRayMultiplier(v: bigint | undefined): string {
  if (v === undefined) return "—";
  const scaled = (v * 1_000_000n) / RAY;
  return (Number(scaled) / 1_000_000).toFixed(6);
}

function fmtDuration(sec: number | undefined): string {
  if (sec === undefined) return "—";
  if (sec === 0) return "0s";
  if (sec % DAY === 0) return `${sec / DAY}d`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

function fmtRelTime(targetTs: number, nowTs: number): string {
  const dt = targetTs - nowTs;
  const abs = Math.abs(dt);
  const d = Math.floor(abs / DAY);
  const h = Math.floor((abs % DAY) / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = Math.floor(abs % 60);
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  if (m || h || d) parts.push(`${m}m`);
  if (!d && !h) parts.push(`${s}s`);
  return dt >= 0 ? `in ${parts.join(" ")}` : `${parts.join(" ")} ago`;
}

function fmtAbsTime(ts: number | undefined): string {
  if (!ts) return "never";
  return new Date(ts * 1000).toLocaleString();
}

function shortAddr(a: string | undefined): string {
  if (!a) return "—";
  if (a.length < 12) return a;
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

function shortHex(a: string | undefined): string {
  if (!a) return "—";
  if (a.length < 14) return a;
  return `${a.slice(0, 10)}…${a.slice(-6)}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Domain types
// ────────────────────────────────────────────────────────────────────────────

type OracleKind = "cumulativeIndex" | "indexBaseRate";
type Health = "ok" | "degraded" | "invalid";

interface MarketRow {
  marketId: string;
  referenceRateOracle: string;
  baseSwapRateOracle: string;
  riskPremiumOracle?: string;
  swapToken: string;
  swapTokenSymbol?: string;
  leverageMultiplier: string;
  swapTerm: number;
  rateType: number;
  marketOwner?: string;
}

type UsedByRow = MarketRow & { viaWrapper?: string };

interface UsedBy {
  asReference: UsedByRow[];
  asBaseRate: UsedByRow[];
  asRiskPremium: UsedByRow[];
}

function emptyUsedBy(): UsedBy {
  return { asReference: [], asBaseRate: [], asRiskPremium: [] };
}

interface WrapperInfo {
  address: string; // lowercase
  sources: string[]; // where the wrapper address was discovered
  kind: "cumulative" | "tenor";
  pendingDownstream?: string;
  pendingDownstreamActivation?: number;
  emergencyCutoff: boolean;
  cutoffPermanent: boolean;
  upgradabilityRenounced: boolean;
  pendingRenouncementActivation?: number;
  defaultTenorSeconds?: number;
  gatedValue?: bigint | null; // gated current read: raw index (cumulative) or rate@defaultTenor (tenor)
  gatedValid?: boolean;
  decimals?: number;
  owner?: string;
  pendingOwner?: string;
}

interface TwarComputation {
  ok: boolean;
  reason?: string;
  targetTime?: number;
  leftSlot?: number;
  leftTs?: number;
  leftIdx?: bigint;
  span?: number;
  offset?: number;
  historicalIdx?: bigint;
  liveIdx?: bigint;
  ratio?: number;
  lnRatio?: number;
  rWad?: bigint;
}

interface OracleNode {
  address: string; // lowercase — the underlying oracle
  kind: OracleKind;
  description: string;
  decimals: number;
  sources: string[];
  wrapper?: WrapperInfo; // the Upgradable* wrapper fronting this oracle, if any
  // cumulativeIndex
  index?: bigint;
  indexValid?: boolean;
  protocol?: "Aave" | "Compound" | "Morpho" | "Unknown";
  underlying?: { aavePool?: string; comet?: string; morpho?: string; asset?: string; marketParamsId?: string };
  observedRate?: { rate: number; dtSec: number } | null;
  // indexBaseRate
  twarWindowSec?: number;
  minSpacingSec?: number;
  head?: number;
  count?: number;
  N?: number;
  observations?: { ts: number; rayIndex: bigint }[];
  rates?: bigint[];
  ratesValid?: boolean;
  sourceAddr?: string;
  minimumAddr?: string;
  minWad?: bigint | null;
  minOk?: boolean | null;
  minimumAsset?: string;
  minimumDataProvider?: string;
  leftAnchorSlot?: number;
  twar?: TwarComputation;
  // computed after the fact
  usedBy?: UsedBy;
  consumedByBaseRate?: string[]; // IndexBaseRateV1 addresses using this cumulative adapter as source
}

interface UnexpectedEntry {
  address: string; // lowercase
  sources: string[];
  description?: string;
  decimals?: number;
  getRate?: { value: bigint; valid: boolean } | null;
  usedBy: UsedBy;
}

// ────────────────────────────────────────────────────────────────────────────
// Indexer fetch
// ────────────────────────────────────────────────────────────────────────────

async function fetchMarkets(chainName: string): Promise<{ markets: MarketRow[]; error: string | null }> {
  try {
    const query = `{
      marketCreateds(where: { chain: "${chainName}" }, orderBy: "timestamp", orderDirection: "desc", limit: 1000) {
        items { marketId referenceRateOracle baseSwapRateOracle swapToken leverageMultiplier swapTerm rateType }
      }
      marketConfigureds(where: { chain: "${chainName}" }, orderBy: "timestamp", orderDirection: "desc", limit: 1000) {
        items { marketId riskPremiumOracle marketOwner }
      }
    }`;
    const res = await fetch(INDEXER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    const json = await res.json();
    if (json.errors) throw new Error(json.errors[0].message);
    const created: any[] = json.data?.marketCreateds?.items ?? [];
    const configured: any[] = json.data?.marketConfigureds?.items ?? [];
    // Items arrive newest-first; keep only the first (latest) config per market.
    // Without this, multiple configuration events for the same market would
    // leave whichever the indexer ordered last as the displayed value.
    const cfgByMarket = new Map<string, any>();
    for (const c of configured) if (!cfgByMarket.has(c.marketId)) cfgByMarket.set(c.marketId, c);
    const markets: MarketRow[] = created.map(m => {
      const cfg = cfgByMarket.get(m.marketId);
      return {
        marketId: m.marketId,
        referenceRateOracle: (m.referenceRateOracle ?? ZERO).toLowerCase(),
        baseSwapRateOracle: (m.baseSwapRateOracle ?? ZERO).toLowerCase(),
        riskPremiumOracle: cfg?.riskPremiumOracle ? cfg.riskPremiumOracle.toLowerCase() : undefined,
        swapToken: (m.swapToken ?? ZERO).toLowerCase(),
        leverageMultiplier: String(m.leverageMultiplier ?? "0"),
        swapTerm: Number(m.swapTerm ?? 0),
        rateType: Number(m.rateType ?? 0),
        marketOwner: cfg?.marketOwner ? cfg.marketOwner.toLowerCase() : undefined,
      };
    });
    return { markets, error: null };
  } catch (e) {
    return { markets: [], error: (e as Error).message };
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Probing
// ────────────────────────────────────────────────────────────────────────────

const RATE_CONVENTION_NAMES = ["Cumulative", "SpotRate", "SpotCompoundRate"];

function isNonZeroAddr(a: unknown): a is string {
  return typeof a === "string" && isAddress(a) && a.toLowerCase() !== ZERO;
}

/** localStorage key for in-browser index sampling. */
function sampleKey(chainId: number, addr: string) {
  return `oracles-v2:idxsample:${chainId}:${addr}`;
}

function readSample(chainId: number, addr: string): { ts: number; idx: string } | null {
  try {
    const raw = localStorage.getItem(sampleKey(chainId, addr));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.ts === "number" && typeof parsed?.idx === "string") return parsed;
  } catch {
    /* ignore */
  }
  return null;
}

function writeSample(chainId: number, addr: string, ts: number, idx: bigint) {
  try {
    localStorage.setItem(sampleKey(chainId, addr), JSON.stringify({ ts, idx: idx.toString() }));
  } catch {
    /* ignore */
  }
}

function computeTwar(
  observations: { ts: number; rayIndex: bigint }[],
  head: number,
  count: number,
  liveIdx: bigint | undefined,
  liveValid: boolean,
  twarWindowSec: number,
  chainNow: number,
): TwarComputation {
  if (liveIdx === undefined || !liveValid) return { ok: false, reason: "source index invalid" };
  if (chainNow < twarWindowSec) return { ok: false, reason: "chain younger than TWAR window" };
  if (!observations.length || count === 0) return { ok: false, reason: "empty ring buffer" };
  const N = observations.length;
  const targetTime = chainNow - twarWindowSec;
  let leftSlot = -1;
  let leftTs = 0;
  let leftIdx = 0n;
  for (let i = 0; i < count; i++) {
    const ringIdx = (head + N - i) % N;
    const obs = observations[ringIdx];
    if (obs && obs.ts <= targetTime) {
      leftSlot = ringIdx;
      leftTs = obs.ts;
      leftIdx = obs.rayIndex;
      break;
    }
  }
  if (leftSlot < 0) return { ok: false, reason: "no observation old enough to anchor the window" };
  if (liveIdx < leftIdx) return { ok: false, reason: "live index < left anchor (non-monotonic source)" };
  const span = chainNow - leftTs;
  const offset = targetTime - leftTs;
  if (span <= 0) return { ok: false, reason: "degenerate span" };
  const historicalIdx = leftIdx + ((liveIdx - leftIdx) * BigInt(offset)) / BigInt(span);
  if (historicalIdx === 0n || liveIdx < historicalIdx) return { ok: false, reason: "interpolation error" };
  const ratio = Number(liveIdx) / Number(historicalIdx);
  if (!isFinite(ratio) || ratio < 1) return { ok: false, reason: "ratio < 1" };
  const lnRatio = Math.log(ratio);
  const r = (lnRatio * YEAR) / twarWindowSec;
  const rWad = BigInt(Math.round(r * 1e18));
  return {
    ok: true,
    targetTime,
    leftSlot,
    leftTs,
    leftIdx,
    span,
    offset,
    historicalIdx,
    liveIdx,
    ratio,
    lnRatio,
    rWad,
  };
}

type ProbeResult =
  | { type: "node"; node: OracleNode; childAddresses: string[] }
  | { type: "wrapper"; wrapper: WrapperInfo; downstream: string }
  | {
      type: "unexpected";
      entry: {
        address: string;
        sources: string[];
        description?: string;
        decimals?: number;
        getRate?: { value: bigint; valid: boolean } | null;
      };
    };

async function probeOracle(
  client: ReadClient,
  chainId: number,
  addrRaw: string,
  chainNow: number,
  origins: string[],
): Promise<ProbeResult> {
  const address = addrRaw.toLowerCase();
  const description = await readOr<string>(client, address, META_ABI, "description", [], "");
  const decimalsRaw = await readOr<number | bigint>(client, address, META_ABI, "decimals", [], 18);
  const decimals = Number(decimalsRaw);

  // ── Upgradable* wrapper? (has downstream())
  const downstreamRaw = await readOr<string>(client, address, WRAPPER_ABI, "downstream", [], ZERO);
  if (isNonZeroAddr(downstreamRaw)) {
    const downstream = downstreamRaw.toLowerCase();
    const pendingDownstream = await readOr<string>(client, address, WRAPPER_ABI, "pendingDownstream", [], ZERO);
    const pendingDownstreamActivation = Number(
      await readOr<bigint>(client, address, WRAPPER_ABI, "pendingDownstreamActivation", [], 0n),
    );
    const emergencyCutoff = await readOr<boolean>(client, address, WRAPPER_ABI, "emergencyCutoff", [], false);
    const cutoffPermanent = await readOr<boolean>(client, address, WRAPPER_ABI, "cutoffPermanent", [], false);
    const upgradabilityRenounced = await readOr<boolean>(
      client,
      address,
      WRAPPER_ABI,
      "upgradabilityRenounced",
      [],
      false,
    );
    const pendingRenouncementActivation = Number(
      await readOr<bigint>(client, address, WRAPPER_ABI, "pendingRenouncementActivation", [], 0n),
    );
    // Discriminate cumulative vs tenor by the forwarded read surface.
    const ci = await readOr<readonly [bigint, boolean] | null>(
      client,
      address,
      CUMULATIVE_ABI,
      "getCumulativeIndex",
      [],
      null,
    );
    let kind: WrapperInfo["kind"];
    let gatedValue: bigint | null = null;
    let gatedValid: boolean | undefined;
    let defaultTenorSeconds: number | undefined;
    if (ci) {
      kind = "cumulative";
      gatedValue = ci[0];
      gatedValid = ci[1];
    } else {
      kind = "tenor";
      defaultTenorSeconds = Number(await readOr<bigint>(client, address, WRAPPER_ABI, "defaultTenorSeconds", [], 0n));
      if (defaultTenorSeconds > 0) {
        const r = await readOr<readonly [bigint, boolean] | null>(
          client,
          address,
          TENOR_ABI,
          "getRateByTenor",
          [BigInt(defaultTenorSeconds)],
          null,
        );
        if (r) {
          gatedValue = r[0];
          gatedValid = r[1];
        }
      }
    }
    const ownerRaw = await readOr<string>(client, address, WRAPPER_ABI, "owner", [], ZERO);
    const pendingOwnerRaw = await readOr<string>(client, address, WRAPPER_ABI, "pendingOwner", [], ZERO);
    const wrapper: WrapperInfo = {
      address,
      sources: origins,
      kind,
      pendingDownstream: isNonZeroAddr(pendingDownstream) ? pendingDownstream.toLowerCase() : undefined,
      pendingDownstreamActivation: pendingDownstreamActivation || undefined,
      emergencyCutoff,
      cutoffPermanent,
      upgradabilityRenounced,
      pendingRenouncementActivation: pendingRenouncementActivation || undefined,
      defaultTenorSeconds,
      gatedValue,
      gatedValid,
      decimals,
      owner: isNonZeroAddr(ownerRaw) ? ownerRaw.toLowerCase() : undefined,
      pendingOwner: isNonZeroAddr(pendingOwnerRaw) ? pendingOwnerRaw.toLowerCase() : undefined,
    };
    return { type: "wrapper", wrapper, downstream };
  }

  // ── Cumulative index adapter? (has getCumulativeIndex() but no downstream())
  const ci = await readOr<readonly [bigint, boolean] | null>(
    client,
    address,
    CUMULATIVE_ABI,
    "getCumulativeIndex",
    [],
    null,
  );
  if (ci) {
    const aavePool = await readOr<string>(client, address, PROTOCOL_ABI, "aavePool", [], ZERO);
    const comet = await readOr<string>(client, address, PROTOCOL_ABI, "comet", [], ZERO);
    const morpho = await readOr<string>(client, address, PROTOCOL_ABI, "morpho", [], ZERO);
    const asset = await readOr<string>(client, address, PROTOCOL_ABI, "asset", [], ZERO);
    const marketParamsId = await readOr<string>(client, address, PROTOCOL_ABI, "marketId", [], "");
    const protocol: OracleNode["protocol"] = isNonZeroAddr(aavePool)
      ? "Aave"
      : isNonZeroAddr(comet)
        ? "Compound"
        : isNonZeroAddr(morpho)
          ? "Morpho"
          : "Unknown";
    // in-browser observed rate
    let observedRate: OracleNode["observedRate"] = null;
    const prev = readSample(chainId, address);
    if (ci[1]) {
      const dtSec = prev ? chainNow - prev.ts : 0;
      if (prev && dtSec > 0) {
        try {
          const prevIdx = BigInt(prev.idx);
          if (dtSec >= 60 && prevIdx > 0n && ci[0] >= prevIdx) {
            const ratio = Number(ci[0]) / Number(prevIdx);
            const r = (Math.log(ratio) * YEAR) / dtSec;
            if (isFinite(r)) observedRate = { rate: r, dtSec };
          }
        } catch {
          /* ignore */
        }
      }
      // Only overwrite the stored sample when there isn't one yet, or when the
      // existing one is old enough that we just used it (≥60s). Refreshing the
      // page repeatedly inside a 60s window would otherwise reset the timestamp
      // every time and the observed APR would never compute.
      if (!prev || dtSec >= 60) writeSample(chainId, address, chainNow, ci[0]);
    }
    return {
      type: "node",
      node: {
        address,
        kind: "cumulativeIndex",
        description,
        decimals,
        sources: origins,
        index: ci[0],
        indexValid: ci[1],
        protocol,
        underlying: {
          aavePool: isNonZeroAddr(aavePool) ? aavePool.toLowerCase() : undefined,
          comet: isNonZeroAddr(comet) ? comet.toLowerCase() : undefined,
          morpho: isNonZeroAddr(morpho) ? morpho.toLowerCase() : undefined,
          asset: isNonZeroAddr(asset) ? asset.toLowerCase() : undefined,
          marketParamsId: marketParamsId && marketParamsId !== "0x" ? marketParamsId : undefined,
        },
        observedRate,
      },
      childAddresses: [],
    };
  }

  // ── IndexBaseRateV1 (Average Index)? (has source() + twarWindowSec())
  const sourceAddr = await readOr<string>(client, address, INDEX_BASE_RATE_ABI, "source", [], ZERO);
  const twarWindowSec = Number(await readOr<bigint>(client, address, INDEX_BASE_RATE_ABI, "twarWindowSec", [], 0n));
  if (isNonZeroAddr(sourceAddr) && twarWindowSec > 0) {
    const src = sourceAddr.toLowerCase();
    const minSpacingSec = Number(await readOr<bigint>(client, address, INDEX_BASE_RATE_ABI, "minSpacingSec", [], 0n));
    const head = Number(await readOr<number | bigint>(client, address, INDEX_BASE_RATE_ABI, "head", [], 0));
    const count = Number(await readOr<number | bigint>(client, address, INDEX_BASE_RATE_ABI, "count", [], 0));
    const N = Number(await readOr<number | bigint>(client, address, INDEX_BASE_RATE_ABI, "N", [], 8)) || 8;
    const minimumAddr = await readOr<string>(client, address, INDEX_BASE_RATE_ABI, "minimum", [], ZERO);
    const observations: { ts: number; rayIndex: bigint }[] = [];
    for (let i = 0; i < N; i++) {
      const obs = await readOr<readonly [bigint, bigint] | null>(
        client,
        address,
        INDEX_BASE_RATE_ABI,
        "observations",
        [BigInt(i)],
        null,
      );
      observations.push(obs ? { ts: Number(obs[0]), rayIndex: obs[1] } : { ts: 0, rayIndex: 0n });
    }
    const tenorArgs = PROBE_TENORS.map(t => BigInt(t.seconds));
    const ratesRes = await readOr<readonly [readonly bigint[], boolean] | null>(
      client,
      address,
      TENOR_ABI,
      "getRates",
      [tenorArgs],
      null,
    );
    const srcIdx = await readOr<readonly [bigint, boolean] | null>(
      client,
      src,
      CUMULATIVE_ABI,
      "getCumulativeIndex",
      [],
      null,
    );
    const leftAnchor = await readOr<readonly [number, boolean] | null>(
      client,
      address,
      INDEX_BASE_RATE_ABI,
      "findLeftAnchorIndex",
      [BigInt(Math.max(0, chainNow - twarWindowSec))],
      null,
    );
    let minWad: bigint | null = null;
    let minOk: boolean | null = null;
    let minimumAsset: string | undefined;
    let minimumDataProvider: string | undefined;
    if (isNonZeroAddr(minimumAddr)) {
      const mr = await readOr<readonly [bigint, boolean] | null>(
        client,
        minimumAddr,
        MINIMUM_ABI,
        "getMinimumWad",
        [],
        null,
      );
      if (mr) {
        minWad = mr[0];
        minOk = mr[1];
      } else {
        minOk = false;
      }
      const assetRaw = await readOr<string>(client, minimumAddr, MINIMUM_ABI, "asset", [], ZERO);
      const dpRaw = await readOr<string>(client, minimumAddr, MINIMUM_ABI, "dataProvider", [], ZERO);
      minimumAsset = isNonZeroAddr(assetRaw) ? assetRaw.toLowerCase() : undefined;
      minimumDataProvider = isNonZeroAddr(dpRaw) ? dpRaw.toLowerCase() : undefined;
    }
    const twar = computeTwar(
      observations,
      head,
      count,
      srcIdx ? srcIdx[0] : undefined,
      srcIdx ? srcIdx[1] : false,
      twarWindowSec,
      chainNow,
    );
    return {
      type: "node",
      node: {
        address,
        kind: "indexBaseRate",
        description,
        decimals,
        sources: origins,
        twarWindowSec,
        minSpacingSec,
        head,
        count,
        N,
        observations,
        rates: ratesRes ? [...ratesRes[0]] : undefined,
        ratesValid: ratesRes ? ratesRes[1] : false,
        sourceAddr: src,
        minimumAddr: isNonZeroAddr(minimumAddr) ? minimumAddr.toLowerCase() : undefined,
        minWad,
        minOk,
        minimumAsset,
        minimumDataProvider,
        leftAnchorSlot: leftAnchor && leftAnchor[1] ? Number(leftAnchor[0]) : undefined,
        twar,
        index: srcIdx ? srcIdx[0] : undefined,
        indexValid: srcIdx ? srcIdx[1] : undefined,
      },
      childAddresses: [src],
    };
  }

  // ── Off-stack: not a recognized wrapper / cumulative adapter / IndexBaseRateV1.
  const gr = await readOr<readonly [bigint, boolean] | null>(client, address, RATE_ABI, "getRate", [], null);
  return {
    type: "unexpected",
    entry: {
      address,
      sources: origins,
      description: description || undefined,
      decimals: Number.isFinite(decimals) ? decimals : undefined,
      getRate: gr ? { value: gr[0], valid: gr[1] } : null,
    },
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Health
// ────────────────────────────────────────────────────────────────────────────

function nodeHealth(n: OracleNode, nowSec: number): { health: Health; reasons: string[] } {
  const reasons: string[] = [];
  let health: Health = "ok";
  const bumpDegraded = (r: string) => {
    reasons.push(r);
    if (health === "ok") health = "degraded";
  };
  const bumpInvalid = (r: string) => {
    reasons.push(r);
    health = "invalid";
  };

  // Wrapper checks: only IndexBaseRateV1 is expected to be wrapped (markets
  // reference the wrapper as `baseSwapRateOracle`). Cumulative-index adapters
  // are intentionally direct — markets reference them as `referenceRateOracle`
  // with no upgradability layer — so a missing wrapper there is not a problem.
  if (n.wrapper) {
    if (n.wrapper.emergencyCutoff) bumpInvalid("wrapper emergency cutoff engaged — gated reads return isValid = false");
    if (n.wrapper.gatedValid === false) bumpInvalid("wrapper gated read returned isValid = false");
    if (n.wrapper.pendingDownstreamActivation) bumpDegraded("wrapper has a downstream replacement queued");
    if (n.wrapper.pendingRenouncementActivation) bumpDegraded("wrapper upgradability renouncement is queued");
  } else if (n.kind === "indexBaseRate") {
    bumpDegraded("no UpgradableTenorRateOracle fronts this oracle — markets reference it directly");
  }

  if (n.kind === "cumulativeIndex") {
    if (n.indexValid === false) bumpInvalid("getCumulativeIndex() returned isValid = false");
    if (n.protocol === "Unknown") bumpDegraded("could not resolve the underlying lending protocol");
  } else {
    if (n.ratesValid === false) bumpInvalid("getRates() returned isValid = false");
    if (n.twar && !n.twar.ok) bumpInvalid(`TWAR not computable: ${n.twar.reason}`);
    if (n.minimumAddr && n.minOk === false) bumpInvalid("minimum-rate adapter read failed (isValid = false)");
    if (n.count !== undefined && n.N !== undefined && n.count < n.N)
      bumpDegraded(`ring buffer not full (${n.count}/${n.N})`);
    if (n.observations && n.head !== undefined && n.twarWindowSec) {
      const lastPoke = n.observations[n.head]?.ts ?? 0;
      if (lastPoke > 0 && nowSec - lastPoke > n.twarWindowSec)
        bumpDegraded(
          `last poke ${fmtRelTime(lastPoke, nowSec)} — older than the TWAR window, interpolation chord is widening`,
        );
    }
    if (n.twar && n.twar.ok && n.minWad != null && n.twar.rWad != null && n.twar.rWad < n.minWad)
      bumpDegraded("realized TWAR is below the minimum floor — output is clamped up to the floor");
  }
  return { health, reasons };
}

// ────────────────────────────────────────────────────────────────────────────
// Small UI atoms
// ────────────────────────────────────────────────────────────────────────────

const KIND_LABEL: Record<OracleKind, string> = {
  cumulativeIndex: "Reference · Cumulative Index",
  indexBaseRate: "Base Rate · Average Index",
};

const KIND_BADGE: Record<OracleKind, string> = {
  cumulativeIndex: "badge-info",
  indexBaseRate: "badge-primary",
};

function AddrTag({ address, explorer }: { address?: string; explorer?: string }) {
  if (!address || address === ZERO) return <span className="font-mono text-xs text-base-content/40">—</span>;
  const checksummed = isAddress(address) ? getAddress(address) : address;
  const inner = <span className="font-mono text-xs break-all">{checksummed}</span>;
  return (
    <span className="inline-flex items-center gap-1">
      {explorer ? (
        <a
          href={`${explorer}/address/${checksummed}`}
          target="_blank"
          rel="noreferrer"
          className="link link-hover text-primary"
        >
          {inner}
        </a>
      ) : (
        inner
      )}
      <button
        className="btn btn-ghost btn-xs px-1"
        title="Copy address"
        onClick={() => void navigator.clipboard?.writeText(checksummed)}
      >
        ⧉
      </button>
    </span>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <div className="text-xs uppercase tracking-wide text-base-content/50 mb-0.5">{label}</div>
      <div className="text-sm">{children}</div>
    </div>
  );
}

function HealthBadge({ health }: { health: Health }) {
  if (health === "invalid") return <span className="badge badge-error">INVALID</span>;
  if (health === "degraded") return <span className="badge badge-warning">DEGRADED</span>;
  return <span className="badge badge-success">HEALTHY</span>;
}

// ────────────────────────────────────────────────────────────────────────────
// Wrapper strip (folded into every oracle card)
// ────────────────────────────────────────────────────────────────────────────

function WrapperStrip({
  wrapper,
  kind,
  explorer,
  now,
}: {
  wrapper?: WrapperInfo;
  kind: OracleKind;
  explorer?: string;
  now: number;
}) {
  if (!wrapper) {
    // Cumulative-index adapters are intentionally direct in the current
    // architecture — markets reference them as `referenceRateOracle` with no
    // upgradability layer. Only IndexBaseRateV1 warrants a missing-wrapper
    // warning, since markets are expected to read it via the wrapper as
    // `baseSwapRateOracle`.
    if (kind === "cumulativeIndex") {
      return (
        <div className="bg-base-200 px-3 py-2 text-xs text-base-content/70">
          <span className="badge badge-ghost badge-sm mr-2">REFERENCE RATE</span>
          Markets read this adapter directly as <code>referenceRateOracle</code> — no wrapper layer by design.
        </div>
      );
    }
    return (
      <div className="bg-warning/10 border border-warning/40 px-3 py-2 text-xs">
        <span className="badge badge-warning badge-sm mr-2">NO WRAPPER</span>
        This oracle is referenced directly — it is expected to be fronted by an UpgradableTenorRateOracle wrapper.
      </div>
    );
  }
  return (
    <div className="bg-base-200 px-3 py-2 text-xs">
      <div className="flex items-center gap-2 flex-wrap mb-1">
        <span className="badge badge-secondary badge-sm">
          Upgradable wrapper · {wrapper.kind === "cumulative" ? "Cumulative" : "Tenor"}
        </span>
        {wrapper.emergencyCutoff && (
          <span className="badge badge-error badge-sm">CUTOFF{wrapper.cutoffPermanent ? " (perm.)" : ""}</span>
        )}
        {!wrapper.emergencyCutoff && wrapper.cutoffPermanent && (
          <span className="badge badge-ghost badge-sm">cutoff disabled permanently</span>
        )}
        {wrapper.upgradabilityRenounced && <span className="badge badge-ghost badge-sm">upgradability renounced</span>}
        {wrapper.gatedValid === false && <span className="badge badge-error badge-sm">gated read invalid</span>}
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-base-content/50">wrapper (referenced by markets):</span>
        <AddrTag address={wrapper.address} explorer={explorer} />
      </div>
      <div className="mt-1 grid grid-cols-1 md:grid-cols-2 gap-1">
        <div>
          <span className="text-base-content/50">
            {wrapper.kind === "cumulative" ? "gated index: " : "gated rate @ default tenor: "}
          </span>
          {wrapper.gatedValue === undefined || wrapper.gatedValue === null ? (
            "—"
          ) : wrapper.kind === "cumulative" ? (
            <span className="font-mono break-all">{wrapper.gatedValue.toString()}</span>
          ) : (
            fmtWadPct(wrapper.gatedValue)
          )}
        </div>
        {wrapper.kind === "tenor" && (
          <div>
            <span className="text-base-content/50">default tenor: </span>
            {fmtDuration(wrapper.defaultTenorSeconds)}
          </div>
        )}
        <div>
          <span className="text-base-content/50">pending downstream: </span>
          {wrapper.pendingDownstreamActivation ? (
            <span className="text-warning">
              → {shortAddr(wrapper.pendingDownstream)} · activatable{" "}
              {fmtRelTime(wrapper.pendingDownstreamActivation, now)}
            </span>
          ) : (
            <span className="text-base-content/40">none</span>
          )}
        </div>
        <div>
          <span className="text-base-content/50">upgradability: </span>
          {wrapper.upgradabilityRenounced ? (
            "renounced (frozen)"
          ) : wrapper.pendingRenouncementActivation ? (
            <span className="text-warning">
              renouncement activatable {fmtRelTime(wrapper.pendingRenouncementActivation, now)}
            </span>
          ) : (
            <span className="text-success">active</span>
          )}
        </div>
        <div>
          <span className="text-base-content/50">owner: </span>
          {wrapper.owner ? (
            <AddrTag address={wrapper.owner} explorer={explorer} />
          ) : (
            <span className="text-base-content/40">—</span>
          )}
        </div>
        <div>
          <span className="text-base-content/50">pending owner: </span>
          {wrapper.pendingOwner ? (
            <span className="text-warning inline-flex items-center gap-1">
              <AddrTag address={wrapper.pendingOwner} explorer={explorer} /> (2-step transfer in progress)
            </span>
          ) : (
            <span className="text-base-content/40">none</span>
          )}
        </div>
        {wrapper.sources.length > 0 && (
          <div className="text-base-content/40">wrapper discovered via: {wrapper.sources.join(", ")}</div>
        )}
      </div>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Used-by detail
// ────────────────────────────────────────────────────────────────────────────

function UsedByDetail({ usedBy }: { usedBy?: UsedBy }) {
  const total =
    (usedBy?.asReference.length ?? 0) + (usedBy?.asBaseRate.length ?? 0) + (usedBy?.asRiskPremium.length ?? 0);
  if (!usedBy || total === 0) {
    return <div className="text-xs text-base-content/40">No indexed markets reference this oracle.</div>;
  }
  const renderGroup = (title: string, rows: UsedByRow[]) =>
    rows.length === 0 ? null : (
      <div className="mt-2">
        <div className="text-xs font-semibold text-base-content/70 mb-1">
          {title} ({rows.length})
        </div>
        <div className="overflow-x-auto">
          <table className="table table-xs">
            <thead>
              <tr>
                <th>Market ID</th>
                <th>Via wrapper</th>
                <th>Token</th>
                <th>Term</th>
                <th>Leverage</th>
                <th>Convention</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(m => (
                <tr key={m.marketId}>
                  <td className="font-mono">{shortHex(m.marketId)}</td>
                  <td>
                    {m.viaWrapper ? (
                      <a href={`#${m.viaWrapper}`} className="link link-hover text-primary font-mono">
                        {shortAddr(m.viaWrapper)}
                      </a>
                    ) : (
                      <span className="text-base-content/30">direct</span>
                    )}
                  </td>
                  <td className="font-mono">{m.swapTokenSymbol ? m.swapTokenSymbol : shortAddr(m.swapToken)}</td>
                  <td>{fmtDuration(m.swapTerm)}</td>
                  <td>{m.leverageMultiplier}x</td>
                  <td>{RATE_CONVENTION_NAMES[m.rateType] ?? m.rateType}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  return (
    <div>
      {renderGroup("As reference rate oracle", usedBy.asReference)}
      {renderGroup("As base swap rate oracle", usedBy.asBaseRate)}
      {renderGroup("As risk premium oracle", usedBy.asRiskPremium)}
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Cards
// ────────────────────────────────────────────────────────────────────────────

function cardClasses(health: Health) {
  if (health === "invalid") return "card bg-base-100 shadow-xl border border-error";
  if (health === "degraded") return "card bg-base-100 shadow-xl border border-warning";
  return "card bg-base-100 shadow-xl border border-base-300";
}
function cardAccent(health: Health) {
  if (health === "invalid") return "border-l-4 border-l-error";
  if (health === "degraded") return "border-l-4 border-l-warning";
  return "border-l-4 border-l-base-300";
}

function CardHeader({
  node,
  health,
  marketCount,
  explorer,
}: {
  node: OracleNode;
  health: Health;
  marketCount: number;
  explorer?: string;
}) {
  return (
    <div className="flex items-start justify-between gap-3 flex-wrap">
      <div className="min-w-0">
        <div className="flex items-center gap-2 flex-wrap mb-1">
          <span className={`badge ${KIND_BADGE[node.kind]}`}>{KIND_LABEL[node.kind]}</span>
          {node.protocol && node.protocol !== "Unknown" && <span className="badge badge-outline">{node.protocol}</span>}
          {node.kind === "indexBaseRate" && node.twarWindowSec ? (
            <span className="badge badge-outline">TWAR {fmtDuration(node.twarWindowSec)}</span>
          ) : null}
          {node.wrapper?.emergencyCutoff && <span className="badge badge-error">CUTOFF</span>}
          {/* Cumulative-index adapters are intentionally direct — markets reference them
              as referenceRateOracle without any upgradability layer. Only flag missing
              wrappers on IndexBaseRateV1, which is expected to be wrapped. */}
          {!node.wrapper && node.kind === "indexBaseRate" && <span className="badge badge-warning">NO WRAPPER</span>}
          <HealthBadge health={health} />
          <span className="badge badge-ghost">{marketCount} markets</span>
        </div>
        <h3 className="card-title text-base break-words">{node.description || "(no description)"}</h3>
        <div className="mt-0.5">
          <span className="text-[10px] text-base-content/40 mr-1">
            {node.wrapper ? "wrapper (referenced by markets):" : "oracle:"}
          </span>
          <AddrTag address={node.wrapper?.address ?? node.address} explorer={explorer} />
        </div>
        {node.wrapper && (
          <div className="mt-0.5">
            <span className="text-[10px] text-base-content/40 mr-1">downstream oracle:</span>
            <AddrTag address={node.address} explorer={explorer} />
          </div>
        )}
        {node.sources.length > 0 && (
          <div className="text-[10px] text-base-content/40 mt-0.5">
            oracle discovered via: {node.sources.join(", ")}
          </div>
        )}
      </div>
    </div>
  );
}

function ReasonList({ health, reasons }: { health: Health; reasons: string[] }) {
  if (reasons.length === 0) return null;
  return (
    <div className={`text-xs ${health === "invalid" ? "text-error" : "text-warning"}`}>
      {reasons.map((r, i) => (
        <div key={i}>• {r}</div>
      ))}
    </div>
  );
}

function CumulativeIndexCard({
  node,
  health,
  reasons,
  consumers,
  explorer,
  now,
}: {
  node: OracleNode;
  health: Health;
  reasons: string[];
  consumers: OracleNode[];
  explorer?: string;
  now: number;
}) {
  const marketCount = node.usedBy?.asReference.length ?? 0;
  return (
    <div className={`${cardClasses(health)} ${cardAccent(health)}`}>
      <div className="card-body gap-3">
        <CardHeader node={node} health={health} marketCount={marketCount} explorer={explorer} />
        <ReasonList health={health} reasons={reasons} />
        <WrapperStrip wrapper={node.wrapper} kind={node.kind} explorer={explorer} now={now} />
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <Field label="Validity">
            {node.indexValid ? (
              <span className="text-success font-semibold">valid</span>
            ) : (
              <span className="text-error font-semibold">invalid</span>
            )}
          </Field>
          <Field label="Decimals">
            {node.decimals}
            {node.decimals === 27 ? " (RAY)" : ""}
          </Field>
          <Field label="Cumulative index (raw)">
            <span className="font-mono break-all">{node.index !== undefined ? node.index.toString() : "—"}</span>
          </Field>
          <Field label="Index ÷ 1e27">{fmtRayMultiplier(node.index)}</Field>
          <Field label="Observed APR (in-browser)">
            {node.observedRate
              ? `${fmtFloatPct(node.observedRate.rate, 4)} (over ${fmtDuration(node.observedRate.dtSec)})`
              : "sampling — refresh again in a minute"}
          </Field>
          <Field label="Trailing TWAR (via Average Index)">
            {consumers.length === 0
              ? "no Average Index oracle on this page uses this source"
              : consumers.map(c => (
                  <div key={c.address}>
                    {c.rates && c.rates.length > 0 ? fmtWadPct(c.rates[0]) : "—"}{" "}
                    <span className="text-base-content/40">·</span> {fmtDuration(c.twarWindowSec)} window ·{" "}
                    <a href={`#${c.address}`} className="link link-hover text-primary font-mono">
                      {shortAddr(c.address)}
                    </a>
                  </div>
                ))}
          </Field>
        </div>
        <details>
          <summary className="cursor-pointer text-sm text-base-content/70">Underlying protocol</summary>
          <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-2 text-xs">
            <Field label="Protocol">{node.protocol}</Field>
            {node.underlying?.aavePool && (
              <Field label="Aave pool">
                <AddrTag address={node.underlying.aavePool} explorer={explorer} />
              </Field>
            )}
            {node.underlying?.comet && (
              <Field label="Compound Comet">
                <AddrTag address={node.underlying.comet} explorer={explorer} />
              </Field>
            )}
            {node.underlying?.morpho && (
              <Field label="Morpho Blue">
                <AddrTag address={node.underlying.morpho} explorer={explorer} />
              </Field>
            )}
            {node.underlying?.asset && (
              <Field label="Asset">
                <AddrTag address={node.underlying.asset} explorer={explorer} />
              </Field>
            )}
            {node.underlying?.marketParamsId && (
              <Field label="Morpho market id">
                <span className="font-mono break-all">{node.underlying.marketParamsId}</span>
              </Field>
            )}
          </div>
        </details>
        <details>
          <summary className="cursor-pointer text-sm text-base-content/70">
            Used by {marketCount} market{marketCount === 1 ? "" : "s"}
          </summary>
          <div className="mt-2">
            <UsedByDetail usedBy={node.usedBy} />
          </div>
        </details>
        <div className="text-[10px] text-base-content/40">as of {fmtAbsTime(now)} (your clock)</div>
      </div>
    </div>
  );
}

function IndexBaseRateCard({
  node,
  health,
  reasons,
  sourceNode,
  explorer,
  now,
}: {
  node: OracleNode;
  health: Health;
  reasons: string[];
  sourceNode?: OracleNode;
  explorer?: string;
  now: number;
}) {
  const marketCount = node.usedBy?.asBaseRate.length ?? 0;
  const lastPoke = node.observations && node.head !== undefined ? (node.observations[node.head]?.ts ?? 0) : 0;
  const nextSlotAdvance = lastPoke && node.minSpacingSec ? lastPoke + node.minSpacingSec : 0;
  const twar = node.twar;
  const floorActive = twar?.ok && node.minWad != null && twar.rWad != null && twar.rWad < node.minWad;
  return (
    <div className={`${cardClasses(health)} ${cardAccent(health)}`}>
      <div className="card-body gap-3">
        <CardHeader node={node} health={health} marketCount={marketCount} explorer={explorer} />
        <ReasonList health={health} reasons={reasons} />
        <WrapperStrip wrapper={node.wrapper} kind={node.kind} explorer={explorer} now={now} />

        <div>
          <div className="text-xs uppercase tracking-wide text-base-content/50 mb-1">Index → rate, by tenor</div>
          <div className="grid grid-cols-3 md:grid-cols-6 gap-2">
            {PROBE_TENORS.map((t, i) => (
              <div key={t.label} className="bg-base-200 px-2 py-1.5">
                <div className="text-[10px] text-base-content/50">{t.label}</div>
                <div className="font-bold text-sm">
                  {node.ratesValid && node.rates && node.rates[i] !== undefined ? (
                    fmtWadPct(node.rates[i], 3)
                  ) : (
                    <span className="text-error">—</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <Field label="Realized TWAR (r, cont. comp.)">
            {twar?.ok ? (
              <>
                {fmtWadPct(twar.rWad)}
                {floorActive && <span className="badge badge-warning badge-sm ml-2">FLOOR ACTIVE</span>}
              </>
            ) : (
              <span className="text-error">{twar?.reason ?? "—"}</span>
            )}
          </Field>
          <Field label="TWAR window">{fmtDuration(node.twarWindowSec)}</Field>
          <Field label="Min slot spacing">{fmtDuration(node.minSpacingSec)}</Field>
          <Field label="Ring buffer">
            {node.count ?? "—"} / {node.N ?? "—"} slots · head #{node.head ?? "—"}
          </Field>
          <Field label="Last poke (head)">
            {lastPoke ? (
              <>
                {fmtRelTime(lastPoke, now)}{" "}
                <span className="text-base-content/40 text-xs">({fmtAbsTime(lastPoke)})</span>
              </>
            ) : (
              "never"
            )}
          </Field>
          <Field label="Next slot advance">
            {nextSlotAdvance ? (
              now >= nextSlotAdvance ? (
                <span className="text-success">now</span>
              ) : (
                fmtRelTime(nextSlotAdvance, now)
              )
            ) : (
              "—"
            )}
          </Field>
          <Field label="Source (cumulative index)">
            <a href={`#${node.sourceAddr ?? ""}`} className="link link-hover text-primary font-mono text-xs">
              {shortAddr(node.sourceAddr)}
            </a>
            {sourceNode && (
              <span className="text-xs text-base-content/50 ml-1">
                · {sourceNode.description || sourceNode.protocol}
              </span>
            )}
            <div className="mt-0.5 text-xs">
              <AddrTag address={node.sourceAddr} explorer={explorer} />
            </div>
          </Field>
          <Field label="Live source index">
            <span className="font-mono break-all text-xs">
              {node.index !== undefined ? node.index.toString() : "—"}
            </span>
            <div className="text-xs text-base-content/50">÷1e27 = {fmtRayMultiplier(node.index)}</div>
          </Field>
          <Field label="Minimum-rate floor">
            {node.minimumAddr ? (
              <>
                {node.minOk === false ? (
                  <span className="text-error">read failed</span>
                ) : (
                  <>{fmtWadPct(node.minWad)} </>
                )}
                <div className="mt-0.5 text-xs">
                  <AddrTag address={node.minimumAddr} explorer={explorer} />
                </div>
                {(node.minimumAsset || node.minimumDataProvider) && (
                  <div className="mt-1 grid grid-cols-1 gap-0.5 text-[11px] text-base-content/60">
                    {node.minimumAsset && (
                      <div>
                        <span className="text-base-content/50">asset: </span>
                        <AddrTag address={node.minimumAsset} explorer={explorer} />
                      </div>
                    )}
                    {node.minimumDataProvider && (
                      <div>
                        <span className="text-base-content/50">data provider: </span>
                        <AddrTag address={node.minimumDataProvider} explorer={explorer} />
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <span className="text-base-content/40">none (no clamp)</span>
            )}
          </Field>
        </div>

        <details>
          <summary className="cursor-pointer text-sm text-base-content/70">TWAR computation (the math)</summary>
          <div className="mt-2 text-xs space-y-1 font-mono bg-base-200 p-3 overflow-x-auto">
            {twar?.ok ? (
              <>
                <div>
                  chainNow − twarWindowSec = target = {twar.targetTime} ({fmtAbsTime(twar.targetTime)})
                </div>
                <div>
                  left anchor: slot #{twar.leftSlot} @ ts {twar.leftTs} ({fmtAbsTime(twar.leftTs)}), rayIndex{" "}
                  {twar.leftIdx?.toString()}
                </div>
                <div>
                  span = now − leftTs = {twar.span}s · offset = target − leftTs = {twar.offset}s
                </div>
                <div>historicalIdx = leftIdx + (liveIdx − leftIdx)·offset/span = {twar.historicalIdx?.toString()}</div>
                <div>liveIdx = {twar.liveIdx?.toString()}</div>
                <div>
                  ratio = liveIdx / historicalIdx = {twar.ratio?.toFixed(12)} · ln(ratio) = {twar.lnRatio?.toFixed(12)}
                </div>
                <div>
                  r = ln(ratio) · YEAR / twarWindowSec = {fmtWadPct(twar.rWad, 6)} ({twar.rWad?.toString()} wad)
                </div>
                {floorActive && (
                  <div className="text-warning">
                    r &lt; minimum ({fmtWadPct(node.minWad)}) → output clamped up to the floor
                  </div>
                )}
                <div className="text-base-content/50">
                  per-tenor: baseRate(T) = (exp(r·T/YEAR) − 1)·YEAR/T — see the tenor grid above
                </div>
              </>
            ) : (
              <div className="text-error">Not computable: {twar?.reason}</div>
            )}
          </div>
        </details>

        <details>
          <summary className="cursor-pointer text-sm text-base-content/70">Ring buffer ({node.N ?? 0} slots)</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="table table-xs">
              <thead>
                <tr>
                  <th>Slot</th>
                  <th>Timestamp</th>
                  <th>Age</th>
                  <th>rayIndex</th>
                  <th>Role</th>
                </tr>
              </thead>
              <tbody>
                {(node.observations ?? []).map((o, i) => {
                  const roles: string[] = [];
                  if (i === node.head) roles.push("HEAD");
                  if (i === node.leftAnchorSlot) roles.push("LEFT ANCHOR");
                  return (
                    <tr key={i} className={roles.length ? "font-semibold" : ""}>
                      <td>#{i}</td>
                      <td>{o.ts ? fmtAbsTime(o.ts) : <span className="text-base-content/30">unused</span>}</td>
                      <td>{o.ts ? fmtRelTime(o.ts, now) : "—"}</td>
                      <td className="font-mono">{o.rayIndex ? o.rayIndex.toString() : "—"}</td>
                      <td>{roles.join(" · ")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="text-[10px] text-base-content/40 mt-1">
              Validity does <b>not</b> depend on poke recency: reads anchor on the youngest observation with{" "}
              <span className="font-mono">ts ≤ now − twarWindowSec</span>. Missed pokes widen the interpolation chord
              (accuracy degrades) but only break the oracle once every old-enough slot has been overwritten.
            </div>
          </div>
        </details>

        <details>
          <summary className="cursor-pointer text-sm text-base-content/70">
            Used by {marketCount} market{marketCount === 1 ? "" : "s"}
          </summary>
          <div className="mt-2">
            <UsedByDetail usedBy={node.usedBy} />
          </div>
        </details>
        <div className="text-[10px] text-base-content/40">as of {fmtAbsTime(now)} (your clock)</div>
      </div>
    </div>
  );
}

// ────────────────────────────────────────────────────────────────────────────
// Page
// ────────────────────────────────────────────────────────────────────────────

const OraclesV2Page: NextPage = () => {
  const { targetNetwork } = useTargetNetwork();
  const [chainId, setChainId] = useState<number>(() =>
    SUPPORTED_CHAINS.some(c => c.id === targetNetwork.id) ? targetNetwork.id : chains.base.id,
  );
  const publicClient = usePublicClient({ chainId });
  const selectedChain = SUPPORTED_CHAINS.find(c => c.id === chainId);
  const explorer = selectedChain?.blockExplorers?.default?.url;
  const chainName = CHAIN_NAMES[chainId];

  const [nodes, setNodes] = useState<OracleNode[]>([]);
  const [unexpected, setUnexpected] = useState<UnexpectedEntry[]>([]);
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [indexerError, setIndexerError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  // Manual address box
  const manualKey = `oracles-v2:manual:${chainId}`;
  const [manualText, setManualText] = useState("");
  const [manualAddrs, setManualAddrs] = useState<string[]>([]);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(manualKey);
      const arr = raw ? (JSON.parse(raw) as string[]) : [];
      setManualAddrs(Array.isArray(arr) ? arr : []);
      setManualText((Array.isArray(arr) ? arr : []).join("\n"));
    } catch {
      setManualAddrs([]);
      setManualText("");
    }
  }, [manualKey]);
  const saveManual = useCallback(() => {
    const parsed = Array.from(
      new Set(
        manualText
          .split(/[\s,]+/)
          .map(s => s.trim().toLowerCase())
          .filter(s => isAddress(s)),
      ),
    );
    setManualAddrs(parsed);
    try {
      localStorage.setItem(manualKey, JSON.stringify(parsed));
    } catch {
      /* ignore */
    }
  }, [manualText, manualKey]);

  // Filters
  const [search, setSearch] = useState("");
  const [kindFilter, setKindFilter] = useState<Record<OracleKind, boolean>>({
    cumulativeIndex: true,
    indexBaseRate: true,
  });
  const [marketFilter, setMarketFilter] = useState<string>("__all__");
  const [unhealthyOnly, setUnhealthyOnly] = useState(false);

  // Tick clock for countdowns
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  // ── Refresh ───────────────────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    if (!publicClient) return;
    setLoading(true);
    setError(null);
    setIndexerError(null);
    try {
      // 1. Markets from indexer (best-effort)
      let marketRows: MarketRow[] = [];
      if (chainName) {
        const { markets: m, error: e } = await fetchMarkets(chainName);
        marketRows = m;
        if (e) setIndexerError(e);
      } else {
        setIndexerError(`Indexer does not recognize chain id ${chainId}.`);
      }

      // 2. Seed address set with origins
      const origins = new Map<string, Set<string>>();
      const addOrigin = (addr: string | undefined, origin: string) => {
        if (!addr) return;
        const a = addr.toLowerCase();
        if (!isAddress(a) || a === ZERO) return;
        if (!origins.has(a)) origins.set(a, new Set());
        origins.get(a)!.add(origin);
      };
      for (const m of marketRows) {
        addOrigin(m.referenceRateOracle, "indexer");
        addOrigin(m.baseSwapRateOracle, "indexer");
        addOrigin(m.riskPremiumOracle, "indexer");
      }
      const chainContracts = (deployedContracts as Record<string, Record<string, { address: string }>>)[
        String(chainId)
      ];
      if (chainContracts) {
        const NAME_RE = /cumulativeindex|indexbaserate|upgradable(cumulativerate|tenorrate|rate)oracle|averageindex/i;
        for (const [name, c] of Object.entries(chainContracts)) {
          if (NAME_RE.test(name) && c?.address) addOrigin(c.address, `deployed:${name}`);
        }
      }
      for (const a of manualAddrs) addOrigin(a, "manual");

      // 3. Resolve a chain-relative "now" for TWAR math.
      let chainNow = Math.floor(Date.now() / 1000);
      try {
        const block = await publicClient.getBlock();
        chainNow = Number(block.timestamp);
      } catch {
        /* fall back to wall clock */
      }

      // 4. BFS probe — wrappers fold into their downstream oracle.
      const probed = new Map<string, OracleNode>();
      const wrapperToDownstream = new Map<string, string>();
      const wrapperByDownstream = new Map<string, WrapperInfo>();
      const unexpectedMap = new Map<string, UnexpectedEntry>();
      let frontier = Array.from(origins.keys());
      const seen = new Set<string>();
      let depth = 0;
      while (frontier.length > 0 && depth < 5) {
        const batch = frontier.filter(a => !seen.has(a));
        batch.forEach(a => seen.add(a));
        const results = await Promise.all(
          batch.map(a =>
            probeOracle(publicClient, chainId, a, chainNow, Array.from(origins.get(a) ?? new Set(["downstream"]))),
          ),
        );
        const next: string[] = [];
        for (const r of results) {
          if (r.type === "node") {
            probed.set(r.node.address, r.node);
            for (const child of r.childAddresses) {
              const c = child.toLowerCase();
              addOrigin(c, "downstream");
              if (!seen.has(c)) next.push(c);
            }
          } else if (r.type === "wrapper") {
            wrapperToDownstream.set(r.wrapper.address, r.downstream);
            wrapperByDownstream.set(r.downstream, r.wrapper);
            addOrigin(r.downstream, "downstream");
            if (!seen.has(r.downstream)) next.push(r.downstream);
          } else {
            unexpectedMap.set(r.entry.address, { ...r.entry, usedBy: emptyUsedBy() });
          }
        }
        frontier = next;
        depth++;
      }

      // 5. Resolve ERC20 symbols for tokens used by markets (best-effort)
      const tokenSet = Array.from(new Set(marketRows.map(m => m.swapToken).filter(t => isAddress(t) && t !== ZERO)));
      const symbolMap = new Map<string, string>();
      await Promise.all(
        tokenSet.map(async t => {
          const sym = await readOr<string>(publicClient, t, ERC20_ABI, "symbol", [], "");
          if (sym) symbolMap.set(t, sym);
        }),
      );
      marketRows = marketRows.map(m => ({ ...m, swapTokenSymbol: symbolMap.get(m.swapToken) }));

      // 6. Attach each oracle's wrapper.
      for (const n of probed.values()) n.wrapper = wrapperByDownstream.get(n.address);

      // 7. Build used-by maps. A market reaches its oracle through 0+ wrappers.
      const chainFor = (addr: string): string[] => {
        const out: string[] = [];
        let cur: string | undefined = addr.toLowerCase();
        const guard = new Set<string>();
        while (cur && !guard.has(cur)) {
          guard.add(cur);
          out.push(cur);
          cur = wrapperToDownstream.get(cur);
        }
        return out;
      };
      const usedByNode = new Map<string, UsedBy>();
      const ensure = (a: string) => {
        if (!usedByNode.has(a)) usedByNode.set(a, emptyUsedBy());
        return usedByNode.get(a)!;
      };
      const attribute = (slotAddr: string | undefined, role: keyof UsedBy, m: MarketRow) => {
        if (!isNonZeroAddr(slotAddr)) return;
        const chain = chainFor(slotAddr);
        if (chain.length === 0) return;
        const terminal = chain[chain.length - 1]!;
        const viaWrapper = chain.length > 1 ? chain[0] : undefined;
        const row: UsedByRow = { ...m, viaWrapper };
        if (probed.has(terminal)) ensure(terminal)[role].push(row);
        else if (unexpectedMap.has(terminal)) unexpectedMap.get(terminal)!.usedBy[role].push(row);
      };
      for (const m of marketRows) {
        attribute(m.referenceRateOracle, "asReference", m);
        attribute(m.baseSwapRateOracle, "asBaseRate", m);
        attribute(m.riskPremiumOracle, "asRiskPremium", m);
      }
      // 8. consumedByBaseRate: which IndexBaseRateV1 nodes use a cumulative adapter as source.
      // In all supported topologies `IndexBaseRateV1.source()` points at a raw cumulative
      // adapter — UpgradableCumulativeRateOracle is not deployed and its deploy tooling was
      // removed (audit finding: wrappers must not front index reference rates). Resolution
      // still routes through `chainFor` as defense-in-depth so any legacy/unexpected wrapper
      // resolves to its terminal cumulative-index node. Also normalize `sourceAddr` on the
      // node itself so the source-card lookup matches.
      const consumedBy = new Map<string, string[]>();
      const allNodes = Array.from(probed.values());
      for (const n of allNodes) {
        if (n.kind === "indexBaseRate" && n.sourceAddr) {
          const chain = chainFor(n.sourceAddr);
          const terminal = chain[chain.length - 1] ?? n.sourceAddr;
          n.sourceAddr = terminal;
          if (!consumedBy.has(terminal)) consumedBy.set(terminal, []);
          consumedBy.get(terminal)!.push(n.address);
        }
      }
      for (const n of allNodes) {
        n.usedBy = usedByNode.get(n.address) ?? emptyUsedBy();
        n.consumedByBaseRate = consumedBy.get(n.address) ?? [];
      }

      setMarkets(marketRows);
      setNodes(allNodes);
      setUnexpected(Array.from(unexpectedMap.values()));
      setLoading(false);
    } catch (e) {
      setError((e as Error).message);
      setLoading(false);
    }
  }, [publicClient, chainId, chainName, manualAddrs]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // ── Derived: filtered / grouped ───────────────────────────────────────────
  const nodeByAddr = useMemo(() => new Map(nodes.map(n => [n.address, n])), [nodes]);
  const healthByAddr = useMemo(() => {
    const m = new Map<string, { health: Health; reasons: string[] }>();
    for (const n of nodes) m.set(n.address, nodeHealth(n, now));
    return m;
  }, [nodes, now]);

  const marketOptions = useMemo(() => {
    const ids = new Set<string>();
    for (const m of markets) ids.add(m.marketId);
    return Array.from(ids);
  }, [markets]);

  const visibleNodes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return nodes.filter(n => {
      if (!kindFilter[n.kind]) return false;
      if (
        q &&
        !n.address.includes(q) &&
        !(n.wrapper?.address ?? "").includes(q) &&
        !(n.description ?? "").toLowerCase().includes(q)
      )
        return false;
      if (unhealthyOnly && healthByAddr.get(n.address)?.health === "ok") return false;
      if (marketFilter !== "__all__") {
        const ub = n.usedBy;
        const inMarket =
          !!ub && [...ub.asReference, ...ub.asBaseRate, ...ub.asRiskPremium].some(m => m.marketId === marketFilter);
        if (!inMarket) return false;
      }
      return true;
    });
  }, [nodes, kindFilter, search, unhealthyOnly, healthByAddr, marketFilter]);

  const groups: { key: OracleKind; title: string; nodes: OracleNode[] }[] = useMemo(() => {
    const order: { key: OracleKind; title: string }[] = [
      { key: "indexBaseRate", title: "Base rate oracles · Average Index (IndexBaseRateV1)" },
      { key: "cumulativeIndex", title: "Reference rate oracles · Cumulative Index" },
    ];
    return order
      .map(o => ({ ...o, nodes: visibleNodes.filter(n => n.kind === o.key) }))
      .filter(g => g.nodes.length > 0);
  }, [visibleNodes]);

  const counts = useMemo(() => {
    // `wrapped` is reported against `indexBaseRate` (the only kind that's expected
    // to be fronted by an Upgradable wrapper) — cumulative-index adapters are
    // referenced directly by design and would skew the ratio otherwise.
    const c = { total: nodes.length, cumulativeIndex: 0, indexBaseRate: 0, wrapped: 0, unhealthy: 0 };
    for (const n of nodes) {
      if (n.kind === "cumulativeIndex") c.cumulativeIndex++;
      else c.indexBaseRate++;
      if (n.wrapper && n.kind === "indexBaseRate") c.wrapped++;
      if (healthByAddr.get(n.address)?.health !== "ok") c.unhealthy++;
    }
    return c;
  }, [nodes, healthByAddr]);

  const renderCard = (n: OracleNode) => {
    const h = healthByAddr.get(n.address) ?? { health: "ok" as Health, reasons: [] };
    const card =
      n.kind === "cumulativeIndex" ? (
        <CumulativeIndexCard
          node={n}
          health={h.health}
          reasons={h.reasons}
          consumers={(n.consumedByBaseRate ?? []).map(a => nodeByAddr.get(a)).filter(Boolean) as OracleNode[]}
          explorer={explorer}
          now={now}
        />
      ) : (
        <IndexBaseRateCard
          node={n}
          health={h.health}
          reasons={h.reasons}
          sourceNode={n.sourceAddr ? nodeByAddr.get(n.sourceAddr) : undefined}
          explorer={explorer}
          now={now}
        />
      );
    return (
      <div key={n.address} id={n.address}>
        {n.wrapper && <span id={n.wrapper.address} aria-hidden />}
        {card}
      </div>
    );
  };

  return (
    <div className="container mx-auto px-4 py-8 max-w-7xl">
      <div className="mb-6 flex items-end justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-4xl font-bold mb-1">Oracle Debug v2</h1>
          <p className="text-base-content/60 max-w-3xl text-sm">
            Two oracle types — Average-Index base rates (<code>IndexBaseRateV1</code>) and cumulative-index reference
            rates — each fronted by an <code>Upgradable*</code> wrapper (folded into the card). Cards are highlighted{" "}
            <span className="text-warning font-semibold">yellow</span> when degraded and{" "}
            <span className="text-error font-semibold">red</span> when invalid. SwapCore reads come from the indexer;
            oracle reads are direct on-chain calls. The reference oracle returns a <i>raw RAY index</i>, not a rate —
            the trailing average is what <code>IndexBaseRateV1</code> computes from it.
          </p>
        </div>
        <button className="btn btn-sm btn-outline" onClick={refresh} disabled={loading}>
          {loading ? <span className="loading loading-spinner loading-xs" /> : "Refresh"}
        </button>
      </div>

      {/* Stats */}
      <div className="stats stats-vertical sm:stats-horizontal shadow bg-base-200 w-full mb-6">
        <div className="stat">
          <div className="stat-title">Oracles</div>
          <div className="stat-value text-2xl">{counts.total}</div>
        </div>
        <div className="stat">
          <div className="stat-title">Reference (cumulative)</div>
          <div className="stat-value text-2xl text-info">{counts.cumulativeIndex}</div>
        </div>
        <div className="stat">
          <div className="stat-title">Base rate (Average Index)</div>
          <div className="stat-value text-2xl text-primary">{counts.indexBaseRate}</div>
        </div>
        <div className="stat">
          <div className="stat-title">Base rate wrapped</div>
          <div
            className={`stat-value text-2xl ${counts.indexBaseRate && counts.wrapped < counts.indexBaseRate ? "text-warning" : ""}`}
          >
            {counts.wrapped}/{counts.indexBaseRate}
          </div>
        </div>
        <div className="stat">
          <div className="stat-title">Unhealthy</div>
          <div className={`stat-value text-2xl ${counts.unhealthy ? "text-warning" : "text-success"}`}>
            {counts.unhealthy}
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-base-200 p-4 mb-6 flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <div>
            <label className="text-xs uppercase tracking-wide text-base-content/50 mr-2">Network</label>
            <div className="join">
              {SUPPORTED_CHAINS.map(c => (
                <button
                  key={c.id}
                  className={`btn btn-sm join-item ${chainId === c.id ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => setChainId(c.id)}
                >
                  {c.name}
                </button>
              ))}
            </div>
          </div>
          <input
            className="input input-bordered input-sm w-64"
            placeholder="Search address or description…"
            value={search}
            onChange={e => setSearch(e.target.value)}
          />
          <select
            className="select select-bordered select-sm"
            value={marketFilter}
            onChange={e => setMarketFilter(e.target.value)}
          >
            <option value="__all__">All markets</option>
            {marketOptions.map(id => (
              <option key={id} value={id}>
                {shortHex(id)}
              </option>
            ))}
          </select>
          <label className="label cursor-pointer gap-2">
            <span className="label-text text-sm">Unhealthy only</span>
            <input
              type="checkbox"
              className="toggle toggle-sm toggle-warning"
              checked={unhealthyOnly}
              onChange={e => setUnhealthyOnly(e.target.checked)}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-xs uppercase tracking-wide text-base-content/50">Show kinds:</span>
          {(Object.keys(KIND_LABEL) as OracleKind[]).map(k => (
            <label key={k} className="label cursor-pointer gap-1.5">
              <input
                type="checkbox"
                className="checkbox checkbox-xs"
                checked={kindFilter[k]}
                onChange={e =>
                  setKindFilter(prev => ({ ...prev, [k]: e.target.checked }) as Record<OracleKind, boolean>)
                }
              />
              <span className="label-text text-xs">{KIND_LABEL[k]}</span>
            </label>
          ))}
        </div>
        <details className="text-sm">
          <summary className="cursor-pointer text-base-content/70">
            Add oracle addresses manually (saved in this browser)
          </summary>
          <div className="mt-2 flex flex-col gap-2">
            <textarea
              className="textarea textarea-bordered text-xs font-mono h-24"
              placeholder="0xabc... one per line or comma-separated"
              value={manualText}
              onChange={e => setManualText(e.target.value)}
            />
            <div className="flex gap-2">
              <button className="btn btn-sm btn-primary" onClick={saveManual}>
                Save &amp; reload
              </button>
              <button
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  setManualText("");
                  setManualAddrs([]);
                  try {
                    localStorage.removeItem(manualKey);
                  } catch {
                    /* ignore */
                  }
                }}
              >
                Clear
              </button>
              <span className="text-xs text-base-content/50 self-center">
                {manualAddrs.length} valid address{manualAddrs.length === 1 ? "" : "es"} loaded
              </span>
            </div>
          </div>
        </details>
      </div>

      {/* Notices */}
      {!chainName && (
        <div className="alert alert-warning mb-4">
          <span>
            Indexer doesn&apos;t recognize chain id {chainId} — market wiring won&apos;t be available, but
            deployedContracts and manual addresses still work.
          </span>
        </div>
      )}
      {indexerError && (
        <div className="alert alert-warning mb-4">
          <span>Indexer query failed: {indexerError}. Continuing without market wiring.</span>
        </div>
      )}
      {error && (
        <div className="alert alert-error mb-4">
          <span>Failed to load oracles: {error}</span>
        </div>
      )}

      {loading ? (
        <div className="text-center py-16 text-base-content/50">
          <span className="loading loading-spinner loading-lg mb-3" />
          <p>Probing oracles on {selectedChain?.name}…</p>
        </div>
      ) : nodes.length === 0 && unexpected.length === 0 ? (
        <div className="text-center py-16 text-base-content/50">
          <p className="mb-2">No oracles discovered on {selectedChain?.name}.</p>
          <p className="text-sm">
            None of the indexed markets, deployedContracts entries, or manual addresses point at a recognized v2 oracle
            on this chain. Add addresses above to inspect them anyway.
          </p>
        </div>
      ) : (
        <div className="space-y-8">
          {groups.length === 0 && nodes.length > 0 ? (
            <div className="text-center py-12 text-base-content/50">No oracles match the current filters.</div>
          ) : (
            groups.map(g => (
              <div key={g.key}>
                <h2 className="text-xl font-semibold mb-3">
                  {g.title} <span className="text-base-content/40 text-base">({g.nodes.length})</span>
                </h2>
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">{g.nodes.map(renderCard)}</div>
              </div>
            ))
          )}

          {unexpected.length > 0 && (
            <div>
              <h2 className="text-xl font-semibold mb-3">
                Unexpected oracle wiring <span className="text-base-content/40 text-base">({unexpected.length})</span>
              </h2>
              <div className="alert alert-warning mb-3">
                <span>
                  These addresses are not part of the v2 stack (not an <code>Upgradable*</code> wrapper,{" "}
                  <code>IndexBaseRateV1</code>, or <code>CumulativeIndex*</code> adapter). They may be legacy oracles
                  still wired to a market, or non-oracle contracts — investigate before deploying.
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="table table-xs">
                  <thead>
                    <tr>
                      <th>Address</th>
                      <th>Description</th>
                      <th>Decimals</th>
                      <th>getRate()</th>
                      <th>Referenced by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unexpected.map(u => {
                      const refMarkets = [
                        ...u.usedBy.asReference.map(m => `${shortHex(m.marketId)} (ref)`),
                        ...u.usedBy.asBaseRate.map(m => `${shortHex(m.marketId)} (base)`),
                        ...u.usedBy.asRiskPremium.map(m => `${shortHex(m.marketId)} (risk)`),
                      ];
                      return (
                        <tr key={u.address}>
                          <td>
                            <AddrTag address={u.address} explorer={explorer} />
                          </td>
                          <td>{u.description || <span className="text-base-content/30">—</span>}</td>
                          <td>{u.decimals ?? "—"}</td>
                          <td>
                            {u.getRate
                              ? `${fmtWadPct(u.getRate.value)} · ${u.getRate.valid ? "valid" : "invalid"}`
                              : "—"}
                          </td>
                          <td className="text-xs">
                            {refMarkets.length ? (
                              refMarkets.join(", ")
                            ) : (
                              <span className="text-base-content/30">no market</span>
                            )}{" "}
                            {u.sources.length ? (
                              <span className="text-base-content/30">[{u.sources.join(", ")}]</span>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default OraclesV2Page;
