"use client";

import { ReactNode, useEffect, useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { erc20Abi } from "viem";
import { usePublicClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useAllowlistedProtocolMetrics, useOrderBookMetrics, useTokenPricesUsd } from "~~/hooks/useIndexer";
import {
  type DailyChartPoint,
  type MonthChange,
  type MonthlyKpis,
  type ProductKpis,
  dailyChartPoints,
  monthlyKpis,
  percentChange,
  pointsChange,
  takeRate,
} from "~~/utils/protocolKpis";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { getWhitelistedTokens } from "~~/utils/tokenWhitelist";

const CHAINS = [
  { label: "All Chains", value: "" },
  { label: "Mainnet", value: "mainnet" },
  { label: "Base", value: "base" },
  { label: "Sepolia", value: "sepolia" },
];

/** Known token names by lowercase address. */
const KNOWN_TOKENS: Record<string, string> = {
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC",
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "USDC",
  "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238": "USDC",
  "0xdac17f958d2ee523a2206206994597c13d831ec7": "USDT",
  "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2": "USDT",
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": "WETH",
  "0x4200000000000000000000000000000000000006": "WETH",
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": "cbBTC", // same address on mainnet + base
};

/** Readable labels for chart tooltip series names. */
const TOOLTIP_LABELS: Partial<Record<keyof DailyChartPoint, string>> = {
  swapOpenInterestUsd: "Swaps",
  bookOpenInterestUsd: "Order Books",
  swapWeightedUsd: "Swaps",
  bookWeightedUsd: "Order Books",
  swapFeesUsd: "Swap Fees (protocol share)",
  creationFeesUsd: "Market Creation Fees",
  bookRevenueUsd: "Order Book Fees",
  protocolRevenueUsd: "Protocol Revenue",
  uniqueUsers: "Users",
};

// Chart colors. DaisyUI 5 exposes whole colors under `--color-*`; the v4
// `--p` / `--bc` / `--b2` / `--su` / `--wa` / `--er` / `--in` HSL triples this
// page interpolated no longer exist, so every `hsl(var(--x))` parsed as an
// invalid color and SVG fell back to the property's initial value (stroke
// `none`, fill black). Alpha comes from color-mix, not an `/ x` suffix.
const FAINT_GRID = "color-mix(in srgb, var(--color-base-content) 10%, transparent)";
const FAINT_TICK = "color-mix(in srgb, var(--color-base-content) 50%, transparent)";
const FAINT_BORDER = "color-mix(in srgb, var(--color-base-content) 15%, transparent)";
const MUTED_TEXT = "color-mix(in srgb, var(--color-base-content) 70%, transparent)";

/** Format a bigint token amount as a human-readable string. */
function formatAmount(value: bigint, decimals = 6): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = abs % divisor;
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "");
  const formatted = fracStr ? `${whole.toLocaleString()}.${fracStr}` : whole.toLocaleString();
  return negative ? `-${formatted}` : formatted;
}

function StatCard({ title, value, sub, tooltip }: { title: string; value: string; sub?: string; tooltip?: string }) {
  return (
    <div className="stat bg-base-200 p-4">
      <div className="stat-title text-xs uppercase tracking-wider flex items-center gap-1">
        {title}
        {tooltip && (
          <span className="tooltip tooltip-bottom cursor-help text-base-content/50" data-tip={tooltip}>
            ⓘ
          </span>
        )}
      </div>
      <div className="stat-value text-xl font-mono">{value}</div>
      {sub && <div className="stat-desc">{sub}</div>}
    </div>
  );
}

function MetricsChart({
  data,
  dataKey,
  title,
  color = "var(--color-primary)",
  formatter,
  action,
  unavailable,
}: {
  data: DailyChartPoint[];
  dataKey: keyof DailyChartPoint | (keyof DailyChartPoint)[];
  title: string;
  color?: string | string[];
  formatter?: (v: number) => string;
  action?: ReactNode;
  /** Renders instead of the series when the values cannot be trusted — a partial
   *  history is more misleading than none, since the gap reads as a real zero. */
  unavailable?: string;
}) {
  const keys = Array.isArray(dataKey) ? dataKey : [dataKey];
  const colors = Array.isArray(color) ? color : [color];
  const fmt = formatter ?? ((v: number) => v.toLocaleString(undefined, { maximumFractionDigits: 2 }));

  return (
    <div className="card bg-base-200 p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="font-mono text-xs uppercase tracking-wider text-base-content/60">{title}</h3>
        {action}
      </div>
      {unavailable ? (
        <div className="flex items-center justify-center h-[200px] text-base-content/40 text-sm text-center px-4">
          {unavailable}
        </div>
      ) : data.length === 0 ? (
        <div className="flex items-center justify-center h-[200px] text-base-content/40 text-sm">No data yet</div>
      ) : (
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} />
            <XAxis dataKey="date" tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} />
            <YAxis tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} width={60} tickFormatter={fmt} />
            <Tooltip
              contentStyle={{
                backgroundColor: "var(--color-base-200)",
                border: `1px solid ${FAINT_BORDER}`,
                fontSize: 12,
                borderRadius: 0,
              }}
              labelStyle={{ color: MUTED_TEXT }}
              formatter={(value: number, name: string) => [fmt(value), TOOLTIP_LABELS[name as keyof DailyChartPoint]]}
            />
            {keys.length > 1 && (
              <Legend
                iconSize={10}
                wrapperStyle={{ fontSize: 11 }}
                formatter={(name: keyof DailyChartPoint) => (
                  <span className="text-base-content/70">{TOOLTIP_LABELS[name]}</span>
                )}
              />
            )}
            {keys.map((k, i) => (
              <Area
                key={k}
                type="monotone"
                dataKey={k}
                stroke={colors[i % colors.length]}
                fill={colors[i % colors.length]}
                fillOpacity={0.15}
                strokeWidth={1.5}
                stackId={keys.length > 1 ? "stack" : undefined}
              />
            ))}
          </AreaChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

/** Format a USD number as a human-readable string. */
function formatUsd(value: number): string {
  if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `$${(value / 1_000).toFixed(2)}K`;
  return `$${value.toFixed(2)}`;
}

function MonthlyBarChart({
  data,
  metric,
  title,
  unavailable,
}: {
  data: MonthlyKpis[];
  metric: (kpis: ProductKpis) => number;
  title: string;
  /** Renders instead of the bars when a product's share of them cannot be valued. */
  unavailable?: string;
}) {
  const rows = data.map(month => ({
    label: month.label,
    toDate: month.toDate,
    swaps: metric(month.swaps),
    books: metric(month.books),
  }));
  return (
    <div className="card bg-base-200 p-4">
      <h3 className="font-mono text-xs uppercase tracking-wider text-base-content/60 mb-3">{title}</h3>
      {unavailable ? (
        <div className="flex items-center justify-center h-[220px] text-base-content/40 text-sm text-center px-4">
          {unavailable}
        </div>
      ) : (
        <ResponsiveContainer width="100%" height={220}>
          <BarChart data={rows} margin={{ top: 4, right: 4, bottom: 0, left: 4 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={FAINT_GRID} vertical={false} />
            <XAxis dataKey="label" tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} />
            <YAxis tick={{ fontSize: 10, fill: FAINT_TICK }} tickLine={false} width={60} tickFormatter={formatUsd} />
            <Tooltip
              cursor={{ fill: FAINT_GRID }}
              contentStyle={{
                backgroundColor: "var(--color-base-200)",
                border: `1px solid ${FAINT_BORDER}`,
                fontSize: 12,
                borderRadius: 0,
              }}
              labelStyle={{ color: MUTED_TEXT }}
              labelFormatter={(label, payload) => (payload?.[0]?.payload?.toDate ? `${label} (to date)` : label)}
              formatter={(value: number, name: string) => [formatUsd(value), name]}
            />
            <Legend
              iconSize={10}
              wrapperStyle={{ fontSize: 11 }}
              formatter={(name: string) => <span className="text-base-content/70">{name}</span>}
            />
            <Bar
              dataKey="swaps"
              name="Swaps"
              stackId="product"
              fill="var(--color-primary)"
              stroke="var(--color-base-200)"
              strokeWidth={2}
              maxBarSize={48}
            />
            <Bar
              dataKey="books"
              name="Order Books"
              stackId="product"
              fill="var(--color-secondary)"
              stroke="var(--color-base-200)"
              strokeWidth={2}
              maxBarSize={48}
            />
          </BarChart>
        </ResponsiveContainer>
      )}
    </div>
  );
}

const formatRatio = (value: number | null, digits: number) =>
  value === null ? "—" : `${(value * 100).toFixed(digits)}%`;

/** A rise is good news. A fall is only bad news once the month is final: one still running has yet to catch up. */
const changeColor = ({ direction }: MonthChange, toDate: boolean) => {
  if (direction === "up") return "text-success";
  if (direction === "flat") return "text-base-content/50";
  return toDate ? "text-base-content" : "text-error";
};

type KpiCell = { text: string; change: MonthChange | null };

/**
 * One month's KPIs by product, each with its change on the month before. A figure that cannot be valued, or a product
 * with nothing in scope, shows "—" and no change.
 */
function KpiTable({
  month,
  previous,
  swapsPriced,
  booksLoaded,
  booksInScope,
  booksPriced,
}: {
  month: MonthlyKpis;
  previous: MonthlyKpis | undefined;
  swapsPriced: boolean;
  booksLoaded: boolean;
  booksInScope: boolean;
  booksPriced: boolean;
}) {
  const { swaps, books, total } = month;
  const before = { swaps: previous?.swaps, books: previous?.books, total: previous?.total };
  const bookShown = booksInScope && booksPriced;
  const bookCounted = !booksInScope || booksPriced;
  const bookTraders = booksLoaded && booksInScope;
  const NOT_SHOWN: KpiCell = { text: "—", change: null };
  const usd = (value: number, prior: number | undefined, available: boolean): KpiCell =>
    available ? { text: formatUsd(value), change: percentChange(value, prior) } : NOT_SHOWN;
  const ratio = (value: number | null, prior: number | null | undefined, available: boolean, digits = 2): KpiCell =>
    available ? { text: formatRatio(value, digits), change: pointsChange(value, prior, digits) } : NOT_SHOWN;
  const count = (value: number, prior: number | undefined, available = true): KpiCell =>
    available ? { text: value.toLocaleString(), change: percentChange(value, prior) } : NOT_SHOWN;
  const priorTakeRate = (kpis: ProductKpis | undefined) => (kpis ? takeRate(kpis) : undefined);

  const rows: { label: string; tooltip: string; cells: [KpiCell, KpiCell, KpiCell] }[] = [
    {
      label: "Revenue",
      tooltip:
        "What the protocol keeps from trading, excluding market creation fees. Swaps: its share of upfront swap fees. Order books: taker fees net of maker rebates",
      cells: [
        usd(swaps.revenueUsd, before.swaps?.revenueUsd, swapsPriced),
        usd(books.revenueUsd, before.books?.revenueUsd, bookShown),
        usd(total.revenueUsd, before.total?.revenueUsd, swapsPriced && bookCounted),
      ],
    },
    {
      label: "Notional Volume",
      tooltip: "Notional of swaps opened and order book fills in the month",
      cells: [
        usd(swaps.notionalUsd, before.swaps?.notionalUsd, true),
        usd(books.notionalUsd, before.books?.notionalUsd, bookShown),
        usd(total.notionalUsd, before.total?.notionalUsd, bookCounted),
      ],
    },
    {
      label: "Tenor-Weighted Volume",
      tooltip: "Notional × term ÷ 365 days. A fill's term is what remains of its series when it fills",
      cells: [
        usd(swaps.weightedUsd, before.swaps?.weightedUsd, true),
        usd(books.weightedUsd, before.books?.weightedUsd, bookShown),
        usd(total.weightedUsd, before.total?.weightedUsd, bookCounted),
      ],
    },
    {
      label: "Average Open Interest",
      tooltip:
        "Time-weighted across the month, to date for the current one. Each position counts once, at the current price",
      cells: [
        usd(swaps.averageOpenInterestUsd, before.swaps?.averageOpenInterestUsd, swapsPriced),
        usd(books.averageOpenInterestUsd, before.books?.averageOpenInterestUsd, bookShown),
        usd(total.averageOpenInterestUsd, before.total?.averageOpenInterestUsd, swapsPriced && bookCounted),
      ],
    },
    {
      label: "Take Rate",
      tooltip: "Revenue ÷ tenor-weighted volume",
      cells: [
        ratio(takeRate(swaps), priorTakeRate(before.swaps), swapsPriced, 3),
        ratio(takeRate(books), priorTakeRate(before.books), bookShown, 3),
        ratio(takeRate(total), priorTakeRate(before.total), swapsPriced && bookCounted, 3),
      ],
    },
    {
      label: "Unique Traders",
      tooltip:
        "Swap buyers, order book takers and order book makers, excluding the market-making bot. LPs are not traders. A wallet counts once in each column, across chains",
      cells: [
        count(swaps.traders, before.swaps?.traders),
        count(books.traders, before.books?.traders, bookTraders),
        count(total.traders, before.total?.traders, booksLoaded),
      ],
    },
    {
      label: "New Traders",
      tooltip: "Traders whose first trade in that column, within the chain filter, was this month",
      cells: [
        count(swaps.newTraders, before.swaps?.newTraders),
        count(books.newTraders, before.books?.newTraders, bookTraders),
        count(total.newTraders, before.total?.newTraders, booksLoaded),
      ],
    },
    {
      label: "Returning Traders",
      tooltip: "Traders this month who first traded in an earlier month",
      cells: [
        count(swaps.returningTraders, before.swaps?.returningTraders),
        count(books.returningTraders, before.books?.returningTraders, bookTraders),
        count(total.returningTraders, before.total?.returningTraders, booksLoaded),
      ],
    },
    {
      label: "Top 5 Trader Share",
      tooltip:
        "The five largest traders' share of notional. On a fill between two traders, each is credited with its notional",
      cells: [
        ratio(swaps.topFiveShare, before.swaps?.topFiveShare, swapsPriced, 1),
        ratio(books.topFiveShare, before.books?.topFiveShare, bookShown, 1),
        ratio(total.topFiveShare, before.total?.topFiveShare, swapsPriced && bookCounted, 1),
      ],
    },
    {
      label: "Bot-Made Share",
      tooltip: "Share of order book notional where the market-making bot was the maker",
      cells: [NOT_SHOWN, ratio(month.botMadeShare, previous?.botMadeShare, bookShown, 1), NOT_SHOWN],
    },
  ];

  return (
    <div className="overflow-x-auto md:overflow-visible">
      {previous && (
        <p className="text-base-content/40 text-xs mb-2">
          Change on {previous.label}, the full month{month.toDate && ", against this month to date"}. Ratios change in
          percentage points
        </p>
      )}
      <table className="table table-sm font-mono">
        <thead>
          <tr>
            <th className="font-normal uppercase tracking-wider">KPI</th>
            {["Swaps", "Order Books", "Total"].map(column => (
              <th key={column} className="font-normal uppercase tracking-wider text-right">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ label, tooltip, cells }) => (
            <tr key={label}>
              <td className="whitespace-nowrap">
                {label}
                <span className="tooltip tooltip-right cursor-help text-base-content/50 ml-1" data-tip={tooltip}>
                  ⓘ
                </span>
              </td>
              {cells.map(({ text, change }, i) => (
                <td key={i} className="text-right">
                  <div>{text}</div>
                  {change && <div className={`text-xs ${changeColor(change, month.toDate)}`}>{change.text}</div>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TIME_RANGES = [
  { label: "1M", days: 30 },
  { label: "3M", days: 90 },
  { label: "6M", days: 180 },
  { label: "1Y", days: 365 },
  { label: "All", days: 0 },
];

export default function ProtocolMetricsPage() {
  const [chain, setChain] = useState("");
  const [rangeDays, setRangeDays] = useState(0); // 0 = all time
  const [splitRevenue, setSplitRevenue] = useState(false);
  const { data, daily: dailyData, isLoading, error, refetch } = useAllowlistedProtocolMetrics(chain || undefined);

  const orderBooks = useOrderBookMetrics(chain || undefined);
  const books = orderBooks.data;

  const chartPoints = useMemo(
    () =>
      dailyChartPoints({
        daily: dailyData,
        swapUserFirstDay: data?.userFirstDay ?? new Map(),
        fills: books?.fills ?? [],
        books: books?.books ?? new Map(),
        finalizedAt: books?.finalizedAt ?? new Map(),
        nowSeconds: Date.now() / 1000,
      }),
    [dailyData, data, books],
  );
  const filteredDailyData = useMemo(() => {
    if (rangeDays === 0) return chartPoints;
    const cutoff = Math.floor(Date.now() / 1000) - rangeDays * 86400;
    return chartPoints.filter(d => d.dayTimestamp >= cutoff);
  }, [chartPoints, rangeDays]);

  // Monthly figures ignore the range buttons: they always start at mainnet launch.
  const monthlyMetrics = useMemo(
    () =>
      monthlyKpis({
        daily: dailyData,
        swaps: data?.swapOpenIntervals ?? [],
        fills: books?.fills ?? [],
        books: books?.books ?? new Map(),
        finalizedAt: books?.finalizedAt ?? new Map(),
        nowSeconds: Date.now() / 1000,
      }),
    [dailyData, data, books],
  );
  const [selectedMonth, setSelectedMonth] = useState("");
  const kpiMonth = monthlyMetrics.find(m => m.month === selectedMonth) ?? monthlyMetrics[monthlyMetrics.length - 1];

  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const [tvl, setTvl] = useState<Record<string, { symbol: string; balance: bigint; decimals: number }>>({});
  const [tvlLoading, setTvlLoading] = useState(false);

  const chainId = String(targetNetwork.id);
  const chainContracts = useMemo(() => (deployedContracts as any)[chainId] ?? {}, [chainId]);
  const swapCoreAddress = chainContracts?.SwapCore?.address as `0x${string}` | undefined;

  // Allowlisted collateral the indexer has seen on the wallet's target chain.
  // Decimals come from a per-chain tokenMetrics query (not deployedContracts, so
  // externally-deployed collateral like USDC/USDT/cbBTC is included — and NOT
  // from the dropdown-filtered `data.tokens`, whose chain filter can exclude
  // the target chain and would leave TVL stale or empty), then narrowed to
  // token_whitelist.json so a mock balance never lands in TVL.
  const indexerChain = indexerChainName(targetNetwork);
  const { decimalsByToken } = useTokenPricesUsd(indexerChain);
  const chainTokens = useMemo(() => {
    const allowlisted = getWhitelistedTokens(targetNetwork.id);
    return Array.from(decimalsByToken, ([token, decimals]) => ({ token, decimals })).filter(({ token }) =>
      allowlisted.has(token.toLowerCase()),
    );
  }, [decimalsByToken, targetNetwork.id]);

  const p = data?.protocol;
  // Figures valued at the current price snapshot are withheld when a listed token has no
  // price — see useAllowlistedProtocolMetrics. Event-time USD (volume, weighted volume,
  // liquidation volume) is unaffected and always renders. The same applies to the series
  // built from those figures: a chart missing one token's contribution plots the shortfall
  // as a real dip, so it is withheld whole rather than drawn partial.
  const pricedUsd = (value: number): string => (data?.pricedUsdAvailable ? formatUsd(value) : "—");
  // Creation fees fail independently of collateral figures — the fee has its own token,
  // whose decimals and price are resolved separately from the collateral ones.
  const creationUsd = (value: number): string => (data?.creationFeesUsdAvailable ? formatUsd(value) : "—");
  const bothUsd = (value: number): string =>
    data?.pricedUsdAvailable && data?.creationFeesUsdAvailable ? formatUsd(value) : "—";
  const priceDerivedUnavailable =
    data && !data.pricedUsdAvailable ? "Unavailable — a listed token has no price snapshot" : undefined;
  const revenueUnavailable =
    priceDerivedUnavailable ??
    (data && !data.creationFeesUsdAvailable
      ? "Unavailable — a market-creation fee token has no price snapshot yet"
      : undefined);

  // Without the books a chart that includes them would plot the shortfall as real, so it waits for them too.
  const booksNotLoaded = books
    ? undefined
    : orderBooks.error
      ? "Unavailable — order book metrics failed to load"
      : "Loading order books…";
  const booksUnavailable =
    booksNotLoaded ??
    (books && !books.pricedUsdAvailable ? "Unavailable — an order book's collateral has no price snapshot" : undefined);

  // Fetch TVL: balanceOf(SwapCore) for each token the indexer has seen
  useEffect(() => {
    if (!chainTokens.length || !publicClient || !swapCoreAddress) {
      setTvl({}); // clear rather than hold a previous chain's balances
      return;
    }

    setTvlLoading(true);
    Promise.all(
      chainTokens.map(async ({ token, decimals }) => {
        const address = token as `0x${string}`;
        try {
          const [balance, symbol] = await Promise.all([
            publicClient.readContract({ address, abi: erc20Abi, functionName: "balanceOf", args: [swapCoreAddress] }),
            publicClient
              .readContract({ address, abi: erc20Abi, functionName: "symbol" })
              .catch(() => KNOWN_TOKENS[token.toLowerCase()] ?? `${token.slice(0, 6)}...${token.slice(-4)}`),
          ]);
          return [token.toLowerCase(), { symbol, balance, decimals }] as const;
        } catch {
          return [token.toLowerCase(), { symbol: token, balance: 0n, decimals }] as const;
        }
      }),
    )
      .then(results => {
        setTvl(Object.fromEntries(results.filter(([, v]) => v.balance > 0n)));
      })
      .finally(() => setTvlLoading(false));
  }, [chainTokens, publicClient, swapCoreAddress]);

  return (
    <main className="p-6 max-w-6xl mx-auto">
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-bold font-mono uppercase tracking-wider">Protocol Metrics</h1>
        <div className="flex items-center gap-3">
          <select
            className="select select-bordered select-sm font-mono"
            value={chain}
            onChange={e => setChain(e.target.value)}
          >
            {CHAINS.map(c => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
          <button
            className="btn btn-sm btn-outline font-mono uppercase"
            onClick={() => {
              refetch();
              orderBooks.refetch();
            }}
          >
            Refresh
          </button>
        </div>
      </div>

      {isLoading && (
        <div className="flex justify-center py-16">
          <span className="loading loading-spinner loading-lg" />
        </div>
      )}

      {error && (
        <div className="alert alert-error">
          <span>Failed to load metrics: {error.message}</span>
        </div>
      )}

      {data && p && (
        <div className="flex flex-col gap-6">
          {/* ── KPIs (swaps and order books, by month) ───────────────────── */}
          <div className="border-b border-base-content/10 pb-1">
            <h2 className="font-mono text-lg uppercase tracking-wider">KPIs</h2>
            <p className="text-base-content/40 text-xs">
              Swaps and order books by calendar month (UTC), restricted to the collateral tokens in token_whitelist.json
            </p>
          </div>

          <div className="card bg-base-200 p-5">
            <div className="flex items-center justify-between gap-3 mb-3">
              <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60">
                {kpiMonth.label}
                {kpiMonth.toDate && " (to date)"}
              </h3>
              <select
                className="select select-bordered select-sm font-mono"
                aria-label="KPI month"
                value={kpiMonth.month}
                onChange={e => setSelectedMonth(e.target.value)}
              >
                {[...monthlyMetrics].reverse().map(m => (
                  <option key={m.month} value={m.month}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
            {orderBooks.error && (
              <div className="alert alert-error mb-3">
                <span>Failed to load order book metrics: {orderBooks.error.message}</span>
              </div>
            )}
            {!books && !orderBooks.error ? (
              <div className="flex justify-center py-8">
                <span className="loading loading-spinner loading-md" />
              </div>
            ) : (
              <KpiTable
                month={kpiMonth}
                previous={monthlyMetrics[monthlyMetrics.indexOf(kpiMonth) - 1]}
                swapsPriced={data.pricedUsdAvailable}
                booksLoaded={!!books}
                booksInScope={books?.inScope ?? true}
                booksPriced={books?.pricedUsdAvailable ?? false}
              />
            )}
          </div>

          {books?.inScope && (
            <div className="card bg-base-200 p-5">
              <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">
                Order Books (On-Chain)
              </h3>
              <div className="grid grid-cols-2 gap-4">
                <StatCard
                  title="Open Interest"
                  value={
                    books.pricedUsdAvailable && books.liveFiguresAvailable ? formatUsd(books.openInterestUsd) : "—"
                  }
                  tooltip="Notional of open positions in every unsettled series right now, read from the books and counted once"
                />
                <StatCard
                  title="Collateral"
                  value={books.pricedUsdAvailable && books.liveFiguresAvailable ? formatUsd(books.collateralUsd) : "—"}
                  tooltip="Collateral held across the allowlisted books right now, read from the books. Not included in the SwapCore TVL below"
                />
              </div>
            </div>
          )}

          {/* ── Swaps (all chains, allowlisted tokens) ───────────────────── */}
          <div className="border-b border-base-content/10 pb-1 mt-4">
            <h2 className="font-mono text-lg uppercase tracking-wider">Swaps Overview</h2>
            <p className="text-base-content/40 text-xs">
              SwapCore counts and USD-denominated totals across all chains, restricted to the collateral tokens in
              token_whitelist.json — dev/mock tokens and order books are excluded
            </p>
          </div>

          <div className="card bg-base-200 p-5">
            <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">Activity</h3>
            <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
              <StatCard title="Total Swaps" value={p.totalSwaps.toString()} tooltip="Total swaps ever created" />
              <StatCard title="Active Swaps" value={p.activeSwaps.toString()} tooltip="Currently open swaps" />
              <StatCard
                title="Swaps Settled"
                value={(p.totalSwaps - p.activeSwaps).toString()}
                tooltip="Settled, exited, or liquidated"
              />
              <StatCard
                title="Markets"
                value={p.marketsCount.toString()}
                sub={`${p.marketsCount / 2n} pairs`}
                tooltip="Market sides created — each createMarket mints a BUY_FIXED + BUY_FLOATING pair"
              />
              <StatCard title="Early Exits" value={p.earlyExitCount.toString()} tooltip="Closed before expiry" />
              <StatCard
                title="Liquidations"
                value={p.totalLiquidations.toString()}
                tooltip="Buyer or pool liquidations"
              />
            </div>
          </div>

          <div className="card bg-base-200 p-5">
            <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">
              Volume & Fees (USD)
            </h3>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
              <StatCard
                title="Open Interest"
                value={pricedUsd(p.openInterestUsd)}
                tooltip="Notional of every swap currently open. A stock, not a flow, so the current price snapshot is the correct basis for it"
              />
              <StatCard
                title="Total Volume"
                value={formatUsd(p.totalVolumeUsd)}
                tooltip="Cumulative notional in USD at time of swap creation"
              />
              <StatCard
                title="Weighted Volume"
                value={formatUsd(p.weightedVolumeUsd)}
                tooltip="Tenor-weighted volume in USD"
              />
              <StatCard
                title="Net Settlement Vol"
                value={pricedUsd(p.totalSettlementVolumeUsd)}
                tooltip="Sum of the NET transfer at each swap's close — the fixed and floating legs net first, and only the residual counts, with direction discarded. Not the gross of both legs. Valued at the current price snapshot"
              />
              <StatCard
                title="Protocol Fees"
                value={pricedUsd(p.totalProtocolFeesUsd)}
                tooltip="Protocol's share of upfront swap fees, net of the market creator's share, valued at the current price snapshot"
              />
              <StatCard
                title="Creator Fees"
                value={pricedUsd(p.totalCreatorFeesUsd)}
                tooltip="Market creators' share of upfront swap fees (total creator revenue), valued at the current price snapshot"
              />
              <StatCard
                title="Total Swap Fee Revenue"
                value={pricedUsd(p.totalProtocolFeesUsd + p.totalCreatorFeesUsd)}
                tooltip="Gross upfront swap fees: protocol share + creator share. Excludes market creation fees"
              />
              <StatCard
                title="Creation Fees"
                value={creationUsd(p.totalCreationFeesUsd)}
                tooltip="Market creation fees delivered to the protocol multisig, in whatever token the fee is set to — native ETH is priced through WETH. Includes fees paid to create a market on an unlisted collateral"
              />
              <StatCard
                title="Protocol Revenue"
                value={bothUsd(p.totalProtocolFeesUsd + p.totalCreationFeesUsd)}
                tooltip="Total protocol take: swap-fee share (net of creator share) + market creation fees"
              />
              <StatCard
                title="LP Deposited"
                value={pricedUsd(p.totalLpDepositedUsd)}
                tooltip="Cumulative LP deposits, valued at the current price snapshot"
              />
              <StatCard
                title="LP Withdrawn"
                value={pricedUsd(p.totalLpWithdrawnUsd)}
                tooltip="Cumulative LP withdrawals, valued at the current price snapshot"
              />
              <StatCard
                title="Liquidation Vol"
                value={formatUsd(p.liquidationVolumeUsd)}
                tooltip="Gross collateral of the liquidated side in USD, not an amount any single party received"
              />
            </div>
          </div>

          <div className="card bg-base-200 p-5">
            <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">Users</h3>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
              <StatCard
                title="Unique Buyers"
                value={data.uniqueBuyers.toString()}
                tooltip="Distinct wallets that opened a position, de-duplicated across chains. Receiving a swap by transfer, or holding its wrapper NFT, does not make a wallet a buyer"
              />
              <StatCard
                title="Unique LPs"
                value={data.uniqueLps.toString()}
                tooltip="Distinct wallets that have supplied or withdrawn collateral, de-duplicated across chains"
              />
              <StatCard
                title="Total Users"
                value={data.uniqueUsers.toString()}
                sub="Buyers ∪ LPs"
                tooltip="Distinct wallets in either role — a wallet active as both is counted once"
              />
            </div>
          </div>

          {/* TVL */}
          {Object.keys(tvl).length > 0 && (
            <div className="card bg-base-200 p-5">
              <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">
                TVL (On-Chain)
                <span className="text-base-content/30 ml-2 normal-case">
                  {targetNetwork.name} · allowlisted collateral
                </span>
              </h3>
              {tvlLoading ? (
                <span className="loading loading-spinner loading-sm" />
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
                  {Object.entries(tvl).map(([address, { symbol, balance, decimals }]) => (
                    <StatCard
                      key={address}
                      title={symbol}
                      value={formatAmount(balance, decimals)}
                      tooltip={`${symbol} (${address}) held by SwapCore`}
                    />
                  ))}
                </div>
              )}
            </div>
          )}

          {/* ── Per-Token Metrics (one section per chain+token) ──────────── */}
          <div className="border-b border-base-content/10 pb-1 mt-4">
            <h2 className="font-mono text-lg uppercase tracking-wider">Swap Token Metrics</h2>
            <p className="text-base-content/40 text-xs">
              Token-denominated swap volume, liquidity, and fees per allowlisted collateral token
              {!chain && " per chain"}
            </p>
          </div>

          {data.tokens.map(t => {
            const totalCollateral = t.totalLpDeposited - t.totalLpWithdrawn;
            const utilPct = totalCollateral > 0n ? (t.lockedCollateral * 10000n) / totalCollateral : 0n;
            const utilStr = `${(Number(utilPct) / 100).toFixed(1)}%`;
            const tokenName =
              KNOWN_TOKENS[t.token.toLowerCase()] ??
              tvl[t.token.toLowerCase()]?.symbol ??
              `${t.token.slice(0, 6)}...${t.token.slice(-4)}`;

            return (
              <div key={`${t.chain}-${t.token}`} className="card bg-base-200 p-5">
                <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60 mb-3">
                  {tokenName}
                  {!chain && <span className="text-base-content/30 ml-2">({t.chain})</span>}
                  <span className="text-base-content/20 ml-2 text-xs font-normal normal-case">{t.token}</span>
                </h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <StatCard
                    title="Weighted Volume"
                    value={formatAmount(t.weightedVolume, t.decimals)}
                    tooltip="Tenor-weighted volume (notional x term / 365d)"
                  />
                  <StatCard
                    title="Open Interest"
                    value={formatAmount(t.openInterest, t.decimals)}
                    tooltip="Active swap notional"
                  />
                  <StatCard
                    title="Net Settlement Vol"
                    value={formatAmount(t.totalSettlementVolume, t.decimals)}
                    tooltip="Sum of the net transfer at each swap's close — legs net first, direction discarded"
                  />
                  <StatCard
                    title="LP Deposited"
                    value={formatAmount(t.totalLpDeposited, t.decimals)}
                    tooltip="Cumulative LP deposits"
                  />
                  <StatCard
                    title="LP Withdrawn"
                    value={formatAmount(t.totalLpWithdrawn, t.decimals)}
                    tooltip="Cumulative LP withdrawals"
                  />
                  <StatCard
                    title="LP Net"
                    value={formatAmount(totalCollateral, t.decimals)}
                    tooltip="Deposited minus withdrawn"
                  />
                  <StatCard
                    title="Locked"
                    value={formatAmount(t.lockedCollateral, t.decimals)}
                    tooltip="Collateral backing active swaps"
                  />
                  <StatCard
                    title="Utilization"
                    value={utilStr}
                    tooltip="Locked / net LP deposits — approximate: the denominator is a flow difference that excludes accrued PnL, fees, and the vesting reserve"
                  />
                  <StatCard
                    title="Protocol Fees"
                    value={formatAmount(t.totalProtocolFees, t.decimals)}
                    tooltip="Protocol's share of upfront swap fees, net of the creator share"
                  />
                  <StatCard
                    title="Creator Fees"
                    value={formatAmount(t.totalCreatorFees, t.decimals)}
                    tooltip="Market creators' share of upfront swap fees"
                  />
                  <StatCard
                    title="Total Fee Revenue"
                    value={formatAmount(t.totalProtocolFees + t.totalCreatorFees, t.decimals)}
                    tooltip="Gross upfront swap fees: protocol share + creator share"
                  />
                  <StatCard
                    title="Liquidation Vol"
                    value={formatAmount(t.liquidationVolume, t.decimals)}
                    tooltip="Gross collateral of the liquidated side, not an amount any single party received"
                  />
                </div>
              </div>
            );
          })}

          {/* ── Historical Trends (daily snapshots) ───────────────────── */}
          <div className="border-b border-base-content/10 pb-1 mt-4">
            <h2 className="font-mono text-lg uppercase tracking-wider">Historical Trends</h2>
            <p className="text-base-content/40 text-xs">
              Swaps and order books, in USD, aggregated across allowlisted tokens{!chain && " and all chains"}. Unique
              users are wallets that traded either product or provided liquidity, each counted once
            </p>
          </div>

          <div className="card bg-base-200 p-5">
            <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60">Monthly</h3>
            <p className="text-base-content/40 text-xs mb-3">
              Calendar months (UTC), the current month to date. Swap volume is valued in USD at creation, order book
              volume at the current price; average open interest is time-weighted across the month at the current price
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <MonthlyBarChart
                data={monthlyMetrics}
                metric={kpis => kpis.notionalUsd}
                title="Notional Volume (USD)"
                unavailable={booksUnavailable}
              />
              <MonthlyBarChart
                data={monthlyMetrics}
                metric={kpis => kpis.weightedUsd}
                title="Tenor-Weighted Volume (USD)"
                unavailable={booksUnavailable}
              />
              <MonthlyBarChart
                data={monthlyMetrics}
                metric={kpis => kpis.averageOpenInterestUsd}
                title="Average Open Interest (USD)"
                unavailable={priceDerivedUnavailable ?? booksUnavailable}
              />
            </div>
          </div>

          <div className="card bg-base-200 p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-mono text-sm uppercase tracking-wider text-base-content/60">Charts</h3>
              <div className="flex gap-1">
                {TIME_RANGES.map(r => (
                  <button
                    key={r.label}
                    className={`btn btn-xs font-mono ${rangeDays === r.days ? "btn-primary" : "btn-ghost"}`}
                    onClick={() => setRangeDays(r.days)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <MetricsChart
                data={filteredDailyData}
                dataKey={["swapOpenInterestUsd", "bookOpenInterestUsd"]}
                title="Open Interest (USD)"
                color={["var(--color-primary)", "var(--color-secondary)"]}
                formatter={formatUsd}
                unavailable={priceDerivedUnavailable ?? booksUnavailable}
              />
              <MetricsChart
                data={filteredDailyData}
                dataKey="uniqueUsers"
                title="Unique Users"
                color="var(--color-success)"
                unavailable={booksNotLoaded}
              />
              <MetricsChart
                data={filteredDailyData}
                dataKey={splitRevenue ? ["swapFeesUsd", "creationFeesUsd", "bookRevenueUsd"] : "protocolRevenueUsd"}
                title="Cumulative Protocol Revenue (USD)"
                color={
                  splitRevenue
                    ? ["var(--color-error)", "var(--color-warning)", "var(--color-secondary)"]
                    : "var(--color-error)"
                }
                formatter={formatUsd}
                unavailable={revenueUnavailable ?? booksUnavailable}
                action={
                  <div className="flex gap-1">
                    <button
                      className={`btn btn-xs font-mono ${!splitRevenue ? "btn-primary" : "btn-ghost"}`}
                      onClick={() => setSplitRevenue(false)}
                    >
                      Total
                    </button>
                    <button
                      className={`btn btn-xs font-mono ${splitRevenue ? "btn-primary" : "btn-ghost"}`}
                      onClick={() => setSplitRevenue(true)}
                    >
                      Split
                    </button>
                  </div>
                }
              />
              <MetricsChart
                data={filteredDailyData}
                dataKey={["swapWeightedUsd", "bookWeightedUsd"]}
                title="Cumulative Tenor-Weighted Volume (USD)"
                color={["var(--color-info)", "var(--color-secondary)"]}
                formatter={formatUsd}
                unavailable={booksUnavailable}
              />
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
