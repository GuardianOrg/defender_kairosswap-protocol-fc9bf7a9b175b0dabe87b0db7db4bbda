"use client";

import React, { useMemo } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatUnits } from "viem";
import { Address } from "~~/components/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import {
  useAllMarketLpSuppliers,
  useMarketAccrualHistory,
  useMarketSharePriceHistory,
  useVestingReserveEvents,
} from "~~/hooks/useIndexer";
import { useMarketLpShares } from "~~/hooks/useMarketLpShares";
import { useRealizedAPY } from "~~/hooks/useRealizedAPY";
import { currentThemeName, getChartColors } from "~~/styles/theme";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { formatSwapTerm, useAllMarketsView, useMarketPoolState, useTokenDecimals } from "~~/utils/swapMarkets";

const INITIAL_SHARE_PRICE_WAD = 10n ** 18n;
const APY_WINDOW_DAYS = 30;

// Chart colors. DaisyUI 5 exposes whole colors under `--color-*`; the v4
// `--p` / `--bc` / `--b2` / `--su` / `--wa` / `--in` / `--s` HSL triples this page
// interpolated no longer exist, so every `hsl(var(--x))` parsed as an invalid
// color and SVG fell back to the property's initial value (stroke `none`, fill
// black). Alpha comes from color-mix, not an `/ x` suffix.
const FAINT_GRID = "color-mix(in srgb, var(--color-base-content) 10%, transparent)";
const FAINT_TICK = "color-mix(in srgb, var(--color-base-content) 50%, transparent)";
const FAINT_BORDER = "color-mix(in srgb, var(--color-base-content) 15%, transparent)";
const MUTED_TEXT = "color-mix(in srgb, var(--color-base-content) 70%, transparent)";

// Burn / mint / fair. Mint is warning (not success) so it reads distinctly from
// the primary burn series and matches SharePriceChartWidget, the market-page
// mirror of this chart — under the active theme success and primary are the
// same swatch, which the dead `--su` variable had been hiding.
const BURN_COLOR = "var(--color-primary)";
const MINT_COLOR = "var(--color-warning)";
const FAIR_COLOR = "color-mix(in srgb, var(--color-base-content) 40%, transparent)";

// Settlement-attribution bands. Four categorical series, so they come from the
// theme's purpose-built 4-way chart ramp rather than semantic tokens — info and
// secondary resolve to the same swatch under the active theme.
// Only Early Exit actually changes hue; the other three keep the colors they
// were written with.
const ATTRIBUTION_COLORS = getChartColors(currentThemeName);
const UTIL_FEE_COLOR = ATTRIBUTION_COLORS.variableRate; // teal, was --p
const RISK_PREMIUM_COLOR = ATTRIBUTION_COLORS.referenceLine; // amber, was --wa
const RATE_PNL_COLOR = ATTRIBUTION_COLORS.fixedRate; // cyan, was --in
const EARLY_EXIT_COLOR = ATTRIBUTION_COLORS.premium; // lavender, was --s

const formatSharePrice = (wad: bigint | undefined | null, digits = 6): string => {
  if (wad === undefined || wad === null) return "—";
  return Number(formatUnits(wad, 18)).toFixed(digits);
};

/**
 * Format already-daily share-price points (sourced from `marketMetricsDaily`)
 * for the recharts area chart. Each input point's `timestamp` is the UTC
 * midnight of a UTC day in unix seconds. Rows indexed before the mint/burn
 * split have null mint/burn prices — fall back to the fair price, which WAS
 * the execution price before the split shipped.
 */
function toChartSeries(
  points: { timestamp: number; sharePrice: bigint; mintPrice: bigint | null; burnPrice: bigint | null }[],
): { date: string; mintPrice: number; burnPrice: number; fairPrice: number }[] {
  return points.map(p => ({
    date: new Date(p.timestamp * 1000).toISOString().slice(0, 10),
    mintPrice: Number(formatUnits(p.mintPrice ?? p.sharePrice, 18)),
    burnPrice: Number(formatUnits(p.burnPrice ?? p.sharePrice, 18)),
    fairPrice: Number(formatUnits(p.sharePrice, 18)),
  }));
}

interface AttributionRow {
  date: string;
  utilFeePct: number;
  riskPremiumPct: number;
  ratePnlPct: number;
  earlyExitFeePct: number;
  // Raw signed USD values — surfaced in the tooltip so the sign on rate P&L
  // isn't lost when we normalize to magnitudes for the stacked %.
  utilFeeUsd: number;
  riskPremiumUsd: number;
  ratePnlUsd: number;
  earlyExitFeeUsd: number;
}

/**
 * Reduce each day's accrual decomposition to a "% of daily total" view.
 * Magnitudes are used so a negative-rate-P&L day still contributes to the
 * 100% stack (sign is preserved in the tooltip via the raw USD passthrough).
 * Days with zero total flow are dropped.
 */
function toAttributionSeries(
  points: {
    timestamp: number;
    utilFeeUsd: number;
    riskPremiumUsd: number;
    ratePnlUsd: number;
    earlyExitFeeUsd: number;
  }[],
): AttributionRow[] {
  return points
    .map(p => {
      const magnitudes = [
        Math.abs(p.utilFeeUsd),
        Math.abs(p.riskPremiumUsd),
        Math.abs(p.ratePnlUsd),
        Math.abs(p.earlyExitFeeUsd),
      ];
      const total = magnitudes.reduce((a, b) => a + b, 0);
      if (total === 0) return null;
      return {
        date: new Date(p.timestamp * 1000).toISOString().slice(0, 10),
        utilFeePct: (magnitudes[0]! / total) * 100,
        riskPremiumPct: (magnitudes[1]! / total) * 100,
        ratePnlPct: (magnitudes[2]! / total) * 100,
        earlyExitFeePct: (magnitudes[3]! / total) * 100,
        utilFeeUsd: p.utilFeeUsd,
        riskPremiumUsd: p.riskPremiumUsd,
        ratePnlUsd: p.ratePnlUsd,
        earlyExitFeeUsd: p.earlyExitFeeUsd,
      } satisfies AttributionRow;
    })
    .filter((row): row is AttributionRow => row !== null);
}

const StatCard: React.FC<{ label: string; value: string; tone?: "default" | "success" | "error" }> = ({
  label,
  value,
  tone = "default",
}) => (
  <div className="stat bg-base-200 p-4">
    <div className="stat-title text-xs uppercase tracking-wider">{label}</div>
    <div
      className={`stat-value text-xl font-mono ${
        tone === "success" ? "text-success" : tone === "error" ? "text-error" : ""
      }`}
    >
      {value}
    </div>
  </div>
);

export default function LpSharePriceDetailPage() {
  const params = useParams<{ marketId: string }>();
  const marketId = params?.marketId;
  const { targetNetwork } = useTargetNetwork();
  const chain = indexerChainName(targetNetwork);

  // onlyActive=false so terminated markets still resolve their metadata here.
  const { marketsData: markets, marketIds } = useAllMarketsView(0, 100, false);

  const market = useMemo(() => {
    if (!markets || !marketIds || !marketId) return null;
    const i = marketIds.findIndex(id => id.toLowerCase() === marketId.toLowerCase());
    return i >= 0 ? markets[i] : null;
  }, [markets, marketIds, marketId]);

  const { oracleDescription } = useOracleDescription(market?.referenceRateOracle);
  // Transactable mint/burn prices, fair midpoint, and vesting in one Views call.
  const { poolState } = useMarketPoolState(marketId);
  const { data: swapTokenDecimalsRaw } = useTokenDecimals(market?.swapToken ?? "", targetNetwork.id);
  const tokenDecimals = Array.isArray(swapTokenDecimalsRaw) ? swapTokenDecimalsRaw[0] : swapTokenDecimalsRaw;
  const { currentDripEnd } = useVestingReserveEvents(marketId, chain);
  const { apyFormatted, hasInsufficientData } = useRealizedAPY(marketId, APY_WINDOW_DAYS);

  // LP ledger: every address that ever supplied (indexer) → current on-chain share balance,
  // reconciled against the pool's totalShares read in the same batch.
  const { suppliers, isLoading: suppliersLoading, error: suppliersError } = useAllMarketLpSuppliers(chain, marketId);
  const supplierList = useMemo(
    () => (marketId ? [...(suppliers.get(marketId.toLowerCase()) ?? [])] : []),
    [suppliers, marketId],
  );
  const {
    holdings,
    sumShares,
    poolTotalShares,
    isLoading: sharesLoading,
    error: sharesError,
  } = useMarketLpShares(suppliersLoading || suppliersError ? undefined : marketId, supplierList);
  const currentLps = holdings?.filter(h => h.shares > 0n).length;
  const ledgerMatches = sumShares !== null && poolTotalShares !== null ? sumShares === poolTotalShares : null;
  // Shares are minted 1:1 against collateral atoms at launch (price = WAD), so they carry the
  // swap token's decimals — format them the same way as a collateral amount.
  const formatShares = (v: bigint | null | undefined) =>
    v === null || v === undefined || tokenDecimals === undefined
      ? "—"
      : Number(formatUnits(v, tokenDecimals)).toLocaleString("en-US", { maximumFractionDigits: 2 });

  const { points, isLoading: historyLoading } = useMarketSharePriceHistory(marketId, chain);
  const daily = useMemo(() => toChartSeries(points), [points]);

  const { points: accrualPoints, totals, isLoading: accrualLoading } = useMarketAccrualHistory(marketId, chain);
  const attribution = useMemo(() => toAttributionSeries(accrualPoints), [accrualPoints]);
  // Render `—` until the first row arrives so the layout doesn't pop in.
  const hasTotals = !accrualLoading && accrualPoints.length > 0;
  const formatUsd = (n: number, opts: Intl.NumberFormatOptions = { maximumFractionDigits: 2 }) =>
    `$${new Intl.NumberFormat("en-US", { notation: "compact", compactDisplay: "short", ...opts }).format(n)}`;
  const formatCount = (n: number) => new Intl.NumberFormat("en-US").format(n);

  // Anchor on the earliest indexed burn price (falls back to WAD for markets with
  // no history yet — pools launch at 1.0). A pool that fully empties resets to
  // WAD on-chain, so the indexed anchor beats the hardcoded constant.
  const startPrice = points[0] ? (points[0].burnPrice ?? points[0].sharePrice) : INITIAL_SHARE_PRICE_WAD;

  // Burn-to-burn: what an LP's shares actually fetched at the anchor vs now.
  const pctChange = useMemo(() => {
    const burn = poolState?.burnPrice;
    if (burn === undefined) return null;
    const start = Number(formatUnits(startPrice, 18));
    if (!start) return null;
    return (Number(formatUnits(burn, 18)) / start - 1) * 100;
  }, [poolState?.burnPrice, startPrice]);

  const vestingOutstanding =
    poolState !== undefined && tokenDecimals !== undefined
      ? Number(formatUnits(poolState.vestingOutstanding, tokenDecimals)).toLocaleString(undefined, {
          maximumFractionDigits: 2,
        })
      : "—";
  const dripEndLabel = currentDripEnd
    ? new Date(currentDripEnd * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })
    : "—";

  const side = market?.rateType === 0 ? "FIXED" : market?.rateType === 1 ? "FLOATING" : "—";

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="mb-6 flex items-baseline justify-between">
        <div>
          <h1 className="text-3xl font-bold">{oracleDescription || "Market"}</h1>
          <div className="text-sm text-base-content/60 mt-1 font-mono">
            {side} · {market ? formatSwapTerm(Number(market.swapTerm)) : "—"} · {marketId?.slice(0, 10)}…
            {market?.terminated && <span className="badge badge-error badge-sm ml-2">Terminated</span>}
          </div>
        </div>
        <Link
          href="/tools/lp-share-price"
          className="text-sm underline underline-offset-2 text-base-content/70 hover:text-base-content"
        >
          ← All Markets
        </Link>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
        <StatCard label="Start Price (burn)" value={formatSharePrice(startPrice)} />
        <StatCard label="Mint Price" value={formatSharePrice(poolState?.mintPrice)} />
        <StatCard label="Burn Price" value={formatSharePrice(poolState?.burnPrice)} />
        <StatCard label="Fair Price (info only)" value={formatSharePrice(poolState?.fairPrice)} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
        <StatCard
          label="% Change (burn)"
          value={pctChange === null ? "—" : `${pctChange >= 0 ? "+" : ""}${pctChange.toFixed(4)}%`}
          tone={pctChange === null ? "default" : pctChange >= 0 ? "success" : "error"}
        />
        <StatCard label="Vesting Outstanding" value={vestingOutstanding} />
        <StatCard label="Vesting Drips Until" value={dripEndLabel} />
        <StatCard label={`${APY_WINDOW_DAYS}-Day APY`} value={hasInsufficientData ? "—" : (apyFormatted ?? "—")} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
        <StatCard label="All-time Util Fee" value={hasTotals ? formatUsd(totals.utilFeeUsd) : "—"} />
        <StatCard label="All-time Risk Premium" value={hasTotals ? formatUsd(totals.riskPremiumUsd) : "—"} />
        <StatCard label="All-time Swaps" value={hasTotals ? formatCount(totals.swapsOpened) : "—"} />
        <StatCard label="All-time Notional Volume" value={hasTotals ? formatUsd(totals.volumeOpenedUsd) : "—"} />
      </div>

      <div className="card bg-base-200 p-5 mb-6">
        <div className="flex items-baseline justify-between mb-3">
          <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60">LP Holders</h3>
          <span className="text-xs text-base-content/40">
            Addresses from indexed supplies — balances read live from SwapCore.getLpShares
          </span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
          <StatCard label="LPs Holding Shares" value={currentLps === undefined ? "—" : formatCount(currentLps)} />
          <StatCard
            label="Lifetime Suppliers"
            value={suppliersLoading || suppliersError ? "—" : formatCount(supplierList.length)}
          />
          <StatCard label="Σ LP Shares" value={formatShares(sumShares)} />
          <StatCard
            label="Pool Total Shares"
            value={formatShares(poolTotalShares)}
            tone={ledgerMatches === null ? "default" : ledgerMatches ? "success" : "error"}
          />
        </div>
        {ledgerMatches !== null && (
          <div className={`alert ${ledgerMatches ? "alert-success" : "alert-error"} mb-4 py-2 text-sm`} role="status">
            {ledgerMatches
              ? "✅ Σ LP shares equals pool.totalShares — LP ledger reconciles."
              : `⚠️ Σ LP shares differs from pool.totalShares by ${formatShares(
                  (sumShares as bigint) - (poolTotalShares as bigint),
                )} — a supplier the indexer missed, or a ledger bug.`}
          </div>
        )}
        {suppliersError || sharesError ? (
          <div className="text-error text-sm">Error loading LP ledger: {String(suppliersError ?? sharesError)}</div>
        ) : suppliersLoading || sharesLoading ? (
          <div className="flex items-center justify-center h-[120px]">
            <div className="loading loading-spinner loading-sm" />
          </div>
        ) : !holdings || holdings.length === 0 ? (
          <div className="flex items-center justify-center h-[120px] text-base-content/40 text-sm">
            No collateral supplies indexed for this market yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="table table-sm table-zebra w-full">
              <thead>
                <tr>
                  <th>LP</th>
                  <th className="text-right">Shares</th>
                  <th className="text-right">% of Pool</th>
                </tr>
              </thead>
              <tbody>
                {holdings.map(h => (
                  <tr key={h.address} className={h.shares === 0n ? "text-base-content/40" : ""}>
                    <td>
                      <Address address={h.address as `0x${string}`} size="sm" />
                    </td>
                    <td className="text-right font-mono" title={`${h.shares.toString()} raw share units`}>
                      {formatShares(h.shares)}
                    </td>
                    <td className="text-right font-mono">
                      {poolTotalShares && poolTotalShares > 0n
                        ? `${(Number((h.shares * 1_000_000n) / poolTotalShares) / 10_000).toFixed(2)}%`
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card bg-base-200 p-5">
        <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">
          Daily Share Price History
        </h3>
        {historyLoading ? (
          <div className="flex items-center justify-center h-[260px]">
            <div className="loading loading-spinner loading-sm" />
          </div>
        ) : daily.length === 0 ? (
          <div className="flex items-center justify-center h-[260px] text-base-content/40 text-sm">
            No share-price events indexed for this market yet.
          </div>
        ) : (
          <ResponsiveContainer width="100%" height={260}>
            <AreaChart data={daily} margin={{ top: 4, right: 12, bottom: 0, left: 4 }}>
              <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} />
              <XAxis dataKey="date" tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} />
              <YAxis
                tick={{ fontSize: 10, fill: FAINT_TICK }}
                tickLine={false}
                width={70}
                domain={["auto", "auto"]}
                tickFormatter={(v: number) => v.toFixed(4)}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: "var(--color-base-200)",
                  border: `1px solid ${FAINT_BORDER}`,
                  fontSize: 12,
                  borderRadius: 0,
                }}
                labelStyle={{ color: MUTED_TEXT }}
                formatter={(value: number, name: string) => [
                  value.toFixed(6),
                  ({ mintPrice: "Mint", burnPrice: "Burn", fairPrice: "Fair (info)" } as Record<string, string>)[
                    name
                  ] ?? name,
                ]}
              />
              <Area type="monotone" dataKey="burnPrice" stroke={BURN_COLOR} fill={BURN_COLOR} fillOpacity={0.2} />
              <Area type="monotone" dataKey="mintPrice" stroke={MINT_COLOR} fill="none" fillOpacity={0} />
              <Area
                type="monotone"
                dataKey="fairPrice"
                stroke={FAIR_COLOR}
                strokeDasharray="4 3"
                fill="none"
                fillOpacity={0}
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3 text-xs text-base-content/70">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: BURN_COLOR }} /> Burn
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: MINT_COLOR }} /> Mint
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: FAIR_COLOR }} /> Fair
            (informational — pre-split rows show fair for all three)
          </span>
        </div>
      </div>

      <div className="card bg-base-200 p-5 mt-6">
        <div className="flex items-baseline justify-between mb-3">
          <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60">Settlement Attribution</h3>
          <span className="text-xs text-base-content/40">
            % of daily settlement flow — excludes liquidation seizures and vesting drip
          </span>
        </div>
        {accrualLoading ? (
          <div className="flex items-center justify-center h-[260px]">
            <div className="loading loading-spinner loading-sm" />
          </div>
        ) : attribution.length === 0 ? (
          <div className="flex items-center justify-center h-[260px] text-base-content/40 text-sm">
            No settled swaps indexed for this market yet.
          </div>
        ) : (
          <ResponsiveContainer width="100%" height={260}>
            <AreaChart data={attribution} margin={{ top: 4, right: 12, bottom: 0, left: 4 }} stackOffset="expand">
              <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} />
              <XAxis dataKey="date" tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} />
              <YAxis
                tick={{ fontSize: 10, fill: FAINT_TICK }}
                tickLine={false}
                width={50}
                // stackOffset="expand" normalizes each day's stack to 1, so the axis
                // lives in 0..1 and the tick value has to be scaled before the "%" —
                // the rows themselves carry 0..100 (see toAttributionSeries), which is
                // what the tooltip formats.
                domain={[0, 1]}
                tickFormatter={(v: number) => `${(v * 100).toFixed(0)}%`}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: "var(--color-base-200)",
                  border: `1px solid ${FAINT_BORDER}`,
                  fontSize: 12,
                  borderRadius: 0,
                }}
                labelStyle={{ color: MUTED_TEXT }}
                formatter={(value: unknown, name: string, ctx: any) => {
                  const pct = Number(value);
                  // Recover the signed USD amount from the row payload so the
                  // tooltip carries the sign info that the stacked-magnitude
                  // representation discards.
                  const usdKey = (
                    {
                      utilFeePct: "utilFeeUsd",
                      riskPremiumPct: "riskPremiumUsd",
                      ratePnlPct: "ratePnlUsd",
                      earlyExitFeePct: "earlyExitFeeUsd",
                    } as const
                  )[name as "utilFeePct" | "riskPremiumPct" | "ratePnlPct" | "earlyExitFeePct"];
                  const usd = usdKey ? (ctx?.payload?.[usdKey] as number | undefined) : undefined;
                  const label = (
                    {
                      utilFeePct: "Util Fee",
                      riskPremiumPct: "Risk Premium",
                      ratePnlPct: "Rate P&L",
                      earlyExitFeePct: "Early Exit",
                    } as const
                  )[name as "utilFeePct" | "riskPremiumPct" | "ratePnlPct" | "earlyExitFeePct"];
                  const usdStr =
                    usd === undefined
                      ? ""
                      : `  ($${usd >= 0 ? "" : "-"}${Math.abs(usd).toLocaleString("en-US", { maximumFractionDigits: 2 })})`;
                  return [`${pct.toFixed(1)}%${usdStr}`, label];
                }}
              />
              <Area
                type="monotone"
                dataKey="utilFeePct"
                stackId="1"
                stroke={UTIL_FEE_COLOR}
                fill={UTIL_FEE_COLOR}
                fillOpacity={0.5}
                name="utilFeePct"
              />
              <Area
                type="monotone"
                dataKey="riskPremiumPct"
                stackId="1"
                stroke={RISK_PREMIUM_COLOR}
                fill={RISK_PREMIUM_COLOR}
                fillOpacity={0.5}
                name="riskPremiumPct"
              />
              <Area
                type="monotone"
                dataKey="ratePnlPct"
                stackId="1"
                stroke={RATE_PNL_COLOR}
                fill={RATE_PNL_COLOR}
                fillOpacity={0.5}
                name="ratePnlPct"
              />
              <Area
                type="monotone"
                dataKey="earlyExitFeePct"
                stackId="1"
                stroke={EARLY_EXIT_COLOR}
                fill={EARLY_EXIT_COLOR}
                fillOpacity={0.5}
                name="earlyExitFeePct"
              />
            </AreaChart>
          </ResponsiveContainer>
        )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3 text-xs text-base-content/70">
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: UTIL_FEE_COLOR }} /> Util Fee
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: RISK_PREMIUM_COLOR }} /> Risk
            Premium
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: RATE_PNL_COLOR }} /> Rate P&amp;L
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: EARLY_EXIT_COLOR }} /> Early Exit
          </span>
        </div>
      </div>
    </div>
  );
}
