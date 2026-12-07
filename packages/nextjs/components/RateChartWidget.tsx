"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceDot,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ChartBarIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { LoadingText } from "~~/components/ui/LoadingText";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { LIVE_RATE_READ_MS, useLiveRateStream } from "~~/hooks/useLiveRateStream";
import { getChartColors } from "~~/styles/theme";
import { API_BASE, historyBeginstamp } from "~~/utils/apiBase";

export enum ReferenceRateMarket {
  COMPOUND = "COMPOUND USDC Borrow APR",
  AAVE = "AAVE USDC Borrow APR",
  MORPHO = "MORPHO USDC/cbBTC Borrow APR",
  MORPHO_ETH = "MORPHO USDC/ETH Borrow APR",
  SOFR = "Secured Overnight Financing Rate (SOFR)",
  US10YR = "US 10 Year Treasury Rate",
  US30YR = "US 30yr Mortgage Rate",
  ETHENA = "Ethena sUSDe Yield",
  HYPER = "Hyperliquid BTC Funding Rate",
}

// Current Base production market IDs for sample chart data on testnets
// (24H-term market pair from the live Base deploy — one entry per market side).
export const BASE_SAMPLE_MARKETS: { id: string; label: string }[] = [
  { id: "0x42932159dd7d44f1479e47f59f13864a7a28ad94ed3fa25346ef5071fee724f5", label: "24H Buy Fixed (Base)" },
  { id: "0xee9b28f99be506371e4bbec8b06edaff309b55b62c2b13f5339f238d2807b4f1", label: "24H Buy Variable (Base)" },
];

/** Returns true when connected to a testnet / local chain */
const isTestnetChain = (networkId: number | undefined): boolean => {
  if (!networkId) return false;
  return networkId === 31337 || networkId === 1337 || networkId === 11155111;
};

type MarketSide = "buy_fix" | "buy_var";

// "Live" is a sliding window over the most recent stored samples plus the per-second live tail.
type Timeframe = "Live" | "5m" | "1H" | "1D" | "1W" | "1M";
const TIMEFRAMES: readonly Timeframe[] = ["Live", "5m", "1H", "1D", "1W", "1M"];

// Width of the Live window, and how much history it loads so the line enters from the left edge.
const LIVE_WINDOW_MS = 30 * 60 * 1000;
const LIVE_LOOKBACK_MS = 2 * 60 * 60 * 1000;

// The leg the buyer pays — the one the risk premium is added to.
type PremiumLeg = "fixed" | "variable" | null;

// Map a market's rateType (0 = BUY_FIXED, 1 = BUY_FLOATING) onto the API's market_type values.
const sideFromRateType = (rateType?: number): MarketSide | null =>
  rateType === 0 ? "buy_fix" : rateType === 1 ? "buy_var" : null;

// buy_fix = buyer pays fixed / receives variable; buy_var is the inverse.
const payLegFromSide = (side: MarketSide | null): PremiumLeg =>
  side === "buy_fix" ? "fixed" : side === "buy_var" ? "variable" : null;

// Shape of one row in /historical_swap_rates. swap_rate is no longer
// stored — compose it from (base_rate or reference_rate) + risk_premium_rate
// based on the row's market_type ('buy_fix' or 'buy_var'). Rate fields are
// null when the oracle read was invalid at sample time (rates are signed, so
// 0 is a real value, not a missing-data sentinel).
interface HistoricalSwapRateData {
  market_type: "buy_fix" | "buy_var" | null;
  reference_rate: number | null;
  base_rate: number | null;
  risk_premium_rate: number | null;
  tenor: number;
  available_liquidity: string;
  lp_collateral: string;
  timestamp: string;
  market_id: string;
  network: string;
  swap_core_address: string;
}

interface ApiResponse {
  data: HistoricalSwapRateData[];
  network: string;
  market_id: string;
  timeframe: string;
  beginstamp: string;
  count: number;
}

// One plotted point. Rates are percents (4.16 = 4.16%); null means the oracle
// read was invalid at that sample and renders as a gap in the line.
//
// variableRate is always the bare reference rate. fixedRate carries the risk premium in the
// direction the buyer experiences it: added on buy_fix (they pay it), deducted on buy_var (they
// receive the fixed leg net of it). The contract instead attaches the premium to the leg the
// buyer pays — folded into swapRate at open for BUY_FIXED (SwapCore.buySwap), riding the floating
// leg at settlement for BUY_FLOATING (Utils._calculatePayments) — but both legs share notional and
// term, so the spread between the plotted lines is the same either way.
//
// baseFixedRate/baseVariableRate keep the pre-premium quotes so the tooltip can
// show the breakdown; riskPremium is the premium as stored (always ≥ 0 from a
// valid oracle), and premiumLeg names the leg the buyer PAYS — which is what
// decides the premium's sign against the fixed leg (null for legacy rows with
// no resolvable side).
interface RateChartRow {
  timestamp: string;
  /** Epoch ms — the x position on the time axis. */
  t: number;
  date: string;
  variableRate: number | null;
  fixedRate: number | null;
  baseFixedRate: number | null;
  baseVariableRate: number | null;
  riskPremium: number | null;
  premiumLeg: PremiumLeg;
  /** A point on the live tail (eased toward the latest on-chain read), not a stored sample. */
  live?: boolean;
  /** The `live` prop's provisional point, and the last settled point it is drawn from. */
  liveRate?: number | null;
}

// How often the stored history is re-fetched while the chart is open, folding the live tail
// into real samples. Matches the API's finest bucket.
const HISTORY_REFRESH_MS = 5 * 60 * 1000;

// Helper function to determine the appropriate network for API calls
const getNetworkForApi = (targetNetwork: any): string => {
  if (!targetNetwork) return "base";

  const networkId = targetNetwork.id;

  // For localhost, hardhat, or sepolia, use base as fallback
  if (networkId === 31337 || networkId === 1337) {
    return "base";
  }

  // For other networks, try to map them to supported networks
  switch (networkId) {
    case 8453: // Base Mainnet
      return "base";
    case 11155111: // Sepolia
      return "base"; // Use base for sepolia as well
    case 84532: // Base Sepolia
      return "base";
    case 1: // Ethereum Mainnet
      return "mainnet";
    case 137: // Polygon
      return "base"; // Polygon not supported, fallback to base
    case 42161: // Arbitrum
      return "arbitrum";
    case 10: // Optimism
      return "optimism";
    default:
      // Default to base for unknown networks
      return "base";
  }
};

// Helper function to convert timeframe string to API format
const getTimeframeForApi = (timeframe: string): string => {
  switch (timeframe) {
    case "Live":
    case "5m":
      return "5m";
    case "1H":
      return "1h";
    case "1D":
      return "1d";
    case "1W":
      return "1w";
    case "1M":
      return "1mo";
    default:
      return "1h";
  }
};

// Helper function to format dates based on timeframe
const formatDate = (timestamp: string, timeframe: string): string => {
  const date = new Date(timestamp);

  switch (timeframe) {
    case "Live":
    case "5m":
      return date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
    case "1H":
      return date.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit" });
    case "1D":
      return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    case "1W":
      return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    case "1M":
      return date.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
    default:
      return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
};

// Lookback window per UI timeframe, expressed in the API's timeframe name so the
// beginstamp is rounded to the matching cache bucket (see historyBeginstamp).
const getBeginstamp = (timeframe: string, apiTimeframe: string): string => {
  if (timeframe === "Live") return historyBeginstamp(LIVE_LOOKBACK_MS, apiTimeframe);
  let daysBack = 1;

  switch (timeframe) {
    case "5m":
      daysBack = 1; // 1 day for 5m data
      break;
    case "1H":
      daysBack = 7; // 1 week for hourly data
      break;
    case "1D":
      daysBack = 30; // 1 month for daily data
      break;
    case "1W":
      daysBack = 90; // 3 months for weekly data
      break;
    case "1M":
      daysBack = 365; // 1 year for monthly data
      break;
    default:
      daysBack = 7;
  }

  return historyBeginstamp(daysBack * 24 * 60 * 60 * 1000, apiTimeframe);
};

// Decimal fraction -> percent, rounded to 2dp (0.0416 -> 4.16)
const toPercent = (value: number): number => Math.round(value * 10000) / 100;

// null/non-numeric (invalid oracle read) -> null so the line shows a gap.
// 0 and negative rates are genuine values and pass through. Null-check before
// any numeric coercion: Number(null) === 0 would fabricate a 0% point.
const parseRate = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? toPercent(value) : null;

// Percent addition re-rounded to 2dp so 4.16 + 0.50 doesn't drift on the sum.
const addRates = (a: number, b: number): number => Math.round((a + b) * 100) / 100;

// Build one chart row from an API row. The risk premium always rides the FIXED leg: added when
// the buyer pays it (pay-fixed markets), subtracted when they receive it (pay-variable markets).
// The contract attaches it to the leg the buyer pays, but both legs share notional and term, so
// the spread between the plotted lines is unchanged either way — and this leaves the variable
// series as the bare underlying rate. Markets without a premium oracle store a real 0, so a null
// premium means the read was invalid: the fixed leg is then unknown and gaps rather than plotting
// a rate no buyer could trade at. `side` is resolved once per chart.
const buildChartRow = (item: HistoricalSwapRateData, timeframe: string, side: MarketSide | null): RateChartRow => {
  const baseVariableRate = parseRate(item.reference_rate);
  const baseFixedRate = parseRate(item.base_rate);
  const premiumLeg = payLegFromSide(side);
  const riskPremium = premiumLeg === null ? null : parseRate(item.risk_premium_rate);

  // premiumLeg names the leg the BUYER PAYS; the premium is signed against the fixed leg from it.
  const fixedRate = (() => {
    if (premiumLeg === null) return baseFixedRate;
    if (baseFixedRate === null || riskPremium === null) return null;
    return addRates(baseFixedRate, premiumLeg === "fixed" ? riskPremium : -riskPremium);
  })();

  return {
    timestamp: item.timestamp,
    t: Date.parse(item.timestamp),
    date: formatDate(item.timestamp, timeframe),
    variableRate: baseVariableRate,
    fixedRate,
    baseFixedRate,
    baseVariableRate,
    riskPremium,
    premiumLeg,
  };
};

type ChartColors = ReturnType<typeof getChartColors>;

const formatPercent = (value: number): string =>
  new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value) + "%";

const ChartTooltip: React.FC<{
  active?: boolean;
  payload?: any[];
  label?: string;
  colors?: ChartColors;
  variableLabel?: string;
  fixedLabel?: string;
  variableOnly?: boolean;
  liveLabel?: string;
}> = ({
  active,
  payload,
  label,
  colors,
  variableLabel = "Variable Rate",
  fixedLabel = "Fixed Rate",
  variableOnly,
  liveLabel,
}) => {
  if (!active || !payload?.length || !colors) return null;

  const row: RateChartRow | undefined = payload[0]?.payload;
  // The provisional point carries only `liveRate`.
  const provisional = row && row.variableRate === null ? (row.liveRate ?? null) : null;
  if (!row || (row.variableRate === null && row.fixedRate === null && provisional === null)) return null;

  let displayTime = label;
  if (row.timestamp) {
    const date = new Date(row.timestamp);
    displayTime = date.toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  // The premium is added on a pay-fixed market and deducted on a pay-variable one, so the sign
  // follows the leg rather than the stored value. The oracle can't quote a negative premium
  // (Utils reverts E612), but a bad row still reads correctly instead of rendering "+ -0.50%".
  const breakdown = (quote: number | null, leg: Exclude<PremiumLeg, null>): string | null => {
    if (quote === null || row.riskPremium === null) return null;
    const deducts = leg === "variable" ? row.riskPremium >= 0 : row.riskPremium < 0;
    return `${formatPercent(quote)} ${deducts ? "−" : "+"} ${formatPercent(Math.abs(row.riskPremium))} risk premium`;
  };

  const variableEntry = {
    key: "variable",
    label: variableLabel,
    color: colors.variableRate,
    value: row.variableRate,
    note: row.live ? "Live on-chain rate" : "Reference rate",
  };
  const fixedEntry = {
    key: "fixed",
    label: fixedLabel,
    color: colors.fixedRate,
    value: row.fixedRate,
    note: row.live
      ? "Live on-chain rate"
      : ((row.premiumLeg !== null ? breakdown(row.baseFixedRate, row.premiumLeg) : null) ?? "Base rate"),
  };

  // Pay leg first, so the tooltip reads pay-then-receive like the labels do.
  // (An unresolvable side keeps the legacy variable-first order.)
  const provisionalEntry = {
    key: "provisional",
    label: liveLabel ?? variableLabel,
    color: colors.variableRate,
    value: provisional,
    note: "Not settled yet",
  };
  const entries = variableOnly
    ? [variableEntry, provisionalEntry]
    : row.premiumLeg === "fixed"
      ? [fixedEntry, variableEntry]
      : [variableEntry, fixedEntry];

  return (
    <div className="rate-chart__tooltip rate-chart__tooltip--aurora">
      <p className="rate-chart__tooltip-time">{displayTime}</p>
      {entries.map(entry =>
        entry.value === null ? null : (
          <React.Fragment key={entry.key}>
            <p className="rate-chart__tooltip-entry" style={{ color: entry.color }}>
              {entry.label}: <span className="rate-chart__tooltip-value">{formatPercent(entry.value)}</span>
            </p>
            <p className="rate-chart__tooltip-note">{entry.note}</p>
          </React.Fragment>
        ),
      )}
    </div>
  );
};

const ThemedYAxisTick: React.FC<{ x?: number; y?: number; payload?: any }> = ({ x, y, payload }) => {
  const value = payload?.value;
  const formattedValue = value != null && !isNaN(value) ? formatPercent(value) : "";

  return (
    <g transform={`translate(${x},${y})`}>
      <text
        x={0}
        y={0}
        dy={16}
        textAnchor="middle"
        fill="currentColor"
        className="rate-chart__tick rate-chart__tick--aurora"
      >
        {formattedValue}
      </text>
    </g>
  );
};

const ThemedXAxisTick: React.FC<{ x?: number; y?: number; payload?: any; format?: (value: any) => string }> = ({
  x,
  y,
  payload,
  format,
}) => (
  <g transform={`translate(${x},${y})`}>
    <text
      x={0}
      y={0}
      dy={16}
      textAnchor="middle"
      fill="currentColor"
      className="rate-chart__tick rate-chart__tick--aurora"
    >
      {format ? format(payload.value) : payload.value}
    </text>
  </g>
);

// Head of the live tail: a steady dot with a soft ping behind it (the ping is motion-safe only).
const LiveHeadDot: React.FC<{ cx?: number; cy?: number; color: string }> = ({ cx, cy, color }) =>
  cx == null || cy == null ? null : (
    <g pointerEvents="none">
      <circle
        cx={cx}
        cy={cy}
        r={4}
        fill={color}
        opacity={0.5}
        className="motion-safe:animate-ping [transform-box:fill-box] [transform-origin:center]"
      />
      <circle cx={cx} cy={cy} r={3.5} fill={color} />
    </g>
  );

export const RateChart: React.FC<{
  timeframe: Timeframe;
  /** The market whose API rate history to plot; ignored when `points` is given. */
  marketId?: string;
  sampleMarketId?: string;
  rateType?: number;
  /** Plot only the market's variable (reference) rate, under this label. */
  variableOnly?: string;
  /** Plot height in px. */
  height?: number;
  /** A rate (in %) to mark with a dotted horizontal line, labelled `label`. */
  reference?: { rate: number; label: string };
  /** Plot these variable-rate points (unix ms, rate in %) instead of fetching history; needs `variableOnly`. */
  points?: { t: number; rate: number }[];
  /** A provisional point after the last one (given or fetched), drawn dashed with a dot, labelled `label`. */
  live?: { t: number; rate: number; label: string };
  /** The chain the market lives on, when it isn't the app's network (the order book's Base books). */
  chainId?: number;
}> = ({
  timeframe,
  marketId,
  sampleMarketId,
  rateType,
  variableOnly,
  height = 280,
  reference,
  points,
  live,
  chainId,
}) => {
  const [fetched, setData] = useState<RateChartRow[]>([]);
  // Market side the plotted rows were built with (rows' own market_type, or the
  // rateType prop for legacy rows). Held in state so the labels and the plotted
  // premium can never disagree about which leg the buyer pays.
  const [side, setSide] = useState<MarketSide | null>(() => sideFromRateType(rateType));
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the error state's "Try again" to re-run the fetch effect.
  const [reloadKey, setReloadKey] = useState(0);
  const { targetNetwork } = useTargetNetwork();
  const targetNetworkId = chainId ?? targetNetwork?.id;

  const colors = getChartColors("aurora");

  // Label the legs by what the BUYER does in this market: buy_fix = buyer pays
  // fixed / receives variable; buy_var = the inverse. An unresolvable side
  // keeps the neutral labels. The pay leg is quoted all-in (rate + risk
  // premium), so it's the rate the buyer actually pays.
  const payLeg = payLegFromSide(side);
  const fixedLabel =
    payLeg === "fixed" ? "Pay Fixed Rate" : payLeg === "variable" ? "Receive Fixed Rate" : "Fixed Rate";
  const variableLabel =
    variableOnly ??
    (payLeg === "variable" ? "Pay Variable Rate" : payLeg === "fixed" ? "Receive Variable Rate" : "Variable Rate");

  const fromPoints = points !== undefined;
  useEffect(() => {
    if (fromPoints) return;
    let cancelled = false;

    // A silent load is the periodic refresh: it swaps the rows in place and keeps what's on
    // screen if it fails, so the open chart never flashes a spinner or an error.
    const fetchData = async (silent = false) => {
      if (!silent) {
        setIsLoading(true);
        setError(null);
      }

      try {
        // Determine the appropriate network for API calls
        const apiNetwork = getNetworkForApi({ id: targetNetworkId });
        const apiTimeframe = getTimeframeForApi(timeframe);
        const beginstamp = getBeginstamp(timeframe, apiTimeframe);

        // Use sample market ID when on testnet, otherwise use current market
        const chartMarketId = sampleMarketId || marketId || "";

        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", chartMarketId);
        url.searchParams.append("beginstamp", beginstamp);
        url.searchParams.append("network", apiNetwork);
        url.searchParams.append("timeframe", apiTimeframe);

        const finalResponse = await fetch(url.toString(), {
          method: "GET",
          headers: {
            "Content-Type": "application/json",
          },
        });

        // The API answers 404 when the market has no rows yet: the chart's empty state, not a failure.
        if (finalResponse.status === 404) {
          if (!cancelled && !silent) setData([]);
          return;
        }
        if (!finalResponse.ok) {
          throw new Error(`HTTP error! status: ${finalResponse.status}`);
        }

        const apiData: ApiResponse = await finalResponse.json();
        if (cancelled) return;

        if (apiData.data && apiData.data.length > 0) {
          // Resolve the market side once per chart: prefer the rows' own
          // market_type; legacy rows carry null, so fall back to the market's
          // rateType prop. A single side keeps the fixed-leg math consistent.
          const chartSide = apiData.data.find(item => item.market_type)?.market_type ?? sideFromRateType(rateType);
          setSide(chartSide);
          // A row with an unparseable timestamp has no x position on the time axis; drop it
          // rather than hand recharts a NaN domain.
          setData(
            apiData.data.map(item => buildChartRow(item, timeframe, chartSide)).filter(row => Number.isFinite(row.t)),
          );
        } else if (!silent) {
          setData([]);
        }
      } catch (err) {
        if (cancelled || silent) return;
        console.error("Error fetching swap rates:", err);
        setError(err instanceof Error ? err.message : "An error occurred while fetching data");
      } finally {
        if (!cancelled && !silent) setIsLoading(false);
      }
    };

    fetchData();
    const refresh = setInterval(() => {
      if (document.visibilityState === "visible") fetchData(true);
    }, HISTORY_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(refresh);
    };
    // Keyed on the chain id, not the network object: a new object for the same chain must not
    // re-run the fetch (and its refresh timer) — that would be a request per render.
  }, [timeframe, targetNetworkId, marketId, sampleMarketId, rateType, reloadKey, fromPoints]);

  // Given points stand in for the fetched history; either way the provisional `live` point follows it.
  const data = useMemo<RateChartRow[]>(() => {
    const row = (t: number, rate: number | null, liveRate?: number): RateChartRow => {
      const timestamp = new Date(t).toISOString();
      return {
        timestamp,
        t,
        date: formatDate(timestamp, timeframe),
        variableRate: rate,
        fixedRate: null,
        baseFixedRate: null,
        baseVariableRate: rate,
        riskPremium: null,
        premiumLeg: null,
        ...(liveRate === undefined ? {} : { liveRate }),
      };
    };
    const rows = points ? points.map(p => row(p.t, Math.round(p.rate * 100) / 100)) : fetched;
    if (!live || rows.length === 0) return rows;
    // The dashed segment starts at the last point: a copy of it, so the fetched rows aren't changed.
    const last = rows[rows.length - 1];
    return [
      ...rows.slice(0, -1),
      { ...last, liveRate: last.variableRate ?? undefined },
      row(live.t, null, Math.round(live.rate * 100) / 100),
    ];
  }, [points, live, fetched, timeframe]);

  // Live tail: real markets only (testnet sample data belongs to a different market), and not on
  // the variable-only charts, which plot points of their own.
  const liveEnabled =
    !fromPoints && !variableOnly && !!marketId && !sampleMarketId && !isLoading && !error && data.length > 0;
  const seed = useMemo(() => {
    for (let i = data.length - 1; i >= 0; i--) {
      const row = data[i];
      if (row.fixedRate !== null || row.variableRate !== null) {
        return { t: row.t, fixedRate: row.fixedRate, variableRate: row.variableRate };
      }
    }
    return null;
  }, [data]);
  const { samples } = useLiveRateStream({
    marketId: marketId ?? "",
    enabled: liveEnabled,
    buyerPaysFixed: payLeg === null ? null : payLeg === "fixed",
    seed,
  });
  // Live only while the newest sample carries a rate: a gap sample (reads down) ends the head.
  const lastSample = samples[samples.length - 1];
  const isLive = liveEnabled && !!lastSample && (lastSample.fixedRate !== null || lastSample.variableRate !== null);

  // Each sample becomes a row once: samples are immutable and keep their identity across ticks,
  // so this cache turns the per-second rebuild into one new row instead of up to MAX_SAMPLES.
  // Rows of dropped samples are collected along with them.
  const liveRowCache = useRef(new WeakMap<object, RateChartRow>());
  const allRows = useMemo<RateChartRow[]>(() => {
    if (!liveEnabled || samples.length === 0) return data;
    const cache = liveRowCache.current;
    const liveRows = samples.map(sample => {
      let row = cache.get(sample);
      if (!row || row.premiumLeg !== payLeg) {
        row = {
          timestamp: new Date(sample.t).toISOString(),
          t: sample.t,
          // Only the categorical label used this; the time axis and tooltip format from t/timestamp.
          date: "",
          variableRate: sample.variableRate,
          fixedRate: sample.fixedRate,
          baseFixedRate: null,
          baseVariableRate: sample.variableRate,
          riskPremium: null,
          premiumLeg: payLeg,
          live: true,
        };
        cache.set(sample, row);
      }
      return row;
    });
    return [...data, ...liveRows];
  }, [data, samples, liveEnabled, payLeg]);

  // The Live view slides: it shows the last LIVE_WINDOW_MS ending at the newest point, plus the
  // one row before the window so the line enters from the left edge instead of starting mid-chart.
  const liveWindowEnd = timeframe === "Live" ? allRows[allRows.length - 1]?.t : undefined;
  const chartData = useMemo(() => {
    if (liveWindowEnd === undefined) return allRows;
    const start = liveWindowEnd - LIVE_WINDOW_MS;
    const first = allRows.findIndex(row => row.t >= start);
    return first <= 0 ? allRows : allRows.slice(first - 1);
  }, [allRows, liveWindowEnd]);

  const head = isLive ? chartData[chartData.length - 1] : undefined;

  if (isLoading && !fromPoints) {
    return (
      <div className="w-full h-64 flex items-center justify-center">
        <div className="text-center">
          <div className="loading loading-spinner loading-md text-primary"></div>
          <p className="mt-2 text-base-content/70">Loading rate data...</p>
        </div>
      </div>
    );
  }

  if (error && !fromPoints) {
    return (
      <div className="w-full h-64 flex items-center justify-center">
        <div className="text-center">
          <div className="text-error text-xl mb-2 max-lg:hidden">⚠️</div>
          <span className="mx-auto mb-3 grid size-14 place-items-center rounded-2xl bg-primary/10 lg:hidden">
            <ExclamationTriangleIcon className="size-7 text-warning" aria-hidden="true" />
          </span>
          <p className="text-error mb-2 max-lg:hidden">Failed to load data</p>
          <p className="text-base-content/70 text-sm max-lg:hidden">{error}</p>
          {/* Phones: say what failed in plain words and offer a retry instead of the raw transport error. */}
          <p className="text-[17px] font-semibold text-base-content lg:hidden">Couldn&apos;t load rate history</p>
          <p className="mt-1 text-[15px] text-base-content/60 lg:hidden">Check your connection and try again.</p>
          <button
            type="button"
            className="btn btn-primary btn-sm mt-4 min-h-11! px-6! lg:hidden"
            onClick={() => setReloadKey(k => k + 1)}
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  // Check if we have enough plottable points for a meaningful chart — rows
  // whose rates were all invalid (null) don't count.
  const plottableCount = data.filter(
    row => row.variableRate !== null || (!variableOnly && row.fixedRate !== null),
  ).length;
  if (plottableCount < 2) {
    return (
      <div className="w-full h-64 flex items-center justify-center">
        <div className="text-center">
          <div className="text-warning text-xl mb-2 max-lg:hidden">📊</div>
          <span className="mx-auto mb-3 grid size-14 place-items-center rounded-2xl bg-primary/10 text-primary lg:hidden">
            <ChartBarIcon className="size-7" aria-hidden="true" />
          </span>
          <p className="text-warning mb-2">Insufficient data</p>
          <p className="text-base-content/70 text-sm">
            {timeframe === "5m"
              ? "5-minute data requires more granular data points. Try a longer timeframe."
              : "Not enough data points available for this timeframe."}
          </p>
        </div>
      </div>
    );
  }

  // Only call out the premium when the market actually charges one — markets
  // with no premium oracle report a real 0 and the pay leg is just the raw rate.
  const hasRiskPremium = !variableOnly && data.some(row => row.riskPremium !== null && row.riskPremium !== 0);

  // Pay leg first, mirroring the tooltip order.
  const variableLegend = { key: "variable", label: variableLabel, color: colors.variableRate };
  const fixedLegend = { key: "fixed", label: fixedLabel, color: colors.fixedRate };
  const legendItems = variableOnly
    ? [variableLegend]
    : payLeg === "fixed"
      ? [fixedLegend, variableLegend]
      : [variableLegend, fixedLegend];

  return (
    <div className="rate-chart rate-chart--aurora">
      <ResponsiveContainer width="100%" height={height}>
        <LineChart
          data={chartData}
          margin={{
            top: 20,
            right: 30,
            left: 20,
            bottom: 40,
          }}
        >
          <CartesianGrid strokeDasharray="3 3" stroke="rgba(255, 255, 255, 0.06)" vertical={false} />

          {/* A time axis, so the live tail's per-second points take their true width. */}
          <XAxis
            dataKey="t"
            type="number"
            scale="time"
            domain={
              liveWindowEnd !== undefined ? [liveWindowEnd - LIVE_WINDOW_MS, liveWindowEnd] : ["dataMin", "dataMax"]
            }
            allowDataOverflow={liveWindowEnd !== undefined}
            axisLine={false}
            tickLine={false}
            tick={<ThemedXAxisTick format={(t: number) => formatDate(new Date(t).toISOString(), timeframe)} />}
            interval="preserveStartEnd"
            tickMargin={10}
            minTickGap={timeframe === "5m" || timeframe === "Live" ? 80 : 50}
          />

          <YAxis
            axisLine={false}
            tickLine={false}
            tick={<ThemedYAxisTick />}
            tickMargin={10}
            // Auto-fit the data (including negative values).
            // Live pads tightly so per-second movement is visible; the history views keep ±0.5.
            domain={[
              (dataMin: number) => {
                const pad = timeframe === "Live" ? 0.1 : 0.5;
                return dataMin < 0 ? dataMin - pad : Math.max(0, dataMin - pad);
              },
              (dataMax: number) => dataMax + (timeframe === "Live" ? 0.1 : 0.5),
            ]}
          />

          <Tooltip
            content={
              <ChartTooltip
                colors={colors}
                variableLabel={variableLabel}
                fixedLabel={fixedLabel}
                variableOnly={!!variableOnly}
                liveLabel={live?.label}
              />
            }
          />

          <Line
            type="monotone"
            dataKey="variableRate"
            name={variableLabel}
            stroke={colors.variableRate}
            strokeWidth={2}
            dot={false}
            // The live tail re-renders every second; replaying the draw-in each time would strobe.
            isAnimationActive={false}
            activeDot={{ r: 4, stroke: colors.variableRate, strokeWidth: 2, fill: colors.variableRate }}
            connectNulls={false}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {live && (
            <Line
              type="monotone"
              dataKey="liveRate"
              name={live.label}
              stroke={colors.variableRate}
              strokeWidth={2}
              strokeDasharray="4 4"
              dot={({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) =>
                index === chartData.length - 1 && cx !== undefined && cy !== undefined ? (
                  <circle key="live" cx={cx} cy={cy} r={4} fill={colors.variableRate} />
                ) : (
                  <g key={index} />
                )
              }
              activeDot={false}
              connectNulls={false}
              isAnimationActive={false}
            />
          )}
          {reference && (
            // extendDomain keeps the line on the plot when the rate sits outside the data's range.
            <ReferenceLine
              y={reference.rate}
              stroke={colors.referenceLine}
              strokeDasharray="4 4"
              ifOverflow="extendDomain"
              label={{
                value: `${reference.label} ${reference.rate.toFixed(3)}%`,
                position: "insideTopRight",
                // A CSS fill outranks the SVG attribute, and base-content flips with the theme.
                className: "fill-base-content",
                fontSize: 13,
              }}
            />
          )}
          {!variableOnly && (
            <Line
              type="monotone"
              dataKey="fixedRate"
              name={fixedLabel}
              stroke={colors.fixedRate}
              strokeWidth={2}
              dot={false}
              // The live tail re-renders every second; replaying the draw-in each time would strobe.
              isAnimationActive={false}
              activeDot={{ r: 4, stroke: colors.fixedRate, strokeWidth: 2, fill: colors.fixedRate }}
              connectNulls={false}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          {head?.variableRate != null && (
            <ReferenceDot
              x={head.t}
              y={head.variableRate}
              ifOverflow="hidden"
              shape={(props: any) => <LiveHeadDot cx={props.cx} cy={props.cy} color={colors.variableRate} />}
            />
          )}
          {head?.fixedRate != null && (
            <ReferenceDot
              x={head.t}
              y={head.fixedRate}
              ifOverflow="hidden"
              shape={(props: any) => <LiveHeadDot cx={props.cx} cy={props.cy} color={colors.fixedRate} />}
            />
          )}
        </LineChart>
      </ResponsiveContainer>

      <div className="rate-chart__legend rate-chart__legend--aurora">
        {isLive && (
          <span
            className="tooltip tooltip-top"
            data-tip={`Moves every second toward the on-chain rate, re-read every ${LIVE_RATE_READ_MS / 1000}s. Between reads the motion is interpolated.`}
          >
            <span className="badge badge-sm badge-outline badge-success gap-1.5">
              <span className="size-1.5 rounded-full bg-success motion-safe:animate-pulse" aria-hidden="true" />
              Live
            </span>
          </span>
        )}
        {legendItems.map(item => (
          <div className="rate-chart__legend-item" key={item.key}>
            <div className="rate-chart__legend-swatch" style={{ backgroundColor: item.color }}></div>
            <span className="rate-chart__legend-label">{item.label}</span>
          </div>
        ))}
      </div>
      {hasRiskPremium && (
        <p className="rate-chart__legend-note">
          {fixedLabel} {payLeg === "variable" ? "is net of" : "includes"} the market&apos;s risk premium. Hover a point
          for the breakdown.
        </p>
      )}
    </div>
  );
};

// Keeps a chart failure inside the card: without it, a render error in the chart (bad data, a
// recharts edge case) would take the whole market page down to the route error screen.
class ChartErrorBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="w-full h-64 flex items-center justify-center">
        <div className="text-center">
          <p className="text-base-content/70 mb-3">The rate chart hit a problem.</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => this.setState({ failed: false })}>
            Reload chart
          </button>
        </div>
      </div>
    );
  }
}

// Rate Chart Widget Component
const RateChartWidget: React.FC<{
  marketId: string;
  marketDescription?: string;
  /** Market side: 0 = BUY_FIXED, 1 = BUY_FLOATING. Fallback for legacy rows with market_type = null. */
  rateType?: number;
}> = ({ marketId, marketDescription, rateType }) => {
  const [timeframe, setTimeframe] = useState<Timeframe>("1H");
  const { targetNetwork } = useTargetNetwork();
  const showSampleSwitch = isTestnetChain(targetNetwork?.id);
  const [sampleMarketId, setSampleMarketId] = useState<string>(showSampleSwitch ? BASE_SAMPLE_MARKETS[0].id : "");

  const handleTimeframeChange = (newTimeframe: Timeframe) => {
    setTimeframe(newTimeframe);
  };

  return (
    <div className="rate-chart-widget rate-chart-widget--aurora card">
      <div className="card-body">
        {/* Tablets put this card in a half-width column beside the order form, so the header stacks
            there as it does on phones instead of squeezing the title beside the timeframes. */}
        <div className="rate-chart-widget__header md:max-lg:flex-col! md:max-lg:items-start!">
          <div className="min-w-0">
            <h3 className="rate-chart-widget__title">Rate History</h3>
            <p className="rate-chart-widget__subtitle">
              {marketDescription === "Loading..." ? (
                <LoadingText className="w-40" />
              ) : (
                marketDescription || `Market: ${marketId}`
              )}
            </p>
          </div>
          <div className="rate-chart-widget__timeframes" role="group" aria-label="Chart timeframe">
            {TIMEFRAMES.map(tf => (
              <button
                key={tf}
                type="button"
                aria-pressed={timeframe === tf}
                className={`rate-chart-widget__tf-btn ${timeframe === tf ? "rate-chart-widget__tf-btn--active" : ""}`}
                onClick={() => handleTimeframeChange(tf)}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        {/* Sample data source selector for testnets */}
        {showSampleSwitch && (
          <div className="flex items-center gap-3 mb-4 p-2 bg-base-200 rounded text-sm">
            <span className="badge badge-warning badge-sm shrink-0">TESTNET</span>
            <label className="text-base-content/60 shrink-0">Sample data:</label>
            <select
              className="select select-bordered select-sm flex-1 min-w-0"
              value={sampleMarketId}
              onChange={e => setSampleMarketId(e.target.value)}
            >
              {BASE_SAMPLE_MARKETS.map(m => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Chart Area */}
        <div className="w-full">
          {/* Keyed so switching timeframe or market also clears a failed chart. */}
          <ChartErrorBoundary key={`${marketId}-${timeframe}`}>
            <RateChart
              timeframe={timeframe}
              marketId={marketId}
              sampleMarketId={showSampleSwitch ? sampleMarketId : undefined}
              rateType={rateType}
            />
          </ChartErrorBoundary>
        </div>
      </div>
    </div>
  );
};

export default RateChartWidget;
