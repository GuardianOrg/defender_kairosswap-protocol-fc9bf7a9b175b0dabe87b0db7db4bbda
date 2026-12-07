"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useTheme } from "next-themes";
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useReadContracts } from "wagmi";
import { InfoTip } from "~~/components/InfoTip";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOpenSwapsForMarkets, useTokenPricesUsd } from "~~/hooks/useIndexer";
import { LpPosition } from "~~/hooks/useLpPositions";
import { getChartColors, palettes } from "~~/styles/theme";
import {
  ExposurePool,
  ExposureSwap,
  LpExposure,
  RateExposure,
  RateType,
  computeLpExposure,
  hedgePlan,
  sharesToReachOwnership,
} from "~~/utils/lpExposure";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { useOracleDescription } from "~~/utils/swapMarkets";

/**
 * LP net rate exposure, per underlying rate and across all of them.
 *
 * Each pool an LP funds is the counterparty to every swap in its market, all pointing
 * the same way: a BUY_FIXED pool pays floating (loses when the rate rises), a
 * BUY_FLOATING pool receives it. So an LP's rate risk is their share of each pool's
 * open book, and the only netting is between pools on the same rate that the LP
 * holds on both sides. The maths lives in utils/lpExposure; this widget feeds it the
 * LP's shares (viewLPDashboard) and each market's open swaps (indexer) and draws it.
 */

const DAY = 86_400;
/** Book and clock refresh cadence while the card is mounted. */
export const REFRESH_MS = 60_000;

/** Types.RateConvention: 0 Cumulative, 1 SpotRate, 2 SpotCompoundRate. */
const CONVENTION_CUMULATIVE = 0;

const ORACLE_INDEX_DATA_ABI = [
  {
    inputs: [{ internalType: "address", name: "oracle", type: "address" }],
    name: "getOracleIndexData",
    outputs: [
      { internalType: "uint256", name: "currentIndex", type: "uint256" },
      { internalType: "uint256", name: "lastUpdate", type: "uint256" },
      { internalType: "uint8", name: "convention", type: "uint8" },
      { internalType: "int256", name: "cumulativeRateTime", type: "int256" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

interface OracleIndexState {
  currentIndex: bigint;
  convention: number;
}

/**
 * SwapCore's recorded index and rate convention per reference oracle. Needed because a
 * Cumulative-convention swap's sensitivity scales with the index growth since its entry
 * (see utils/lpExposure). Polls on the card's cadence.
 */
function useOracleIndexState(oracles: string[], chainId: number) {
  const { data: swapCoreInfo } = useDeployedContractInfo({ contractName: "SwapCore" });
  const swapCore = swapCoreInfo?.address as `0x${string}` | undefined;
  const { data, isLoading } = useReadContracts({
    contracts: oracles.map(oracle => ({
      address: swapCore!,
      abi: ORACLE_INDEX_DATA_ABI,
      functionName: "getOracleIndexData" as const,
      args: [oracle as `0x${string}`],
      chainId,
    })),
    query: {
      enabled: !!swapCore && oracles.length > 0,
      staleTime: REFRESH_MS / 2,
      refetchInterval: REFRESH_MS,
      refetchOnWindowFocus: false,
    },
  });
  const byOracle = useMemo(() => {
    const m = new Map<string, OracleIndexState>();
    oracles.forEach((oracle, i) => {
      const entry = data?.[i];
      if (entry?.status !== "success") return;
      const r = entry.result as unknown as readonly [bigint, bigint, number, bigint];
      m.set(oracle, { currentIndex: r[0], convention: Number(r[2]) });
    });
    return m;
  }, [data, oracles]);
  return { byOracle, isLoading };
}
const FAINT_GRID = "color-mix(in srgb, var(--color-base-content) 10%, transparent)";
const FAINT_BORDER = "color-mix(in srgb, var(--color-base-content) 15%, transparent)";
const MUTED_TEXT = "color-mix(in srgb, var(--color-base-content) 70%, transparent)";

const formatUsd = (value: number): string => {
  if (!Number.isFinite(value)) return "--";
  const sign = value < 0 ? "−" : "";
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
};
const formatUsdSigned = (value: number): string => (value > 0 ? `+${formatUsd(value)}` : formatUsd(value));
/** Per-basis-point amounts are small; keep three decimals under a dollar so a few cents do not read as zero. */
const formatPerBp = (value: number): string => {
  if (!Number.isFinite(value)) return "--";
  const abs = Math.abs(value);
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  if (abs >= 1) return `${sign}${formatUsd(abs)}/bp`;
  return `${sign}$${abs.toFixed(3)}/bp`;
};
const formatPct = (value: number): string => `${(value * 100).toFixed(1)}%`;
const shortId = (id: string) => `${id.slice(0, 6)}…${id.slice(-4)}`;

/** The dashboard's market struct carries more than LpMarket declares; these are the fields the view needs. */
interface DashboardMarket {
  referenceRateOracle: string;
  swapToken: string;
  swapTerm: number;
  rateType: number;
  pool?: { totalShares: bigint; totalCollateral: bigint; lockedCollateral: bigint };
}

const NET_TIP =
  "Your signed notional on this rate right now: your ownership of each pool times that pool's open notional, with the pool backing fixed-rate buyers counted negative (it pays floating) and the pool backing floating-rate buyers positive (it receives floating). Net paying floating means a lower rate helps you; net receiving floating means a higher rate does.";
const DV01_TIP =
  "Dollar change in your settlement outcome if the average floating rate over the remaining life of every open swap ends up 1 basis point higher. Swaps settle on the average rate over their term and pay once at maturity, so a position's sensitivity is its notional times its remaining days; entry rates do not matter. On markets settled on index growth, a swap that has already accrued more is scaled up by that growth; the growth still to come is taken at first order (about 1% at 90 days).";
const HEDGED_TIP =
  "How much of your per-pool DV01 the two sides cancel: 1 minus the net DV01 over the sum of each pool's DV01 ignoring sign. 0% when you fund one side only, 100% when the two sides offset exactly.";
const HEDGE_PLAN_TIP =
  "Supplying to the pool on the other side raises your ownership of its open swaps and offsets your exposure. Ownership is not capped, a deposit dilutes other LPs, but the offset a pool can give is capped by its total open notional, so a full hedge may be out of reach until traders consume more of that pool.";
const CROSS_TIP =
  "Different underlying rates move together only partly, so they are not added as one number. Gross is the sum across rates ignoring sign: what you carry if each rate moves independently against you. Net if together is the signed sum: what you carry if every rate moves as one.";

const StatCard: React.FC<{
  label: string;
  value: string;
  caption?: string;
  tip?: string;
  tone?: "default" | "success" | "error";
}> = ({ label, value, caption, tip, tone = "default" }) => (
  <div className="stat bg-base-200 p-4 min-w-0 max-sm:!px-3">
    <div className="stat-title text-xs uppercase tracking-wider">
      {label}
      {tip && (
        <InfoTip width="w-64" align="left">
          {tip}
        </InfoTip>
      )}
    </div>
    <div
      className="font-mono font-semibold text-lg md:text-xl leading-tight mt-1 truncate"
      style={{
        color: tone === "success" ? "var(--color-success)" : tone === "error" ? "var(--color-error)" : undefined,
      }}
    >
      {value}
    </div>
    {caption && <div className="text-xs text-base-content/50 mt-1">{caption}</div>}
  </div>
);

/** Per-pool inputs for turning a target ownership into a deposit size (USD). */
interface PoolDeposit {
  shares: bigint;
  totalShares: bigint;
  /** Price a deposit mints at (WAD). */
  mintPrice: bigint;
  /** USD per raw share unit (token price ÷ 10^decimals), undefined when unpriced. */
  usdPerRawToken: number | undefined;
}

const RateSection: React.FC<{
  rate: RateExposure;
  chainId: number;
  now: number;
  deposits: Map<string, PoolDeposit>;
}> = ({ rate, chainId, now, deposits }) => {
  const { description } = useOracleDescription(rate.rateKey, chainId);
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme !== "light";
  const colors = getChartColors("aurora");
  const lineColor = isDark ? colors.variableRate : palettes.aurora.chartInkLight;

  const chartData = useMemo(() => {
    // Step profile → one point per breakpoint; recharts "stepAfter" holds each value until the next point.
    const pts = rate.profile.map(p => ({ t: p.t, net: p.net }));
    if (pts.length === 1) pts.push({ t: now + DAY, net: 0 });
    return pts.map(p => ({ ...p, day: (p.t - now) / DAY }));
  }, [rate.profile, now]);

  const hedgedShare = rate.grossDv01 > 0 ? 1 - Math.abs(rate.dv01) / rate.grossDv01 : 0;
  const lastDay = Math.max(1, Math.ceil((rate.lastMaturity - now) / DAY));
  const label = typeof description === "string" && description ? description : shortId(rate.rateKey);
  const stance =
    rate.netNow < 0
      ? "Net paying floating (short rate)"
      : rate.netNow > 0
        ? "Net receiving floating (long rate)"
        : "Flat";

  const plan = useMemo(() => hedgePlan(rate), [rate]);
  const planText = useMemo(() => {
    if (rate.pools.length === 1) {
      const only = rate.pools[0];
      if (only.openSwaps === 0) return null;
      const other = only.rateType === 0 ? "floating-rate side" : "fixed-rate side";
      return `You fund one side only. Supplying to the ${other} pool would offset this exposure.`;
    }
    if (!plan) return null;
    const target = rate.pools.find(p => p.marketId === plan.targetMarketId);
    const side = target?.rateType === 0 ? "fixed-rate side" : "floating-rate side";
    if (!Number.isFinite(plan.requiredShare)) {
      return `The ${side} pool has no open swaps, so there is nothing on that side to offset against yet.`;
    }
    if (!plan.reachable) {
      return `Hedge limited to at most ${formatPct(plan.maxHedged)} by the ${formatUsd(target?.poolOpenNotional ?? 0)} open on the ${side} pool.`;
    }
    const d = deposits.get(plan.targetMarketId);
    let supply = "";
    if (d && d.totalShares > 0n) {
      const sharesNeeded = sharesToReachOwnership(Number(d.shares), Number(d.totalShares), plan.requiredShare);
      const rawTokens = (sharesNeeded * Number(d.mintPrice)) / 1e18;
      if (d.usdPerRawToken !== undefined) supply = `, about ${formatUsd(rawTokens * d.usdPerRawToken)} more supply`;
    }
    return `Full hedge (DV01-neutral): own ${formatPct(plan.requiredShare)} of the ${side} pool (now ${formatPct(target?.share ?? 0)})${supply}.`;
  }, [plan, rate.pools, deposits]);

  return (
    <div className="space-y-3">
      <div className="font-medium">{label}</div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <StatCard label="Net exposure now" value={formatUsdSigned(rate.netNow)} caption={stance} tip={NET_TIP} />
        <StatCard label="DV01" value={formatPerBp(rate.dv01)} tip={DV01_TIP} />
        <StatCard
          label="Hedged"
          value={rate.grossDv01 > 0 ? formatPct(hedgedShare) : "--"}
          tone={hedgedShare >= 0.5 ? "success" : "default"}
          tip={HEDGED_TIP}
        />
      </div>

      {planText && (
        <div className="text-sm text-base-content/70">
          {planText}
          <InfoTip width="w-72" align="left">
            {HEDGE_PLAN_TIP}
          </InfoTip>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="table table-sm">
          <thead>
            <tr>
              <th>Pool</th>
              <th className="text-right">
                Ownership
                <InfoTip width="w-56" align="right">
                  Your shares ÷ shares outstanding in the pool.
                </InfoTip>
              </th>
              <th className="text-right">
                Utilization
                <InfoTip width="w-56" align="right">
                  Collateral locked behind open swaps ÷ total pool collateral. Not part of the exposure maths; it says
                  how much more the pool can take on.
                </InfoTip>
              </th>
              <th className="text-right">Pool open notional</th>
              <th className="text-right">
                Your notional
                <InfoTip width="w-56" align="right">
                  Ownership × pool open notional, signed by side.
                </InfoTip>
              </th>
              <th className="text-right">DV01</th>
            </tr>
          </thead>
          <tbody>
            {rate.pools.map(p => (
              <tr key={p.marketId}>
                <td className="whitespace-nowrap">
                  {p.rateType === 0 ? "Fixed-rate side" : "Floating-rate side"}
                  <span className="text-xs text-base-content/50 ml-2">
                    {p.rateType === 0 ? "pool pays floating" : "pool receives floating"}
                  </span>
                </td>
                <td className="text-right font-mono">{formatPct(p.share)}</td>
                <td className="text-right font-mono">
                  {p.utilization === undefined ? "--" : formatPct(p.utilization)}
                </td>
                <td className="text-right font-mono">{formatUsd(p.poolOpenNotional)}</td>
                <td className="text-right font-mono">{formatUsdSigned(p.lpNetNotional)}</td>
                <td className="text-right font-mono">{formatPerBp(p.lpDv01)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {chartData.some(p => p.net !== 0) && (
        <div className="h-48">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id={`lpexp-${rate.rateKey}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={lineColor} stopOpacity={0.25} />
                  <stop offset="100%" stopColor={lineColor} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid stroke={FAINT_GRID} vertical={false} />
              <XAxis
                dataKey="day"
                type="number"
                domain={[0, lastDay]}
                tickFormatter={(d: number) => `${Math.round(d)}d`}
                tick={{ fontSize: 11, fill: MUTED_TEXT }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                tickFormatter={(v: number) => formatUsd(v)}
                tick={{ fontSize: 11, fill: MUTED_TEXT }}
                axisLine={false}
                tickLine={false}
                width={64}
              />
              <ReferenceLine y={0} stroke={FAINT_BORDER} />
              <Tooltip
                contentStyle={{
                  backgroundColor: "var(--color-base-200)",
                  border: `1px solid ${FAINT_BORDER}`,
                  fontSize: 12,
                  borderRadius: 0,
                }}
                labelStyle={{ color: MUTED_TEXT }}
                labelFormatter={(d: number) => `in ${Math.round(d)} days`}
                formatter={(v: number) => [formatUsdSigned(v), "Net notional still open"]}
              />
              <Area
                type="stepAfter"
                dataKey="net"
                stroke={lineColor}
                strokeWidth={2}
                fill={`url(#lpexp-${rate.rateKey})`}
                isAnimationActive={false}
                dot={false}
              />
            </AreaChart>
          </ResponsiveContainer>
          <div className="text-xs text-base-content/50 mt-1">
            Signed net notional still open, by days from now, as positions mature. Above zero: net receiving floating;
            below: net paying floating.
          </div>
        </div>
      )}
    </div>
  );
};

/** A rate the view cannot price: a pool's token has no USD price, or the market's index is not readable. */
const UnavailableRate: React.FC<{ rateKey: string; reason: string; chainId: number }> = ({
  rateKey,
  reason,
  chainId,
}) => {
  const { description } = useOracleDescription(rateKey, chainId);
  const label = typeof description === "string" && description ? description : shortId(rateKey);
  return (
    <div className="space-y-1">
      <div className="font-medium">{label}</div>
      <div className="text-sm text-base-content/60">
        Exposure unavailable: {reason}. Nothing is shown rather than a number that could be wrong.
      </div>
    </div>
  );
};

/**
 * @param positions The LP's positions from useLpPositions (market struct as decoded by viewLPDashboard).
 */
const LpExposureWidget: React.FC<{ positions: LpPosition[] }> = ({ positions }) => {
  const { targetNetwork } = useTargetNetwork();
  const chain = indexerChainName(targetNetwork);
  const { priceByToken, decimalsByToken } = useTokenPricesUsd(chain);

  const funded = useMemo(
    () =>
      positions.filter(p => {
        const m = p.market as unknown as DashboardMarket | undefined;
        return !!m && p.shares > 0n && !!m.pool && m.pool.totalShares > 0n;
      }),
    [positions],
  );
  const marketIds = useMemo(() => funded.map(p => p.marketId), [funded]);
  const { swaps, isLoading, error } = useOpenSwapsForMarkets(chain, marketIds);
  const rateKeys = useMemo(
    () =>
      Array.from(
        new Set(funded.map(p => (p.market as unknown as DashboardMarket).referenceRateOracle.toLowerCase())),
      ).sort(),
    [funded],
  );
  const { byOracle: indexByOracle, isLoading: indexLoading } = useOracleIndexState(rateKeys, targetNetwork.id);

  // "now" advances once a minute so exposure decays while the page stays open; the open-swap
  // query polls on the same cadence (see useOpenSwapsForMarkets), so the book and the clock move together.
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), REFRESH_MS);
    return () => clearInterval(id);
  }, []);

  // A rate is priced only when every pool on it has a token with known decimals AND a USD price.
  // Anything else is reported as unavailable, never as zero or as raw token units: mixing
  // unpriced units into DV01, netting and the hedge plan would value them at $1.
  const { exposure, unavailable } = useMemo<{
    exposure: LpExposure | null;
    unavailable: { rateKey: string; reason: string }[];
  }>(() => {
    if (!swaps || funded.length === 0) return { exposure: null, unavailable: [] };
    const usdPerRaw = (token: string): number | undefined => {
      const key = token.toLowerCase();
      const decimals = decimalsByToken.get(key);
      const price = priceByToken.get(key);
      if (decimals === undefined || price === undefined || price <= 0) return undefined;
      return price / 10 ** decimals;
    };
    const pools: ExposurePool[] = [];
    const tokenByMarket = new Map<string, string>();
    const rateByMarket = new Map<string, string>();
    const missingByRate = new Map<string, Set<string>>();
    const noteMissing = (rateKey: string, what: string) => {
      const set = missingByRate.get(rateKey) ?? new Set<string>();
      set.add(what);
      missingByRate.set(rateKey, set);
    };
    for (const p of funded) {
      const m = p.market as unknown as DashboardMarket;
      const rateKey = m.referenceRateOracle.toLowerCase();
      rateByMarket.set(p.marketId.toLowerCase(), rateKey);
      if (usdPerRaw(m.swapToken) === undefined) {
        noteMissing(rateKey, `no USD price for ${shortId(m.swapToken)}`);
        continue;
      }
      // Cumulative-convention swaps need the live index to size their accrued growth.
      if (!indexByOracle.has(rateKey)) {
        noteMissing(rateKey, "index not readable");
        continue;
      }
      const total = m.pool!.totalCollateral;
      pools.push({
        marketId: p.marketId.toLowerCase(),
        rateKey,
        rateType: (m.rateType === 1 ? 1 : 0) as RateType,
        share: Number(p.shares) / Number(m.pool!.totalShares),
        utilization: total > 0n ? Number(m.pool!.lockedCollateral) / Number(total) : undefined,
      });
      tokenByMarket.set(p.marketId.toLowerCase(), m.swapToken);
    }
    // One unpriced pool makes its whole rate unavailable: a partial net would be wrong, not partial.
    const pricedPools = pools.filter(p => !missingByRate.has(p.rateKey));
    const exposureSwaps: ExposureSwap[] = swaps
      .filter(s => tokenByMarket.has(s.marketId.toLowerCase()))
      .map(s => {
        const marketId = s.marketId.toLowerCase();
        const idx = indexByOracle.get(rateByMarket.get(marketId)!)!;
        const entryIndex = BigInt(s.entryFloatingIndex);
        const growth =
          idx.convention === CONVENTION_CUMULATIVE && entryIndex > 0n
            ? Number(idx.currentIndex) / Number(entryIndex)
            : 1;
        return {
          marketId,
          notional: Number(BigInt(s.notionalAmount)) * usdPerRaw(tokenByMarket.get(marketId)!)!,
          entryTimestamp: s.entryTimestamp,
          swapTerm: s.swapTerm,
          growth,
        };
      });
    return {
      exposure: computeLpExposure(pricedPools, exposureSwaps, now),
      unavailable: Array.from(missingByRate.entries()).map(([rateKey, reasons]) => ({
        rateKey,
        reason: [...reasons].join("; "),
      })),
    };
  }, [swaps, funded, priceByToken, decimalsByToken, indexByOracle, now]);

  const deposits = useMemo(() => {
    const m = new Map<string, PoolDeposit>();
    for (const p of funded) {
      const mk = p.market as unknown as DashboardMarket;
      const key = mk.swapToken.toLowerCase();
      const decimals = decimalsByToken.get(key);
      const price = priceByToken.get(key);
      m.set(p.marketId.toLowerCase(), {
        shares: p.shares,
        totalShares: mk.pool!.totalShares,
        mintPrice: p.mintPrice,
        usdPerRawToken: decimals === undefined || !price ? undefined : price / 10 ** decimals,
      });
    }
    return m;
  }, [funded, decimalsByToken, priceByToken]);

  if (funded.length === 0) return null;

  return (
    <div className="card" style={{ overflow: "visible" }}>
      <div className="card-body">
        <div className="rate-chart-widget__header">
          <div className="min-w-0">
            <h3 className="rate-chart-widget__title">Rate Exposure</h3>
            <p className="rate-chart-widget__subtitle">
              What your LP positions gain or lose when rates move, per underlying rate, from your share of each
              pool&apos;s open swaps. In USD.
            </p>
          </div>
        </div>

        {error ? (
          <div className="text-sm text-error mt-3">Could not load open swaps: {error.message}</div>
        ) : isLoading || indexLoading || (!exposure && unavailable.length === 0) ? (
          <div className="flex items-center gap-2 text-sm text-base-content/60 mt-3">
            <span className="loading loading-spinner loading-sm" /> Loading open swaps…
          </div>
        ) : (
          <div className="space-y-6 mt-3">
            {unavailable.map(u => (
              <UnavailableRate key={u.rateKey} rateKey={u.rateKey} reason={u.reason} chainId={targetNetwork.id} />
            ))}
            {exposure?.rates.map(rate => (
              <RateSection key={rate.rateKey} rate={rate} chainId={targetNetwork.id} now={now} deposits={deposits} />
            ))}

            {exposure && exposure.rates.length > 1 && (
              <div className="border-t pt-4" style={{ borderColor: FAINT_BORDER }}>
                <div className="text-sm font-medium mb-2">
                  Across rates
                  <InfoTip width="w-72" align="left">
                    {CROSS_TIP}
                  </InfoTip>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <StatCard label="Gross DV01" value={formatPerBp(exposure.grossDv01)} />
                  <StatCard label="Net if together" value={formatPerBp(exposure.netIfTogetherDv01)} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default LpExposureWidget;
