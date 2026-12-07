import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type Address, erc20Abi } from "viem";
import { useConfig } from "wagmi";
import { readContracts } from "wagmi/actions";
import { rateOwnerFrom, rateVenueFrom } from "~~/components/trade/labels";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useDiscoverableMarkets } from "~~/hooks/useDiscoverableMarkets";
import { contracts } from "~~/utils/scaffold-eth/contract";
import { ORACLE_DESCRIPTION_ABI } from "~~/utils/swapMarkets";
import { type RateGroup, groupPairsByRate } from "~~/utils/trade/rateGroups";

/**
 * The rates /get-started offers (tasks/plan-guided-trade.md §6): the discoverable markets grouped by rate and term, each
 * rate's token symbol, the floor its average can settle at, and who sets it.
 *
 * Requests: the shared `viewAllMarkets` list (useDiscoverableMarkets, already on every markets surface), then ONE
 * multicall for every rate's token `symbol()`, `SwapCore.getOracleIndexData(oracle)` and the oracle's `description()`.
 * All are fixed for a market's life, so a batch that answered is kept for the session (`staleTime: Infinity`) and
 * never polled. The
 * SwapCore address comes from the deployment record rather than useDeployedContractInfo, whose bytecode probe would
 * be a second round trip.
 *
 * Failures. The batch reads with `allowFailure`, under which viem turns a failed request (a timeout, a 429, the
 * fallback tier's "RPC fallback budget exhausted") into a resolved result whose every entry is a failure; cached as
 * is, one hiccup would stand for the whole session. So the query function throws when any entry failed for want of
 * an answer: react-query's retry and backoff then apply (the app's `retry: 2`), a remount re-reads it, and while it
 * stays failed it is re-read every `CATALOGUE_RETRY_MS`. Only an entry the chain did answer, with a revert, no code
 * or an undecodable result, is final and cached: that token is listed under its address, that oracle's rate not at
 * all, and the other rates are unaffected.
 *
 * useReadContracts is not used because its query function cannot be wrapped that way; this is the same single
 * `readContracts` batch it would run.
 */

/** `SwapCore.getOracleIndexData` alone, so the tuple types without casting the full SwapCore ABI. */
const ORACLE_INDEX_DATA_ABI = [
  {
    type: "function",
    name: "getOracleIndexData",
    stateMutability: "view",
    inputs: [{ name: "oracle", type: "address" }],
    outputs: [
      { name: "currentIndex", type: "uint256" },
      { name: "lastUpdate", type: "uint256" },
      { name: "convention", type: "uint8" },
      { name: "cumulativeRateTime", type: "int256" },
    ],
  },
] as const;

/**
 * `Types.RateConvention.Cumulative` (packages/hardhat/contracts/interfaces/Types.sol). Its index is clamped to
 * never fall (RateIndexLib), so the rate it settles on averages 0% or more. SpotRate and the other conventions can
 * settle negative.
 */
const RATE_CONVENTION_CUMULATIVE = 0;

/** How often a batch that could not be read is tried again while /get-started is open and focused. */
export const CATALOGUE_RETRY_MS = 30_000;

export type TradeRateGroup = RateGroup & {
  /**
   * The lowest average this rate can settle at, WAD: `0n` on a Cumulative oracle, `null` when it has no floor
   * (rates are signed). Feeds utils/trade/payoff's `rateFloorWad`. Always set once the catalogue is ready.
   */
  rateFloorWad: bigint | null;
  /** Who sets the rate, from its oracle's description (labels.rateOwnerFrom): "Aave", "Morpho", "the market". */
  rateOwner: string;
  /** The rate's full venue for labels (labels.rateVenueFrom): "Aave V3", "Morpho Blue"; null with no description. */
  rateVenue: string | null;
  /** The oracle's own name for its index; null when the oracle answered without one. */
  rateDescription: string | null;
};

export type TradeCatalogueStatus = "loading" | "ready" | "empty" | "error";

export type TradeCatalogue = {
  /**
   * "ready" once at least one rate's symbol and convention are known (a rate whose read is still in flight, or
   * failing, is left out of `groups` until it lands, and is retried on its own); "loading" before that, and while a
   * "Try again" is in flight; "empty" when no rate is open; "error" when the market list or the batch failed with
   * nothing to show.
   */
  status: TradeCatalogueStatus;
  /** The tradeable rates, in market creation order. Empty unless `status` is "ready". */
  groups: TradeRateGroup[];
  /** "Try again": re-reads whichever failed, the market list or the symbol/convention batch. */
  retry: () => void;
};

const unique = (values: string[]) => [...new Set(values.map(v => v.toLowerCase()))].sort();

/**
 * Token symbols and rate floors read so far on one chain, by lowercased address. A symbol of `null` is a token
 * that answered without a usable one (listed under its address); an oracle whose convention could not be read has
 * no entry, so its rate is never offered on a guessed floor.
 */
type Labels = {
  chainId: number;
  symbols: ReadonlyMap<string, string | null>;
  floors: ReadonlyMap<string, bigint | null>;
  /** By oracle; `null` is an oracle that answered without a usable description. */
  descriptions: ReadonlyMap<string, string | null>;
};

const emptyLabels = (chainId: number): Labels => ({
  chainId,
  symbols: new Map(),
  floors: new Map(),
  descriptions: new Map(),
});

/** `base` with `extra`'s entries added; `base` itself when nothing is new, so a state update can bail out. */
const mergeLabels = (base: Labels, extra: Labels): Labels => {
  const isNew = <V>(from: ReadonlyMap<string, V>, into: ReadonlyMap<string, V>) =>
    [...from].some(([k, v]) => !into.has(k) || into.get(k) !== v);
  if (
    !isNew(extra.symbols, base.symbols) &&
    !isNew(extra.floors, base.floors) &&
    !isNew(extra.descriptions, base.descriptions)
  ) {
    return base;
  }
  return {
    chainId: base.chainId,
    symbols: new Map([...base.symbols, ...extra.symbols]),
    floors: new Map([...base.floors, ...extra.floors]),
    descriptions: new Map([...base.descriptions, ...extra.descriptions]),
  };
};

/** The `name`s along an error's cause chain (bounded). Names, not `instanceof`, so a second viem copy still matches. */
const errorNames = (error: unknown): string[] => {
  const names: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const { name, cause } = current as { name?: unknown; cause?: unknown };
    if (typeof name === "string") names.push(name);
    current = cause;
  }
  return names;
};

/**
 * Whether a failed entry never got an answer, so reading it again can succeed. Two shapes:
 * - the multicall itself failed (`functionName: "aggregate3"`): viem copies that one request's error into every
 *   entry, and nothing about any of them is known;
 * - on a chain without Multicall3, wagmi reads each contract on its own, and a request that failed in transport
 *   carries viem's CallExecutionError (a revert replaces it with ContractFunctionRevertedError, or keeps it beside
 *   an ExecutionRevertedError).
 * Anything else the chain answered: a revert, no code at the address, or a result that does not decode.
 */
export const isUnanswered = (error: unknown): boolean => {
  if ((error as { functionName?: unknown } | null | undefined)?.functionName === "aggregate3") return true;
  const names = errorNames(error);
  return names.includes("CallExecutionError") && !names.includes("ExecutionRevertedError");
};

/**
 * The shared `Views.viewAllMarkets` read behind useDiscoverableMarkets (useAllMarketsView → useScaffoldReadContract
 * → wagmi's useReadContract, keyed `["readContract", { functionName, chainId, … }]`). That hook exposes no refetch,
 * so "Try again" reaches its query through the cache.
 */
const isMarketListQuery = (queryKey: readonly unknown[], chainId: number) => {
  const [kind, params] = queryKey;
  if (kind !== "readContract" || !params || typeof params !== "object") return false;
  const { functionName, chainId: keyChainId } = params as { functionName?: unknown; chainId?: unknown };
  return functionName === "viewAllMarkets" && keyChainId === chainId;
};

export const useTradeCatalogue = (): TradeCatalogue => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const config = useConfig();
  const queryClient = useQueryClient();
  const swapCore = contracts?.[chainId]?.SwapCore?.address as Address | undefined;
  const { markets, marketIds, isLoading: marketsLoading, error: marketsError } = useDiscoverableMarkets();

  // Grouped once without symbols to learn which tokens and oracles to read; sorted so the batch's query key only
  // changes when the set does.
  const unlabelled = useMemo(() => groupPairsByRate(markets, marketIds), [markets, marketIds]);
  const tokens = useMemo(() => unique(unlabelled.map(g => g.swapToken)), [unlabelled]);
  const oracles = useMemo(() => unique(unlabelled.map(g => g.referenceRateOracle)), [unlabelled]);
  const batchEnabled = tokens.length > 0 && !!swapCore;

  const batch = useQuery({
    queryKey: ["tradeCatalogue", chainId, swapCore, tokens, oracles],
    enabled: batchEnabled,
    queryFn: async (): Promise<Labels> => {
      const results = await readContracts(config, {
        allowFailure: true,
        contracts: [
          ...tokens.map(
            token => ({ address: token as Address, abi: erc20Abi, functionName: "symbol", chainId }) as const,
          ),
          ...oracles.map(
            oracle =>
              ({
                address: swapCore as Address,
                abi: ORACLE_INDEX_DATA_ABI,
                functionName: "getOracleIndexData",
                args: [oracle as Address],
                chainId,
              }) as const,
          ),
          ...oracles.map(
            oracle =>
              ({
                address: oracle as Address,
                abi: ORACLE_DESCRIPTION_ABI,
                functionName: "description",
                chainId,
              }) as const,
          ),
        ],
      });
      const unanswered = results.find(r => r.status === "failure" && isUnanswered(r.error));
      if (unanswered) throw unanswered.error;

      const symbols = new Map<string, string | null>();
      const floors = new Map<string, bigint | null>();
      tokens.forEach((token, i) => {
        const r = results[i];
        symbols.set(token, r?.status === "success" && typeof r.result === "string" && r.result ? r.result : null);
      });
      oracles.forEach((oracle, i) => {
        const r = results[tokens.length + i];
        if (r?.status !== "success" || !Array.isArray(r.result)) return;
        const convention = r.result[2];
        if (typeof convention !== "number") return;
        floors.set(oracle, convention === RATE_CONVENTION_CUMULATIVE ? 0n : null);
      });
      const descriptions = new Map<string, string | null>();
      oracles.forEach((oracle, i) => {
        const r = results[tokens.length + oracles.length + i];
        descriptions.set(oracle, r?.status === "success" && typeof r.result === "string" && r.result ? r.result : null);
      });
      return { chainId, symbols, floors, descriptions };
    },
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // Only while failed: a batch that answered is final (see the file comment).
    refetchInterval: query => (query.state.status === "error" ? CATALOGUE_RETRY_MS : false),
  });

  // Labels from earlier batches on this chain. When the set of tokens or oracles changes (a rate is listed, or a
  // rate's last term closes) the batch re-keys and has no data until it lands, or none at all while it fails;
  // without these, every rate would drop out meanwhile and unmount an order in progress. Symbols and conventions
  // never change, so they are safe to keep.
  const fresh = batch.data;
  const [kept, setKept] = useState<Labels>(() => emptyLabels(chainId));
  useEffect(() => {
    if (!fresh) return;
    setKept(prev => mergeLabels(prev.chainId === fresh.chainId ? prev : emptyLabels(fresh.chainId), fresh));
  }, [fresh]);
  const known = useMemo(() => {
    const base = kept.chainId === chainId ? kept : emptyLabels(chainId);
    return fresh && fresh.chainId === chainId ? mergeLabels(base, fresh) : base;
  }, [kept, fresh, chainId]);

  // A rate is offered once both its labels are settled: the convention, without which the payoff's floor would be
  // a guess, and the symbol, so its slug (and with it the URL and the draft) does not change under the user when a
  // symbol lands late.
  const priced = useMemo(
    (): TradeRateGroup[] =>
      groupPairsByRate(markets, marketIds, token => known.symbols.get(token.toLowerCase()) ?? undefined).flatMap(g => {
        const oracle = g.referenceRateOracle.toLowerCase();
        if (!known.symbols.has(g.swapToken.toLowerCase()) || !known.floors.has(oracle)) return [];
        const rateDescription = known.descriptions.get(oracle) ?? null;
        return [
          {
            ...g,
            rateFloorWad: known.floors.get(oracle) ?? null,
            rateOwner: rateOwnerFrom(rateDescription),
            rateVenue: rateVenueFrom(rateDescription),
            rateDescription,
          },
        ];
      }),
    [markets, marketIds, known],
  );

  // Whether this mount has seen the batch fail. React-query puts a failed query with no data back to "pending"
  // whenever it is read again, so without this every automatic re-read (CATALOGUE_RETRY_MS, retries included)
  // would swap the error for the skeleton and back. A first read on mount, a remount included, still shows loading.
  const [failedHere, setFailedHere] = useState(false);
  useEffect(() => {
    if (batch.isError) setFailedHere(true);
    else if (batch.isSuccess) setFailedHere(false);
  }, [batch.isError, batch.isSuccess]);

  // "Try again" does show as loading, until its reads settle.
  const [retrying, setRetrying] = useState(false);
  const { refetch: refetchBatch } = batch;
  const retry = useCallback(() => {
    const reads: Promise<unknown>[] = [];
    if (marketsError) {
      reads.push(
        queryClient.refetchQueries({ type: "active", predicate: q => isMarketListQuery(q.queryKey, chainId) }),
      );
    }
    if (batchEnabled) reads.push(refetchBatch());
    if (reads.length === 0) return;
    setRetrying(true);
    void Promise.allSettled(reads).then(() => setRetrying(false));
  }, [marketsError, queryClient, chainId, batchEnabled, refetchBatch]);

  return useMemo((): TradeCatalogue => {
    const none = { groups: [], retry };
    if (unlabelled.length === 0) {
      if (marketsLoading || retrying) return { ...none, status: "loading" };
      return { ...none, status: marketsError ? "error" : "empty" };
    }
    if (!swapCore) return { ...none, status: "error" };
    // Rates still being read, or failing, stay out while others are ready; with none ready, the catalogue is
    // loading (the first read, react-query's own retries included, or a "Try again") or failed.
    if (priced.length > 0) return { ...none, groups: priced, status: "ready" };
    if ((batch.isPending && !failedHere) || retrying) return { ...none, status: "loading" };
    return { ...none, status: "error" };
  }, [unlabelled, marketsLoading, marketsError, swapCore, priced, batch.isPending, failedHere, retrying, retry]);
};
