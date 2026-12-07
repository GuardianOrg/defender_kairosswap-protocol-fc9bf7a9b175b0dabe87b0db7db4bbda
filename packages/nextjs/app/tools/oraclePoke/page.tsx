"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { NextPage } from "next";
import { useAccount, usePublicClient, useWaitForTransactionReceipt, useWriteContract } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { INDEXER_URL } from "~~/utils/apiBase";

// Chains the indexer recognizes
const CHAIN_NAMES: Record<number, string> = {
  31337: "hardhat",
  8453: "base",
  11155111: "sepolia",
};

// ABI snippets
const UOW_ABI = [
  { type: "function", name: "downstream", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const ORACLE_META_ABI = [
  { type: "function", name: "description", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  {
    type: "function",
    name: "getRates",
    stateMutability: "view",
    inputs: [{ type: "uint256[]" }],
    outputs: [{ type: "int256[]" }, { type: "bool" }],
  },
  { type: "function", name: "minPokeIntervalSec", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "twarWindowSec", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  // Discriminator: only AaveIndexBaseRateV1 has source(); AaveUtilBaseRateV1 doesn't.
  { type: "function", name: "source", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const INDEX_CURR_ABI = [
  {
    type: "function",
    name: "curr",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { type: "uint64", name: "timestamp" },
      { type: "uint192", name: "rayIndex" },
    ],
  },
] as const;

const UTIL_CURR_ABI = [
  {
    type: "function",
    name: "curr",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { type: "uint64", name: "timestamp" },
      { type: "uint64", name: "utilWad" },
      { type: "uint128", name: "cumUtilWadSec" },
    ],
  },
] as const;

const POKE_ABI = [{ type: "function", name: "poke", stateMutability: "nonpayable", inputs: [], outputs: [] }] as const;

type OracleKind = "index" | "util";

type OracleInfo = {
  address: `0x${string}`;
  kind: OracleKind;
  description: string;
  decimals: number;
  lastPokeTs: number; // unix seconds
  minPokeIntervalSec: number;
  twarWindowSec: number;
  ratesWad: bigint[]; // one per PROBE_TENORS entry
  isValid: boolean;
  marketsUsing: number; // how many markets (via UOWs) point at this downstream
};

const DAY = 24 * 60 * 60;
const PROBE_TENORS: { label: string; seconds: number }[] = [
  { label: "7d", seconds: 7 * DAY },
  { label: "30d", seconds: 30 * DAY },
  { label: "60d", seconds: 60 * DAY },
  { label: "90d", seconds: 90 * DAY },
];

function formatRateWad(r: bigint): string {
  // Display as percent. WAD = 1e18 → 100%. Show 4 decimals.
  const sign = r < 0n ? "-" : "";
  const abs = r < 0n ? -r : r;
  const whole = abs / 10n ** 14n; // basis points × 100, scaled to keep precision
  const pct = Number(whole) / 1e2;
  return `${sign}${pct.toFixed(4)}%`;
}

function formatRelTime(targetTs: number, nowTs: number): string {
  const dt = targetTs - nowTs;
  const abs = Math.abs(dt);
  const h = Math.floor(abs / 3600);
  const m = Math.floor((abs % 3600) / 60);
  const s = Math.floor(abs % 60);
  const parts: string[] = [];
  if (h) parts.push(`${h}h`);
  if (m || h) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return dt >= 0 ? `in ${parts.join(" ")}` : `${parts.join(" ")} ago`;
}

const OraclePokePage: NextPage = () => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const chainName = CHAIN_NAMES[targetNetwork.id];

  const [oracles, setOracles] = useState<OracleInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  // Tick the clock every second so "next poke in Xs" countdowns update.
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);

  // ── Discover oracles ────────────────────────────────────────────────────
  const refresh = useCallback(async () => {
    if (!publicClient || !chainName) return;
    setLoading(true);
    setError(null);
    try {
      // 1. Pull every market's baseSwapRateOracle from the indexer.
      const gql = `{
        marketCreateds(where: { chain: "${chainName}" }, orderBy: "timestamp", orderDirection: "desc", limit: 1000) {
          items { baseSwapRateOracle }
        }
      }`;
      const res = await fetch(INDEXER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: gql }),
      });
      const json = await res.json();
      if (json.errors) throw new Error(json.errors[0].message);
      const baseRateOracleAddrs: string[] = (json.data?.marketCreateds?.items ?? []).map(
        (it: { baseSwapRateOracle: string }) => it.baseSwapRateOracle.toLowerCase(),
      );
      if (baseRateOracleAddrs.length === 0) {
        setOracles([]);
        setLoading(false);
        return;
      }

      // 2. For each unique address, try to read `downstream()`. If it succeeds,
      //    that's a UOW and the downstream is the Aave oracle. If it reverts,
      //    the address is the Aave oracle directly. Tally how many markets
      //    each downstream serves.
      const uniqueUowOrDirect = Array.from(new Set(baseRateOracleAddrs));
      const downstreamCounts = new Map<string, number>();
      await Promise.all(
        uniqueUowOrDirect.map(async addr => {
          const marketsUsingThis = baseRateOracleAddrs.filter(a => a === addr).length;
          let downstream = addr;
          try {
            const ds = await publicClient.readContract({
              address: addr as `0x${string}`,
              abi: UOW_ABI,
              functionName: "downstream",
            });
            downstream = (ds as string).toLowerCase();
          } catch {
            // Not a UOW — the market points directly at an Aave oracle. Keep addr.
          }
          downstreamCounts.set(downstream, (downstreamCounts.get(downstream) ?? 0) + marketsUsingThis);
        }),
      );

      // 3. For each unique downstream, probe metadata + curr() + minPokeInterval.
      //    Only oracles that have minPokeIntervalSec() are pokable Aave base rate
      //    oracles. We discriminate Index vs Util by `source()` (only Index has it),
      //    NOT by description — so a future deploy with a different description
      //    string still labels correctly.
      const probed: OracleInfo[] = [];
      await Promise.all(
        Array.from(downstreamCounts.entries()).map(async ([addr, marketsUsing]) => {
          try {
            // Pokable filter: `minPokeIntervalSec` exists only on the Aave base
            // rate oracles. Reverts on UOWs, static oracles, etc.
            const minPokeIntervalSec = Number(
              await publicClient.readContract({
                address: addr as `0x${string}`,
                abi: ORACLE_META_ABI,
                functionName: "minPokeIntervalSec",
              }),
            );

            // Index vs Util: source() only exists on AaveIndexBaseRateV1.
            let kind: OracleKind = "util";
            try {
              await publicClient.readContract({
                address: addr as `0x${string}`,
                abi: ORACLE_META_ABI,
                functionName: "source",
              });
              kind = "index";
            } catch {
              kind = "util";
            }

            const description = (await publicClient.readContract({
              address: addr as `0x${string}`,
              abi: ORACLE_META_ABI,
              functionName: "description",
            })) as string;
            const decimals = Number(
              await publicClient.readContract({
                address: addr as `0x${string}`,
                abi: ORACLE_META_ABI,
                functionName: "decimals",
              }),
            );
            const twarWindowSec = Number(
              await publicClient.readContract({
                address: addr as `0x${string}`,
                abi: ORACLE_META_ABI,
                functionName: "twarWindowSec",
              }),
            );

            // curr().timestamp via the right ABI shape
            const currAbi = kind === "index" ? INDEX_CURR_ABI : UTIL_CURR_ABI;
            const currResult = (await publicClient.readContract({
              address: addr as `0x${string}`,
              abi: currAbi,
              functionName: "curr",
            })) as readonly bigint[];
            const lastPokeTs = Number(currResult[0]);

            // All probe tenors in a single call.
            const tenorArgs = PROBE_TENORS.map(t => BigInt(t.seconds));
            const [rates, isValid] = (await publicClient.readContract({
              address: addr as `0x${string}`,
              abi: ORACLE_META_ABI,
              functionName: "getRates",
              args: [tenorArgs],
            })) as [readonly bigint[], boolean];

            probed.push({
              address: addr as `0x${string}`,
              kind,
              description,
              decimals,
              lastPokeTs,
              minPokeIntervalSec,
              twarWindowSec,
              ratesWad: [...rates],
              isValid,
              marketsUsing,
            });
          } catch {
            // Skip oracles that don't match the expected interface.
          }
        }),
      );

      // Sort: index first, then util; within kind, by description
      probed.sort((a, b) =>
        a.kind === b.kind ? a.description.localeCompare(b.description) : a.kind === "index" ? -1 : 1,
      );
      setOracles(probed);
      setLoading(false);
    } catch (e) {
      setError((e as Error).message);
      setLoading(false);
    }
  }, [publicClient, chainName]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // ── Poke ────────────────────────────────────────────────────────────────
  const { writeContractAsync, data: pokeTxHash, isPending: isPoking, reset: resetPoke } = useWriteContract();
  const { isLoading: isConfirming, isSuccess: pokeConfirmed } = useWaitForTransactionReceipt({ hash: pokeTxHash });
  const [pokeTarget, setPokeTarget] = useState<string | null>(null);
  const [pokeError, setPokeError] = useState<string | null>(null);

  const onPoke = async (addr: `0x${string}`) => {
    setPokeError(null);
    setPokeTarget(addr);
    try {
      await writeContractAsync({ address: addr, abi: POKE_ABI, functionName: "poke" });
    } catch (e) {
      setPokeError((e as Error).message);
      setPokeTarget(null);
    }
  };

  // Refresh after a successful poke.
  useEffect(() => {
    if (pokeConfirmed) {
      refresh();
      setPokeTarget(null);
      resetPoke();
    }
  }, [pokeConfirmed, refresh, resetPoke]);

  const supportedChain = useMemo(() => !!chainName, [chainName]);

  return (
    <div className="container mx-auto px-4 py-8 max-w-5xl">
      <div className="mb-8 flex items-end justify-between">
        <div>
          <h1 className="text-4xl font-bold mb-2">Oracle Poke</h1>
          <p className="text-base-content/60">
            Aave base rate oracles discovered from indexed markets on{" "}
            <span className="badge badge-outline">{targetNetwork.name}</span>. Poke advances the trailing TWAR window —
            allowed every{" "}
            {oracles[0]?.minPokeIntervalSec ? oracles[0].minPokeIntervalSec / 3600 + "h" : "minPokeIntervalSec"}.
          </p>
        </div>
        <button className="btn btn-sm btn-outline" onClick={refresh} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {!supportedChain && (
        <div className="alert alert-warning mb-6">
          <span>
            Indexer doesn&apos;t recognize chain id {targetNetwork.id}. Switch to hardhat (31337), base (8453), or
            sepolia (11155111).
          </span>
        </div>
      )}

      {error && <div className="alert alert-error mb-6">Failed to load oracles: {error}</div>}

      {!loading && supportedChain && oracles.length === 0 && (
        <div className="alert bg-base-200 mb-6">
          <span>
            No Aave base rate oracles found on {chainName}. Either no markets are indexed yet, or none of their base
            rate oracles look like AaveIndexBaseRateV1 / AaveUtilBaseRateV1.
          </span>
        </div>
      )}

      {!connectedAddress && oracles.length > 0 && (
        <div className="alert alert-warning mb-6">
          <span>Connect a wallet to poke.</span>
        </div>
      )}

      {pokeError && (
        <div className="alert alert-error mb-6">
          <span>Poke failed: {pokeError}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4">
        {oracles.map(o => {
          const nextPokeTs = o.lastPokeTs + o.minPokeIntervalSec;
          const canPokeNow = now >= nextPokeTs;
          const isThisPoking = pokeTarget === o.address && (isPoking || isConfirming);
          return (
            <div key={o.address} className="card bg-base-200">
              <div className="card-body">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex-1">
                    <div className="flex items-center gap-2 mb-1">
                      <span className={`badge ${o.kind === "index" ? "badge-primary" : "badge-secondary"}`}>
                        {o.kind === "index" ? "Index TWAR" : "Util TWAR"}
                      </span>
                      <span className={`badge ${o.isValid ? "badge-success" : "badge-error"} badge-outline`}>
                        {o.isValid ? "valid" : "invalid"}
                      </span>
                      <span className="badge badge-ghost">{o.marketsUsing} markets</span>
                    </div>
                    <h3 className="card-title text-lg">{o.description}</h3>
                    <p className="text-xs text-base-content/50 font-mono">{o.address}</p>
                  </div>
                  <div className="text-right">
                    <button
                      className={`btn btn-sm ${canPokeNow ? "btn-primary" : "btn-disabled"}`}
                      disabled={!canPokeNow || isThisPoking || !connectedAddress}
                      onClick={() => onPoke(o.address)}
                    >
                      {isThisPoking ? <span className="loading loading-spinner loading-xs" /> : "Poke"}
                    </button>
                  </div>
                </div>

                <div className="mt-4">
                  <div className="text-base-content/50 text-sm mb-1">Rates by tenor</div>
                  <div className={`grid grid-cols-2 md:grid-cols-${PROBE_TENORS.length} gap-2`}>
                    {PROBE_TENORS.map((t, i) => (
                      <div key={t.label} className="bg-base-300 px-3 py-2">
                        <div className="text-xs text-base-content/50">{t.label}</div>
                        <div className="font-bold">
                          {o.isValid && o.ratesWad[i] !== undefined ? (
                            formatRateWad(o.ratesWad[i])
                          ) : (
                            <span className="text-error">—</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 md:grid-cols-3 gap-4 mt-4 text-sm">
                  <div>
                    <div className="text-base-content/50">TWAR window</div>
                    <div className="font-bold">{o.twarWindowSec / 3600}h</div>
                  </div>
                  <div>
                    <div className="text-base-content/50">Last poke</div>
                    <div className="font-bold">{o.lastPokeTs ? formatRelTime(o.lastPokeTs, now) : "never"}</div>
                  </div>
                  <div>
                    <div className="text-base-content/50">Next poke allowed</div>
                    <div className={`font-bold ${canPokeNow ? "text-success" : ""}`}>
                      {canPokeNow ? "now" : formatRelTime(nextPokeTs, now)}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default OraclePokePage;
