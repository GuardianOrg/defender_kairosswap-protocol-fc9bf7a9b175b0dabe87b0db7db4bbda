import { useEffect, useMemo, useState } from "react";
import { erc20Abi } from "viem";
import { useReadContracts } from "wagmi";
import { useDeployedContractInfo, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useDiscoverableMarkets } from "~~/hooks/useDiscoverableMarkets";
import { buildMarketPairs, sortMarketPairsByTerm } from "~~/utils/buildMarketPairs";
import { MIN_LOAN_TERM_SECONDS } from "~~/utils/fixedRateLoan/markets";
import { REFERENCE_LOAN_TOKENS } from "~~/utils/fixedRateLoan/termRates";
import type { MarketData } from "~~/utils/swapMarkets";

/**
 * Data for the homepage "Today's rates" board (tasks/plan-homepage-use-cases.md §6): one row per rate index, one
 * fixed rate per term. Mount it only once the board nears the viewport; it is the homepage's only live read in v1.
 *
 * Requests, in order: the allowlisted market list (`viewAllMarkets`, shared with every markets surface), one
 * multicall for each swap token's `decimals` and `symbol`, then one multicall of `calculateSwapRate` for every
 * BUY_FIXED market at the same reference size. The variable rate comes from `useCurrentReferenceRate`, read per row
 * by the board itself; it shares one aggregate read across the page.
 *
 * Only loan terms are listed (`MIN_LOAN_TERM_SECONDS`, 7 days, and up). The 1-day markets are rate-signal markets
 * that /predict lists, not fixed-rate terms, so they never appear under the board's "Fixed rate, by term" header.
 */

/**
 * How long the last good batch of fixed rates may stay on screen after a refresh fails (plan §4: live numbers are
 * hidden once older than 10 minutes). Past it, or with no batch at all, the board drops its numbers.
 */
const MAX_RATE_AGE_MS = 10 * 60_000;

/** `Views.calculateSwapRate` alone, so the result types as a signed bigint without casting the full Views ABI. */
const CALCULATE_SWAP_RATE_ABI = [
  {
    type: "function",
    name: "calculateSwapRate",
    stateMutability: "view",
    inputs: [
      { name: "marketId", type: "bytes32" },
      { name: "notionalAmount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "int256" }],
  },
] as const;

export type RatesBoardCell = {
  termSeconds: number;
  /** The BUY_FIXED market for this term, exactly as `viewAllMarkets` returned it. */
  marketId: string;
  /**
   * Annual fixed rate (WAD, signed: it can be 0 or negative) at the reference size, before the protocol fee.
   * `undefined` while loading or when the read failed; never a 0 stand-in.
   */
  fixedRateWad: bigint | undefined;
};

export type RatesBoardRow = {
  /** Lowercased `referenceRateOracle:swapToken`. */
  key: string;
  referenceRateOracle: string;
  /** A BUY_FIXED market on this index, to key `useCurrentReferenceRate` (any one resolves the same oracle). */
  anchorMarketId: string;
  /** Swap token symbol (e.g. "USDC"); undefined if the token did not answer `symbol()`. */
  symbol: string | undefined;
  /** At most one market per term, shortest term first. */
  cells: RatesBoardCell[];
};

export type RatesBoardStatus = "loading" | "ready" | "empty" | "error";

export type RatesBoard = {
  status: RatesBoardStatus;
  rows: RatesBoardRow[];
  /**
   * Every loan term any row offers, in seconds, ascending. Derived from the markets, never hard-coded; terms under
   * `MIN_LOAN_TERM_SECONDS` are left out.
   */
  terms: number[];
  /** True while the fixed rates are still loading (rows and labels are already known). */
  fixedRatesLoading: boolean;
  /** When the fixed rates were read (ms since epoch); undefined until they have been. */
  fixedRatesUpdatedAt: number | undefined;
};

type IndexGroup = {
  key: string;
  referenceRateOracle: string;
  swapToken: string;
  /** Position of the row's oldest market in the list, so rows keep a stable creation order. */
  firstIndex: number;
  cells: { termSeconds: number; marketId: string }[];
};

/**
 * Pairs each BUY_FIXED market with its twin (the twin is never priced: `calculateSwapRate` returns 0 for a
 * BUY_FLOATING market on a cumulative oracle) and groups the pairs by the rate they track and the token they settle
 * in. Terms under `MIN_LOAN_TERM_SECONDS` are dropped. When two live markets share an index and a term, the newer one
 * (later in `viewAllMarkets`, which lists markets in creation order) is kept: a recreated market always replaces an
 * older one, and the older pair can still be live when the allowlist is off (dev builds).
 */
const groupByIndex = (markets: MarketData[], marketIds: string[]): IndexGroup[] => {
  const position = new Map(marketIds.map((id, i) => [id, i]));
  const groups = new Map<string, IndexGroup>();
  for (const pair of sortMarketPairsByTerm(buildMarketPairs(markets, marketIds))) {
    const market = pair.longRateMarket;
    const termSeconds = Number(market.swapTerm);
    if (termSeconds < MIN_LOAN_TERM_SECONDS) continue;
    const key = `${market.referenceRateOracle.toLowerCase()}:${market.swapToken.toLowerCase()}`;
    const index = position.get(pair.longRateMarketId) ?? Number.MAX_SAFE_INTEGER;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        referenceRateOracle: market.referenceRateOracle,
        swapToken: market.swapToken,
        firstIndex: index,
        cells: [],
      };
      groups.set(key, group);
    }
    group.firstIndex = Math.min(group.firstIndex, index);
    const existing = group.cells.find(c => c.termSeconds === termSeconds);
    if (!existing) {
      group.cells.push({ termSeconds, marketId: pair.longRateMarketId });
    } else if (index > (position.get(existing.marketId) ?? -1)) {
      existing.marketId = pair.longRateMarketId;
    }
  }
  return [...groups.values()].sort((a, b) => a.firstIndex - b.firstIndex);
};

export const useHomeRatesBoard = (): RatesBoard => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const { markets, marketIds, isLoading: marketsLoading, error: marketsError } = useDiscoverableMarkets();

  const groups = useMemo(() => groupByIndex(markets, marketIds), [markets, marketIds]);

  // ── Swap token decimals and symbols, one multicall ────────────────────
  const tokens = useMemo(() => {
    const byLower = new Map<string, `0x${string}`>();
    for (const g of groups) byLower.set(g.swapToken.toLowerCase(), g.swapToken as `0x${string}`);
    return [...byLower.values()];
  }, [groups]);

  const tokenMeta = useReadContracts({
    contracts: tokens.flatMap(address => [
      { address, abi: erc20Abi, functionName: "decimals", chainId } as const,
      { address, abi: erc20Abi, functionName: "symbol", chainId } as const,
    ]),
    allowFailure: true,
    query: { enabled: tokens.length > 0, staleTime: Infinity, gcTime: Infinity, refetchOnWindowFocus: false },
  });

  const { decimalsByToken, symbolByToken } = useMemo(() => {
    const decimalsByToken = new Map<string, number>();
    const symbolByToken = new Map<string, string>();
    tokens.forEach((address, i) => {
      const decimals = tokenMeta.data?.[i * 2];
      const symbol = tokenMeta.data?.[i * 2 + 1];
      if (decimals?.status === "success" && typeof decimals.result === "number") {
        decimalsByToken.set(address.toLowerCase(), decimals.result);
      }
      if (symbol?.status === "success" && typeof symbol.result === "string" && symbol.result) {
        symbolByToken.set(address.toLowerCase(), symbol.result);
      }
    });
    return { decimalsByToken, symbolByToken };
  }, [tokens, tokenMeta.data]);

  // ── Fixed rates: one calculateSwapRate per BUY_FIXED market, all at the reference size ──
  const { data: views, isLoading: viewsLoading } = useDeployedContractInfo({ contractName: "Views" });

  const entries = useMemo(
    () =>
      groups.flatMap(g => {
        const decimals = decimalsByToken.get(g.swapToken.toLowerCase());
        if (decimals === undefined) return [];
        const notional = REFERENCE_LOAN_TOKENS * 10n ** BigInt(decimals);
        return g.cells.map(c => ({ marketId: c.marketId, notional }));
      }),
    [groups, decimalsByToken],
  );

  const fixedRates = useReadContracts({
    contracts: views?.address
      ? entries.map(
          e =>
            ({
              address: views.address,
              abi: CALCULATE_SWAP_RATE_ABI,
              functionName: "calculateSwapRate",
              args: [e.marketId as `0x${string}`, e.notional],
              chainId,
            }) as const,
        )
      : [],
    allowFailure: true,
    query: {
      enabled: !!views?.address && entries.length > 0,
      staleTime: 60_000,
      // Quotes drift with the base rate and the pool. A slow heartbeat keeps a long-open tab honest without
      // polling per block; react-query pauses it while the tab is hidden and refetches on return.
      refetchInterval: 5 * 60_000,
      refetchOnWindowFocus: true,
    },
  });

  // React-query keeps the last good batch through a failed refetch. This flips once that batch is MAX_RATE_AGE_MS
  // old, so a failed refresh hides the numbers only when there is nothing recent enough left to show. A timer rather
  // than a render-time clock: a second failure in a row changes nothing the board reads, so it would not re-render.
  const [expiredBatchAt, setExpiredBatchAt] = useState(0);
  useEffect(() => {
    const updatedAt = fixedRates.dataUpdatedAt;
    if (!updatedAt) return;
    const id = setTimeout(() => setExpiredBatchAt(updatedAt), Math.max(0, updatedAt + MAX_RATE_AGE_MS - Date.now()));
    return () => clearTimeout(id);
  }, [fixedRates.dataUpdatedAt]);
  const batchExpired = fixedRates.dataUpdatedAt > 0 && expiredBatchAt === fixedRates.dataUpdatedAt;
  const fixedRatesFailed = fixedRates.isError && (fixedRates.data === undefined || batchExpired);

  const rateByMarket = useMemo(() => {
    const rates = new Map<string, bigint>();
    entries.forEach((e, i) => {
      const r = fixedRates.data?.[i];
      // A successful read is a real rate, 0 and negative included.
      if (r?.status === "success" && typeof r.result === "bigint") rates.set(e.marketId.toLowerCase(), r.result);
    });
    return rates;
  }, [entries, fixedRates.data]);

  return useMemo((): RatesBoard => {
    const base = { fixedRatesUpdatedAt: fixedRates.dataUpdatedAt > 0 ? fixedRates.dataUpdatedAt : undefined };
    const none = { ...base, rows: [], terms: [], fixedRatesLoading: false };

    if (groups.length === 0) {
      if (marketsLoading) return { ...none, status: "loading" };
      return { ...none, status: marketsError ? "error" : "empty" };
    }
    // Enabled whenever there are groups, so pending here means the read is in flight.
    if (tokenMeta.isPending) return { ...none, status: "loading" };
    if (tokenMeta.isError || decimalsByToken.size === 0) return { ...none, status: "error" };

    const rows: RatesBoardRow[] = groups
      .filter(g => decimalsByToken.has(g.swapToken.toLowerCase()))
      .map(g => ({
        key: g.key,
        referenceRateOracle: g.referenceRateOracle,
        anchorMarketId: g.cells[0].marketId,
        symbol: symbolByToken.get(g.swapToken.toLowerCase()),
        cells: g.cells.map(c => ({ ...c, fixedRateWad: rateByMarket.get(c.marketId.toLowerCase()) })),
      }));
    const terms = [...new Set(rows.flatMap(r => r.cells.map(c => c.termSeconds)))].sort((a, b) => a - b);

    const fixedRatesLoading = viewsLoading || (!!views?.address && entries.length > 0 && fixedRates.isPending);
    if (fixedRatesLoading) return { ...base, status: "ready", rows, terms, fixedRatesLoading };

    // A failed read with no batch under MAX_RATE_AGE_MS hides every number rather than showing stale ones; a failed
    // refresh of a recent batch keeps it (with its own "as of" stamp), so the board does not collapse mid-read.
    // A batch where no market priced hides them too: there would be nothing to show.
    if (fixedRatesFailed || !views?.address || rateByMarket.size === 0) return { ...none, status: "error" };

    return { ...base, status: "ready", rows, terms, fixedRatesLoading: false };
  }, [
    groups,
    marketsLoading,
    marketsError,
    tokenMeta.isPending,
    tokenMeta.isError,
    decimalsByToken,
    symbolByToken,
    rateByMarket,
    viewsLoading,
    views?.address,
    entries.length,
    fixedRates.isPending,
    fixedRatesFailed,
    fixedRates.dataUpdatedAt,
  ]);
};
