import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { type ContractFunctionParameters, erc20Abi, formatUnits, isAddress } from "viem";
import * as chains from "viem/chains";
import { getPublicClient } from "wagmi/actions";
import deployedContracts from "~~/contracts/deployedContracts";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { ORDER_BOOK_MAKER_ACCOUNT } from "~~/order_book_maker";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { INDEXER_URL } from "~~/utils/apiBase";
// ─── LP portfolio history (aggregated supplied / value over time, USD) ─────
import { LpMarketFlow, LpMarketInput, LpPortfolioPoint, buildLpPortfolioPoints } from "~~/utils/lpPortfolioPoints";
import { everyBookAddress } from "~~/utils/orderBooks";
import {
  type BookFill,
  type BookValuation,
  type ProtocolVolume,
  bookUsd,
  collateralPriceSource,
  protocolVolumeUsd,
  toDayBucket,
} from "~~/utils/protocolKpis";
import { fillSeriesId } from "~~/utils/rateOrderBook";
import { chainIdFromIndexerName, indexerChainName } from "~~/utils/scaffold-eth";
import { WHITELISTED_TOKENS_BY_INDEXER_CHAIN, isTokenWhitelistedOnIndexerChain } from "~~/utils/tokenWhitelist";

// Unified swap entity representing the full swap lifecycle
export interface SwapEntity {
  // Identity
  id: string;
  swapId: string;
  chain: string;
  marketId: string;

  /** Current owner — the wrapper contract while wrapped, not necessarily the purchaser. */
  buyer: string;
  /**
   * The address that opened the position, immune to transfers. Absent when the
   * deployed indexer predates the column — fall back to `buyer`.
   */
  originalBuyer?: string;

  // From SwapCreated event
  caller: string;
  notionalAmount: string;
  buyerCollateral: string;
  poolCollateralBacking: string;
  swapRate: string;
  baseRate: string;
  entryTimestamp: number;
  entryFloatingIndex: string;
  utilFee: string;
  riskPremium: string;
  swapTerm: number;
  rateType: number;
  protocolFee: string;
  liquidationBounty: string;
  createdBlockNumber: string;
  createdTimestamp: number;
  /** Absent when the deployed indexer predates the column — render as unlinked. */
  createdTxHash?: string;
  /** The market's swap token. Absent when the deployed indexer predates the column. */
  token?: string;

  // Status (derived from events)
  status: "open" | "expired" | "earlyExit" | "liquidated";

  // From SwapClosed event (null if still open)
  closureType: number | null;
  buyerCollateralReleased: string | null;
  lpCollateralReleased: string | null;
  amountSettled: string | null;
  totalPaymentsMade: string | null;
  netRecipient: number | null;
  floatingPayment: string | null;
  fixedPayment: string | null;
  earlyExitFee: string | null;
  floatingRate: string | null;
  netSettlement: string | null;
  closedBlockNumber: string | null;
  closedTimestamp: number | null;
}

export interface LpEvent {
  id: string;
  chain: string;
  marketId: string;
  token: string;
  onBehalfOf: string;
  caller: string;
  amount: string;
  sharesMinted?: string;
  sharesRedeemed?: string;
  sharePrice: string;
  blockNumber: string;
  timestamp: number;
  /** Absent when the deployed indexer predates the column — render as unlinked. */
  txHash?: string;
  type: "supply" | "withdraw";
}

export interface Liquidation {
  id: string;
  chain: string;
  marketId: string;
  swapId: string;
  liquidatedParty: string;
  buyerLiquidated: boolean;
  poolLiquidated: boolean;
  collateralTransferred: string;
  liquidator: string;
  blockNumber: string;
  timestamp: number;
}

interface SwapsResponse {
  items: SwapEntity[];
  totalCount: number;
}

interface LpEventsResponse {
  items: LpEvent[];
  totalCount: number;
}

interface LiquidationsResponse {
  items: Liquidation[];
  totalCount: number;
}

/**
 * True for the GraphQL validation error a deployed indexer returns when it predates a
 * column. This is the ONLY error a legacy-schema fallback may swallow — transient and
 * network failures must propagate, or a lucky retry would silently change what is shown.
 */
function isUnknownFieldError(e: unknown, field: string): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes(field) && /cannot query field|unknown field|field .* is not defined/i.test(msg);
}

/** Escape a value for safe interpolation inside a GraphQL string literal. */
function sanitizeGqlString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\x00-\x1f]/g, "");
}

async function queryIndexer<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(INDEXER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });
    const json = await res.json();
    if (json.errors) throw new Error(json.errors[0].message);
    return json.data;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Swap fields to request from the unified swaps collection
const SWAP_FIELDS = `
  id swapId chain marketId buyer caller
  notionalAmount buyerCollateral poolCollateralBacking
  swapRate baseRate entryTimestamp entryFloatingIndex
  utilFee riskPremium swapTerm rateType protocolFee liquidationBounty
  status closureType
  buyerCollateralReleased lpCollateralReleased amountSettled
  totalPaymentsMade netRecipient floatingPayment fixedPayment
  earlyExitFee floatingRate netSettlement closedTimestamp
  createdBlockNumber createdTimestamp
`;

/**
 * Columns that postdate deployed indexers. SWAP_FIELDS is shared by every
 * useSwaps consumer, so requiring one outright would break them all against an
 * older deployment. Each degrades gracefully on its own: `createdTxHash` drops
 * the Transaction link, `originalBuyer` falls back to `buyer`, `token` leaves the amount unformatted.
 */
const OPTIONAL_SWAP_FIELDS = ["createdTxHash", "originalBuyer", "token"];

/**
 * Run the swaps query for `where`, ordered newest first, requesting the
 * optional columns opportunistically and dropping whichever one the indexer
 * rejects. Each pass drops at most one field, so the loop terminates.
 */
async function querySwaps(where: string, allPages = false): Promise<SwapsResponse> {
  type Page = SwapsResponse & { pageInfo?: { hasNextPage: boolean; endCursor: string | null } };
  const run = (optional: string[], after: string | null) =>
    queryIndexer<{ swapss: Page }>(`{
      swapss(${where} orderBy: "createdTimestamp", orderDirection: "desc"${
        allPages ? `, limit: 1000${after ? `, after: "${sanitizeGqlString(after)}"` : ""}` : ""
      }) {
        items {
          ${SWAP_FIELDS}
          ${optional.join(" ")}
        }
        totalCount
        ${allPages ? "pageInfo { hasNextPage endCursor }" : ""}
      }
    }`);

  let optional = OPTIONAL_SWAP_FIELDS;
  const fetchPage = async (after: string | null): Promise<Page> => {
    for (;;) {
      try {
        return (await run(optional, after)).swapss;
      } catch (e) {
        const unknown = optional.find(field => isUnknownFieldError(e, field));
        if (!unknown) throw e;
        optional = optional.filter(field => field !== unknown);
      }
    }
  };

  const first = await fetchPage(null);
  if (!allPages) return first;
  // Walk every page (1000 rows each). The cap guards against a non-terminating cursor; hitting it throws rather
  // than silently returning a partial set that a caller would treat as complete.
  const items = [...first.items];
  let page: Page = first;
  for (let i = 0; i < 100; i++) {
    if (!page.pageInfo?.hasNextPage || !page.pageInfo.endCursor) return { items, totalCount: first.totalCount };
    page = await fetchPage(page.pageInfo.endCursor);
    items.push(...page.items);
  }
  throw new Error("querySwaps: pagination exceeded safety cap (100 × 1000 rows)");
}

/**
 * How many swaps `buyer` has open on `chain` (indexer status "open": not yet settled, exited or
 * liquidated). Asks only for `totalCount`, so it stays cheap enough to poll from the header.
 * Disabled until both a chain and a wallet are known — without a buyer it would count everyone's.
 */
export function useOpenSwapCount(chain: string | undefined, buyer: string | undefined) {
  return useQuery({
    queryKey: ["openSwapCount", chain?.toLowerCase(), buyer?.toLowerCase()],
    queryFn: async () => {
      const where = `chain: "${sanitizeGqlString(chain!.toLowerCase())}", buyer: "${sanitizeGqlString(buyer!.toLowerCase())}", status: "open"`;
      const { swapss } = await queryIndexer<{ swapss: { totalCount: number } }>(
        `{ swapss(where: { ${where} }, limit: 1) { totalCount } }`,
      );
      return swapss.totalCount;
    },
    enabled: !!chain && !!buyer,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

/** The few fields the live market feed needs: who opened what, and when. */
export type LatestMarketSwap = Pick<
  SwapEntity,
  "swapId" | "buyer" | "caller" | "notionalAmount" | "rateType" | "createdTimestamp"
>;

/**
 * The newest swaps opened in one market, polled for the live "someone just traded" bubbles on the market
 * page. Five rows of five fields, so polling stays cheap; react-query pauses the interval while the tab
 * is hidden. Disabled until chain and market are known.
 */
export function useLatestMarketSwaps(chain: string | undefined, marketId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ["latestMarketSwaps", chain?.toLowerCase(), marketId],
    queryFn: async (): Promise<LatestMarketSwap[]> => {
      const where = `chain: "${sanitizeGqlString(chain!.toLowerCase())}", marketId: "${sanitizeGqlString(marketId!)}"`;
      const { swapss } = await queryIndexer<{ swapss: { items: LatestMarketSwap[] } }>(
        `{ swapss(where: { ${where} }, orderBy: "createdTimestamp", orderDirection: "desc", limit: 5) {
          items { swapId buyer caller notionalAmount rateType createdTimestamp }
        } }`,
      );
      return swapss.items;
    },
    enabled: enabled && !!chain && !!marketId,
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
}

/**
 * How many swaps a wallet has ever opened: any chain, any status. `originalBuyer` is lowercased by the indexer and is
 * the purchaser even for wrapped positions (the Activity feed filters on it too). The post-connect prompt
 * (components/trade/GetStartedPrompt) uses it to tell a newcomer from a returning trader, once per wallet per load.
 */
export function useSwapHistoryCount(buyer: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["swapHistoryCount", buyer?.toLowerCase()],
    queryFn: async () => {
      const { swapss } = await queryIndexer<{ swapss: { totalCount: number } }>(
        `{ swapss(where: { originalBuyer: "${sanitizeGqlString(buyer!.toLowerCase())}" }, limit: 1) { totalCount } }`,
      );
      return swapss.totalCount;
    },
    enabled: enabled && !!buyer,
    staleTime: Infinity,
    retry: 1,
  });
}

/**
 * Unified swap query hook. Queries the single `swaps` entity which contains
 * both creation and closure data.
 *
 * Replaces the old useSwaps() + useSettledSwaps() pattern.
 */
export function useSwaps({
  chain,
  buyer,
  status,
  marketId,
  allPages = false,
}: {
  chain?: string;
  buyer?: string;
  status?: string;
  marketId?: string;
  /** Follow the cursor through every page (1000 rows each) instead of returning the indexer's default first page. */
  allPages?: boolean;
} = {}) {
  const [data, setData] = useState<SwapsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const lastCompletedFetchKeyRef = useRef<string>("");
  const abortControllerRef = useRef<AbortController | null>(null);

  const fetchKey = `${chain?.toLowerCase() || ""}-${buyer?.toLowerCase() || ""}-${status || ""}-${marketId || ""}-${allPages}`;

  const whereClause = [
    chain ? `chain: "${sanitizeGqlString(chain.toLowerCase())}"` : "",
    buyer ? `buyer: "${sanitizeGqlString(buyer.toLowerCase())}"` : "",
    status ? `status: "${sanitizeGqlString(status)}"` : "",
    marketId ? `marketId: "${sanitizeGqlString(marketId)}"` : "",
  ]
    .filter(Boolean)
    .join(", ");

  const where = whereClause ? `where: { ${whereClause} }` : "";

  useEffect(() => {
    if (fetchKey === lastCompletedFetchKeyRef.current) return;

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    const doFetch = async () => {
      setIsLoading(true);
      setError(null);

      try {
        const swapss = await querySwaps(where, allPages);

        if (!controller.signal.aborted) {
          lastCompletedFetchKeyRef.current = fetchKey;
          setData(swapss);
          setIsLoading(false);
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setError(e as Error);
          setIsLoading(false);
        }
      }
    };

    doFetch();

    return () => {
      controller.abort();
    };
  }, [fetchKey, where, allPages]);

  // Returns the fresh result so callers that need to act on it within the same async
  // function don't have to wait for React state to settle (closure-captured `data` is
  // stale right after `await refetch()`).
  const refetch = useCallback(async (): Promise<SwapsResponse | null> => {
    lastCompletedFetchKeyRef.current = "";

    setIsLoading(true);
    setError(null);

    try {
      const swapss = await querySwaps(where, allPages);
      setData(swapss);
      lastCompletedFetchKeyRef.current = fetchKey;
      return swapss;
    } catch (e) {
      setError(e as Error);
      return null;
    } finally {
      setIsLoading(false);
    }
  }, [where, fetchKey, allPages]);

  return { data, isLoading, error, refetch };
}

/** A swap wrapped as an ERC-721 by SwapPositionWrapper, with the NFT's tokenId and wrapper status. */
export type WrappedSwapEntity = SwapEntity & { tokenId: string; wrapStatus: "active" | "redeemed" };

/** The swaps `owner` holds (or, with `includeRedeemed`, held until redeeming) as wrapper NFTs on `chain`; see useWrappedSwaps. */
async function fetchWrappedSwaps(chain: string, owner: string, includeRedeemed: boolean): Promise<WrappedSwapEntity[]> {
  const chainLc = sanitizeGqlString(chain.toLowerCase());
  const statuses = includeRedeemed ? `status_in: ["active", "redeemed"]` : `status: "active"`;
  type Token = { tokenId: string; swapId: string; status: WrappedSwapEntity["wrapStatus"] };
  type Page = { items: Token[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  const where = `chain: "${chainLc}", currentOwner: "${sanitizeGqlString(owner.toLowerCase())}", ${statuses}`;
  // Walk every page (1000 rows each): a token dropped here can't be recovered by the swaps join.
  // The cap guards against a non-terminating cursor, as in querySwaps.
  const tokens: Token[] = [];
  let after: string | null = null;
  try {
    for (let i = 0; ; i++) {
      if (i >= 100) throw new Error("useWrappedSwaps: pagination exceeded safety cap (100 × 1000 rows)");
      const cursor: string = after ? `, after: "${sanitizeGqlString(after)}"` : "";
      const { wrappedPositions }: { wrappedPositions: Page } = await queryIndexer(`{
        wrappedPositions(where: { ${where} }, limit: 1000${cursor}) {
          items { tokenId swapId status }
          pageInfo { hasNextPage endCursor }
        }
      }`);
      tokens.push(...wrappedPositions.items);
      if (!wrappedPositions.pageInfo.hasNextPage || !wrappedPositions.pageInfo.endCursor) break;
      after = wrappedPositions.pageInfo.endCursor;
    }
  } catch (e) {
    if (isUnknownFieldError(e, "wrappedPositions")) return [];
    throw e;
  }
  if (tokens.length === 0) return [];

  const tokenBySwap = new Map(tokens.map(t => [t.swapId.toLowerCase(), t]));
  const inList = tokens.map(t => `"${sanitizeGqlString(t.swapId)}"`).join(", ");
  const { items } = await querySwaps(`where: { chain: "${chainLc}", swapId_in: [${inList}] }`, true);
  return items.flatMap(swap => {
    const token = tokenBySwap.get(swap.swapId.toLowerCase());
    return token ? [{ ...swap, tokenId: token.tokenId, wrapStatus: token.status }] : [];
  });
}

/**
 * Swaps whose wrapper NFT `owner` currently holds on `chain`. While wrapped, `swaps.buyer` is the
 * wrapper contract, so these never show up in a `buyer:` query — the indexer's `wrappedPositions`
 * table (updated on every ERC-721 Transfer) carries the beneficial owner instead. Only "active"
 * tokens are returned unless `includeRedeemed` is set: a redeemed NFT is burned, but its swap
 * stays owned by the wrapper, so history views need it to keep the closed position (and its
 * realized P&L) attributed to the holder who redeemed it — the burn Transfer isn't indexed, so
 * `currentOwner` still names them. Unwrapped swaps go back to the holder and show up under
 * `buyer`. An indexer that predates the table yields an empty list rather than an error.
 */
export function useWrappedSwaps({
  chain,
  owner,
  includeRedeemed = false,
}: {
  chain?: string;
  owner?: string;
  includeRedeemed?: boolean;
}) {
  const query = useQuery({
    queryKey: ["wrappedSwaps", chain?.toLowerCase(), owner?.toLowerCase(), includeRedeemed],
    queryFn: () => fetchWrappedSwaps(chain!, owner!, includeRedeemed),
    enabled: !!chain && !!owner,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return { data: query.data, isLoading: query.isLoading, error: query.error, refetch: query.refetch };
}

/** One chain's share of useSwapsAcrossChains. */
export interface ChainSwaps {
  /** Indexer chain name. */
  chain: string;
  /** Every swap the owner bought or holds as a wrapper NFT (redeemed ones included), once each. */
  swaps: SwapEntity[];
  priceByToken: Map<string, number>;
  decimalsByToken: Map<string, number>;
}

/**
 * `owner`'s swaps on each of `chains` (indexer chain names), held directly or as wrapper NFTs, with each
 * chain's token prices and decimals, so a view can total positions without the app's network.
 */
export function useSwapsAcrossChains(owner: string | undefined, chains: readonly string[]) {
  const chainList = useMemo(() => [...new Set(chains.map(c => c.toLowerCase()))].sort(), [chains]);
  const query = useQuery({
    queryKey: ["swapsAcrossChains", owner?.toLowerCase(), chainList],
    queryFn: () =>
      Promise.all(
        chainList.map(async (chain): Promise<ChainSwaps> => {
          const where = `where: { chain: "${sanitizeGqlString(chain)}", buyer: "${sanitizeGqlString(owner!.toLowerCase())}" }`;
          const [direct, wrapped, prices] = await Promise.all([
            querySwaps(where, true),
            fetchWrappedSwaps(chain, owner!, true),
            fetchTokenPricesUsd(chain),
          ]);
          const directIds = new Set(direct.items.map(s => s.swapId.toLowerCase()));
          const swaps = [...direct.items, ...wrapped.filter(s => !directIds.has(s.swapId.toLowerCase()))];
          return { chain, swaps, ...prices };
        }),
      ),
    enabled: !!owner && chainList.length > 0,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return { data: query.data, isLoading: query.isLoading, error: query.error as Error | null };
}

/**
 * Query LP collateral supply and withdrawal events.
 */
export function useLpEvents({
  chain,
  onBehalfOf,
  marketId,
}: { chain?: string; onBehalfOf?: string; marketId?: string } = {}) {
  const [data, setData] = useState<LpEventsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const lastCompletedFetchKeyRef = useRef<string>("");

  const fetchKey = `lp-${chain?.toLowerCase() || ""}-${onBehalfOf?.toLowerCase() || ""}-${marketId || ""}`;

  // Single filter set applied to BOTH the supplies and withdrawals queries below.
  const whereFilters = [
    chain ? `chain: "${sanitizeGqlString(chain.toLowerCase())}"` : "",
    // Indexer stores addresses lowercased — normalize or checksummed wagmi addresses match zero rows.
    onBehalfOf ? `onBehalfOf: "${sanitizeGqlString(onBehalfOf.toLowerCase())}"` : "",
    marketId ? `marketId: "${sanitizeGqlString(marketId)}"` : "",
  ]
    .filter(Boolean)
    .join(", ");

  const where = whereFilters ? `where: { ${whereFilters} }` : "";

  useEffect(() => {
    if (fetchKey === lastCompletedFetchKeyRef.current) return;

    const doFetch = async () => {
      setIsLoading(true);
      setError(null);

      // `txHash` postdates some deployed indexers. Retry without it on an
      // unknown-field rejection so an older deployment still lists events —
      // only the Transaction link degrades, the rest of the row is intact.
      const runQuery = (withTxHash: boolean) => {
        const txHashField = withTxHash ? " txHash" : "";
        return queryIndexer<{
          collateralSupplieds: LpEventsResponse;
          collateralTokenWithdrawns: LpEventsResponse;
        }>(`{
          collateralSupplieds(${where} orderBy: "timestamp", orderDirection: "desc") {
            items {
              id chain marketId token onBehalfOf caller amount
              sharesMinted sharePrice blockNumber timestamp${txHashField}
            }
            totalCount
          }
          collateralTokenWithdrawns(${where} orderBy: "timestamp", orderDirection: "desc") {
            items {
              id chain marketId token onBehalfOf caller amount
              sharesRedeemed sharePrice blockNumber timestamp${txHashField}
            }
            totalCount
          }
        }`);
      };

      try {
        // Fetch both supply and withdraw events
        const result = await runQuery(true).catch(e => {
          if (!isUnknownFieldError(e, "txHash")) throw e;
          return runQuery(false);
        });

        // Merge and sort by timestamp
        const supplies = (result.collateralSupplieds?.items ?? []).map(e => ({ ...e, type: "supply" as const }));
        const withdrawals = (result.collateralTokenWithdrawns?.items ?? []).map(e => ({
          ...e,
          type: "withdraw" as const,
        }));
        const merged = [...supplies, ...withdrawals].sort((a, b) => b.timestamp - a.timestamp);

        lastCompletedFetchKeyRef.current = fetchKey;
        setData({
          items: merged,
          totalCount:
            (result.collateralSupplieds?.totalCount ?? 0) + (result.collateralTokenWithdrawns?.totalCount ?? 0),
        });
        setIsLoading(false);
      } catch (e) {
        setError(e as Error);
        setIsLoading(false);
      }
    };

    doFetch();
  }, [fetchKey, where]);

  return { data, isLoading, error };
}

// ─── LP capital flows (cumulative supply / withdraw per market) ─────────────

export interface LpCapitalFlow {
  /** Σ collateral supplied by the account, in the swap token's base units. */
  supplied: bigint;
  /** Σ collateral withdrawn by the account, in the swap token's base units. */
  withdrawn: bigint;
  /** The pool's swap token. */
  token: string;
}

export interface LpCapitalFlowsResult {
  /** marketId (lowercased) → cumulative supplied/withdrawn for the account. */
  flows: Record<string, LpCapitalFlow>;
  isLoading: boolean;
  /** True when the indexer fetch failed — distinct from "no flows found". */
  error: boolean;
}

/** One indexed supply/withdraw event row, trimmed to the fields we sum. */
type FlowItem = { marketId: string; amount: string; token: string };

/** A paginated event-stream response from the indexer. */
type FlowConnection = {
  items: FlowItem[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

/**
 * Cumulative collateral an account has supplied to and withdrawn from each LP
 * pool, summed from indexed CollateralSupplied / CollateralTokenWithdrawn
 * events. Used to compute a money-weighted return on capital:
 *   netReturn = currentValue + withdrawn − supplied.
 *
 * Both event streams are fully paginated — these feed a P&L figure, so a
 * truncated sum would silently misreport return on capital. The common case
 * (< 1000 events) is still a single request per stream.
 */
export function useLpCapitalFlows(account: string | undefined, chain: string | undefined): LpCapitalFlowsResult {
  // Stored data is tagged with the fetch key it was loaded for. While the
  // inputs change but before the effect catches up, the consumer sees an empty
  // map + isLoading=true instead of the previous account's flows.
  const [state, setState] = useState<{ key: string; flows: Record<string, LpCapitalFlow>; error: boolean }>({
    key: "",
    flows: {},
    error: false,
  });
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = `lpflows-${account?.toLowerCase() || ""}-${chain?.toLowerCase() || ""}`;

  useEffect(() => {
    if (!account || !chain) {
      setState({ key: fetchKey, flows: {}, error: false });
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);

    const where = `chain: "${sanitizeGqlString(chain.toLowerCase())}", onBehalfOf: "${sanitizeGqlString(
      account.toLowerCase(),
    )}"`;

    // Walk every page of an event stream — 1000 rows per page, following the
    // cursor until exhausted. The page cap is a safety bound against an
    // unexpected non-terminating cursor; if we ever hit it with more pages
    // remaining we throw so `.catch` flips the hook into the error state,
    // rather than silently undercount the P&L sum.
    const fetchAll = async (entity: string): Promise<FlowItem[]> => {
      const all: FlowItem[] = [];
      let after: string | null = null;
      for (let page = 0; page < 100; page++) {
        const afterArg: string = after ? `, after: "${sanitizeGqlString(after)}"` : "";
        const result = await queryIndexer<Record<string, FlowConnection>>(`{
          ${entity}(where: { ${where} }, limit: 1000${afterArg}) {
            items { marketId amount token }
            pageInfo { hasNextPage endCursor }
          }
        }`);
        const conn: FlowConnection | undefined = result[entity];
        all.push(...(conn?.items ?? []));
        if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) return all;
        after = conn.pageInfo.endCursor;
      }
      throw new Error(`useLpCapitalFlows: ${entity} pagination exceeded safety cap (100 × 1000 rows)`);
    };

    Promise.all([fetchAll("collateralSupplieds"), fetchAll("collateralTokenWithdrawns")])
      .then(([supplies, withdrawals]) => {
        if (cancelled) return;
        const acc: Record<string, LpCapitalFlow> = {};
        const bucket = ({ marketId, token }: FlowItem): LpCapitalFlow => {
          const key = marketId.toLowerCase();
          if (!acc[key]) acc[key] = { supplied: 0n, withdrawn: 0n, token };
          return acc[key];
        };
        for (const it of supplies) bucket(it).supplied += BigInt(it.amount);
        for (const it of withdrawals) bucket(it).withdrawn += BigInt(it.amount);
        setState({ key: fetchKey, flows: acc, error: false });
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setState({ key: fetchKey, flows: {}, error: true });
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  // Treat stored data as stale (not just loading) until its key matches the
  // current inputs — never expose another account's flows under this one.
  const matched = state.key === fetchKey;
  return {
    flows: matched ? state.flows : {},
    isLoading: !matched || isLoading,
    error: matched ? state.error : false,
  };
}

/**
 * Query swap liquidation events.
 */
export function useLiquidations({
  chain,
  marketId,
  swapId,
}: { chain?: string; marketId?: string; swapId?: string } = {}) {
  const [data, setData] = useState<LiquidationsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const lastCompletedFetchKeyRef = useRef<string>("");

  const fetchKey = `liq-${chain?.toLowerCase() || ""}-${marketId || ""}-${swapId || ""}`;

  const whereClause = [
    chain ? `chain: "${sanitizeGqlString(chain.toLowerCase())}"` : "",
    marketId ? `marketId: "${sanitizeGqlString(marketId)}"` : "",
    swapId ? `swapId: "${sanitizeGqlString(swapId)}"` : "",
  ]
    .filter(Boolean)
    .join(", ");

  const where = whereClause ? `where: { ${whereClause} }` : "";

  useEffect(() => {
    if (fetchKey === lastCompletedFetchKeyRef.current) return;

    const doFetch = async () => {
      setIsLoading(true);
      setError(null);

      try {
        const result = await queryIndexer<{ swapLiquidateds: LiquidationsResponse }>(`{
          swapLiquidateds(${where} orderBy: "timestamp", orderDirection: "desc") {
            items {
              id chain marketId swapId liquidatedParty buyerLiquidated
              poolLiquidated collateralTransferred liquidator blockNumber timestamp
            }
            totalCount
          }
        }`);

        lastCompletedFetchKeyRef.current = fetchKey;
        setData(result.swapLiquidateds);
        setIsLoading(false);
      } catch (e) {
        setError(e as Error);
        setIsLoading(false);
      }
    };

    doFetch();
  }, [fetchKey, where]);

  return { data, isLoading, error };
}

// ─── Protocol activity feed (tools/activity) ────────────────────────────────

/**
 * `close` covers expiry, early exit and liquidation — every liquidation also emits SwapClosed. `take` and
 * `make` are the two sides of an order book fill, one row each; `bookCollateral` is an order book deposit,
 * withdrawal or claim.
 */
export type ActivityType = "buy" | "close" | "supply" | "withdraw" | "take" | "make" | "bookCollateral";

export type ActivitySwap = SwapEntity & { token: string; originalBuyer: string; createdTxHash: string };

/** One order book deposit, withdrawal or claim; `amount` is collateral-token units. */
export interface OrderBookCollateralEntity {
  id: string;
  book: string;
  expiry: number;
  account: string;
  kind: "deposit" | "withdraw" | "claim";
  amount: string;
  timestamp: number;
  txHash: string;
}

export interface ActivityRow {
  id: string;
  type: ActivityType;
  timestamp: number;
  /** Original buyer for swap rows, `onBehalfOf` for LP rows, the row's side for fills, `account` for book collateral. */
  user: string;
  /** The book's address on order book rows. */
  marketId: string;
  /** Empty on order book rows, whose amounts are USDC (`formatUsdc`). */
  token: string;
  /** Raw token units: `buyerCollateral` for swap rows, the moved `amount` for LP and book collateral rows, `notional` for fills. */
  collateral: string;
  /** Absent on close rows — the swaps table keeps no closing tx hash. */
  txHash?: string;
  /** The swap's CURRENT state, so a buy row reflects a later close. */
  swap?: ActivitySwap;
  fill?: OrderBookFillEntity;
  bookCollateral?: OrderBookCollateralEntity;
}

/** Accounts left out of the feed: the order book's market-making bot. Lowercased, as the indexer stores them. */
const ACTIVITY_EXCLUDED_ACCOUNTS = [ORDER_BOOK_MAKER_ACCOUNT];

export const ACTIVITY_PAGE_SIZE = 10;

/** Shared so `rows` keeps its identity while no page is loaded — consumers memoize on it. */
const NO_ACTIVITY_ROWS: ActivityRow[] = [];

interface ActivityPage {
  rows: ActivityRow[];
  after: string | null;
  hasMore: boolean;
}

async function fetchActivityPage<T>(
  entity: "swapss" | "collateralSupplieds" | "collateralTokenWithdrawns" | "orderBookFills" | "orderBookCollaterals",
  where: string,
  orderBy: string,
  fields: string,
  after: string | null,
  toRow: (item: T) => ActivityRow,
): Promise<ActivityPage> {
  const cursor = after ? `, after: "${sanitizeGqlString(after)}"` : "";
  const data = await queryIndexer<
    Record<string, { items: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }>
  >(`{
    ${entity}(where: { ${where} }, orderBy: "${orderBy}", orderDirection: "desc", limit: ${ACTIVITY_PAGE_SIZE}${cursor}) {
      items { ${fields} }
      pageInfo { hasNextPage endCursor }
    }
  }`);
  const page = data[entity];
  return { rows: page.items.map(toRow), after: page.pageInfo.endCursor, hasMore: page.pageInfo.hasNextPage };
}

const ACTIVITY_SWAP_FIELDS = `${SWAP_FIELDS} token originalBuyer createdTxHash`;
const ACTIVITY_LP_FIELDS = "id marketId token onBehalfOf amount timestamp txHash";

const swapRow = (type: "buy" | "close", swap: ActivitySwap): ActivityRow => ({
  id: `${type}-${swap.id}`,
  type,
  timestamp: type === "buy" ? swap.createdTimestamp : (swap.closedTimestamp ?? 0),
  user: swap.originalBuyer,
  marketId: swap.marketId,
  token: swap.token,
  collateral: swap.buyerCollateral,
  txHash: type === "buy" ? swap.createdTxHash : undefined,
  swap,
});

const lpRow = (type: "supply" | "withdraw", event: LpEvent): ActivityRow => ({
  id: `${type}-${event.id}`,
  type,
  timestamp: event.timestamp,
  user: event.onBehalfOf,
  marketId: event.marketId,
  token: event.token,
  collateral: event.amount,
  txHash: event.txHash,
});

const fillRow = (type: "take" | "make", fill: OrderBookFillEntity): ActivityRow => ({
  id: `${type}-${fill.id}`,
  type,
  timestamp: fill.timestamp,
  user: type === "take" ? fill.taker : fill.maker,
  marketId: fill.book,
  token: "",
  collateral: fill.notional,
  txHash: fill.txHash,
  fill,
});

const bookCollateralRow = (event: OrderBookCollateralEntity): ActivityRow => ({
  id: `bookCollateral-${event.id}`,
  type: "bookCollateral",
  timestamp: event.timestamp,
  user: event.account,
  marketId: event.book,
  token: "",
  collateral: event.amount,
  txHash: event.txHash,
  bookCollateral: event,
});

interface ActivityFilter {
  chain: string;
  /** Lowercased wallet, or "" for everyone. Matched against the same column the row shows as its user. */
  user: string;
  /** Lowercased order book addresses on `chain`; the book tables have no chain column. */
  books: string[];
}

const EXCLUDED_ACCOUNTS_GQL = ACTIVITY_EXCLUDED_ACCOUNTS.map(a => `"${a}"`).join(", ");

const activityWhere = ({ chain, user }: ActivityFilter, userField: string, extra = "") =>
  [`chain: "${chain}"`, user ? `${userField}: "${user}"` : "", `${userField}_not_in: [${EXCLUDED_ACCOUNTS_GQL}]`, extra]
    .filter(Boolean)
    .join(", ");

const bookWhere = ({ user, books }: ActivityFilter, userField: string) =>
  [
    `book_in: [${books.map(b => `"${b}"`).join(", ")}]`,
    user ? `${userField}: "${user}"` : "",
    `${userField}_not_in: [${EXCLUDED_ACCOUNTS_GQL}]`,
  ]
    .filter(Boolean)
    .join(", ");

const NO_ACTIVITY_PAGE: ActivityPage = { rows: [], after: null, hasMore: false };

const ACTIVITY_BOOK_COLLATERAL_FIELDS = "id book expiry account kind amount timestamp txHash";

/**
 * An order book stream's page: empty on a chain without books, and on an indexer that predates the order
 * book tables, so the SwapCore streams merged beside it still load.
 */
async function fetchBookActivityPage<T>(
  filter: ActivityFilter,
  entity: "orderBookFills" | "orderBookCollaterals",
  userField: string,
  fields: string,
  after: string | null,
  toRow: (item: T) => ActivityRow,
): Promise<ActivityPage> {
  if (filter.books.length === 0) return NO_ACTIVITY_PAGE;
  try {
    return await fetchActivityPage<T>(entity, bookWhere(filter, userField), "timestamp", fields, after, toRow);
  } catch (e) {
    if (isUnknownFieldError(e, entity)) return NO_ACTIVITY_PAGE;
    throw e;
  }
}

const ACTIVITY_SOURCES: Record<ActivityType, (filter: ActivityFilter, after: string | null) => Promise<ActivityPage>> =
  {
    buy: (filter, after) =>
      fetchActivityPage<ActivitySwap>(
        "swapss",
        activityWhere(filter, "originalBuyer"),
        "createdTimestamp",
        ACTIVITY_SWAP_FIELDS,
        after,
        s => swapRow("buy", s),
      ),
    close: (filter, after) =>
      fetchActivityPage<ActivitySwap>(
        "swapss",
        activityWhere(filter, "originalBuyer", `status_not: "open"`),
        "closedTimestamp",
        ACTIVITY_SWAP_FIELDS,
        after,
        s => swapRow("close", s),
      ),
    supply: (filter, after) =>
      fetchActivityPage<LpEvent>(
        "collateralSupplieds",
        activityWhere(filter, "onBehalfOf"),
        "timestamp",
        ACTIVITY_LP_FIELDS,
        after,
        e => lpRow("supply", e),
      ),
    withdraw: (filter, after) =>
      fetchActivityPage<LpEvent>(
        "collateralTokenWithdrawns",
        activityWhere(filter, "onBehalfOf"),
        "timestamp",
        ACTIVITY_LP_FIELDS,
        after,
        e => lpRow("withdraw", e),
      ),
    // A fill is a row per side not held by an excluded account: the bot's fills show only the other side's.
    take: (filter, after) =>
      fetchBookActivityPage<OrderBookFillEntity>(filter, "orderBookFills", "taker", ORDER_BOOK_FILL_FIELDS, after, f =>
        fillRow("take", f),
      ),
    make: (filter, after) =>
      fetchBookActivityPage<OrderBookFillEntity>(filter, "orderBookFills", "maker", ORDER_BOOK_FILL_FIELDS, after, f =>
        fillRow("make", f),
      ),
    bookCollateral: (filter, after) =>
      fetchBookActivityPage<OrderBookCollateralEntity>(
        filter,
        "orderBookCollaterals",
        "account",
        ACTIVITY_BOOK_COLLATERAL_FIELDS,
        after,
        bookCollateralRow,
      ),
  };

interface ActivityStream {
  type: ActivityType;
  buffer: ActivityRow[];
  after: string | null;
  hasMore: boolean;
}

/**
 * Newest ACTIVITY_PAGE_SIZE rows across all streams. Every stream is first topped up to a full
 * page (or exhausted), so the merged head is exact without fetching anything beyond it.
 */
async function takeActivityPage(streams: ActivityStream[], filter: ActivityFilter): Promise<ActivityRow[]> {
  const pending = streams.filter(s => s.hasMore && s.buffer.length < ACTIVITY_PAGE_SIZE);
  const pages = await Promise.all(pending.map(s => ACTIVITY_SOURCES[s.type](filter, s.after)));
  // Commit only once every source has answered: a failed top-up leaves no stream advanced, and a
  // straggler from a rejected batch can never append after a retry has re-fetched its cursor.
  pending.forEach((s, i) => {
    s.buffer.push(...pages[i].rows);
    s.after = pages[i].after;
    s.hasMore = pages[i].hasMore;
  });
  const rows: ActivityRow[] = [];
  while (rows.length < ACTIVITY_PAGE_SIZE) {
    let next: ActivityStream | undefined;
    for (const s of streams) {
      if (s.buffer.length > 0 && (!next || s.buffer[0].timestamp > next.buffer[0].timestamp)) next = s;
    }
    if (!next) break;
    rows.push(next.buffer.shift()!);
  }
  return rows;
}

/**
 * SwapCore and order book (`books`, on the same chain) activity on `chain`, optionally narrowed to one
 * wallet, newest first, ACTIVITY_PAGE_SIZE rows per page. Each source is read with its own keyset cursor
 * and merged client-side; visited pages are kept so `prev` is free.
 */
export function useActivityFeed(
  chain: string | undefined,
  types: readonly ActivityType[],
  user?: string,
  books: readonly string[] = [],
) {
  const [pages, setPages] = useState<ActivityRow[][]>([]);
  const [pageIndex, setPageIndex] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const streamsRef = useRef<ActivityStream[]>([]);
  // Only the latest reset may write: a slow page for a previous chain/filter is discarded.
  const genRef = useRef(0);

  const chainKey = sanitizeGqlString(chain?.toLowerCase() ?? "");
  const userKey = sanitizeGqlString(user?.toLowerCase() ?? "");
  const typesKey = types.join(",");
  const booksKey = books.map(b => sanitizeGqlString(b.toLowerCase())).join(",");

  const loadPage = useCallback(
    async (gen: number) => {
      setIsLoading(true);
      setError(null);
      try {
        const rows = await takeActivityPage(streamsRef.current, {
          chain: chainKey,
          user: userKey,
          books: booksKey ? booksKey.split(",") : [],
        });
        if (gen !== genRef.current) return false;
        setPages(prev => [...prev, rows]);
        setHasMore(streamsRef.current.some(s => s.buffer.length > 0 || s.hasMore));
        return true;
      } catch (e) {
        if (gen === genRef.current) setError(e as Error);
        return false;
      } finally {
        if (gen === genRef.current) setIsLoading(false);
      }
    },
    [chainKey, userKey, booksKey],
  );

  const refresh = useCallback(() => {
    const gen = ++genRef.current;
    streamsRef.current = (typesKey ? (typesKey.split(",") as ActivityType[]) : []).map(type => ({
      type,
      buffer: [],
      after: null,
      hasMore: true,
    }));
    setPages([]);
    setPageIndex(0);
    setHasMore(false);
    if (!chainKey || streamsRef.current.length === 0) {
      setIsLoading(false);
      return;
    }
    loadPage(gen);
  }, [chainKey, typesKey, loadPage]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const next = useCallback(async () => {
    if (isLoading) return;
    if (pageIndex + 1 < pages.length) {
      setPageIndex(pageIndex + 1);
      return;
    }
    if (hasMore && (await loadPage(genRef.current))) setPageIndex(pageIndex + 1);
  }, [isLoading, pageIndex, pages.length, hasMore, loadPage]);

  const prev = useCallback(() => setPageIndex(i => Math.max(0, i - 1)), []);

  return {
    rows: pages[pageIndex] ?? NO_ACTIVITY_ROWS,
    pageIndex,
    hasPrev: pageIndex > 0,
    hasNext: pageIndex + 1 < pages.length || hasMore,
    next,
    prev,
    refresh,
    isLoading,
    error,
  };
}

// ─── Protocol Metrics ─────────────────────────────────────────────────────────

export interface ProtocolMetricsData {
  totalSwaps: bigint;
  activeSwaps: bigint;
  marketsCount: bigint;
  totalLiquidations: bigint;
  earlyExitCount: bigint;
  // USD metrics (aggregated across all tokens)
  openInterestUsd: number;
  totalVolumeUsd: number;
  weightedVolumeUsd: number;
  totalSettlementVolumeUsd: number;
  totalProtocolFeesUsd: number;
  totalCreatorFeesUsd: number;
  /** Market creation fees delivered to the multisig, priced at event time.
   *  0 when the deployed indexer schema predates the column. */
  totalCreationFeesUsd: number;
  totalLpDepositedUsd: number;
  totalLpWithdrawnUsd: number;
  liquidationVolumeUsd: number;
}

export interface TokenMetricsData {
  chain: string;
  token: string;
  decimals: number;
  totalVolume: bigint;
  openInterest: bigint;
  totalProtocolFees: bigint;
  totalCreatorFees: bigint;
  totalLpDeposited: bigint;
  totalLpWithdrawn: bigint;
  totalEarlyExitFees: bigint;
  totalSettlementVolume: bigint;
  liquidationVolume: bigint;
  lockedCollateral: bigint;
  weightedVolume: bigint;
}

export interface ProtocolMetricsResult {
  protocol: ProtocolMetricsData;
  tokens: TokenMetricsData[];
  uniqueBuyers: number;
  uniqueLps: number;
}

export interface AllowlistedProtocolMetrics extends ProtocolMetricsResult {
  /** Distinct wallets in either role — a union, so someone who both buys and LPs counts once. */
  uniqueUsers: number;
  /** Each of those wallets' first active day in either role, by lowercased address. */
  userFirstDay: ReadonlyMap<string, number>;
  /**
   * False when a listed collateral token carrying activity has no usable price snapshot.
   * The USD figures derived from a price (see the hook doc) are then incomplete, and the
   * page shows "—" for them rather than a total that silently omits a token.
   */
  pricedUsdAvailable: boolean;
  /**
   * The same, scoped to market-creation fees, which resolve decimals and price through
   * their own lookups and so fail independently — see the hook body. Gates only the
   * creation-fee and protocol-revenue figures. Every fee token is valued, native ETH
   * included, so this is false only on a genuine failure: no price snapshot for the fee
   * token yet, or a `decimals()` read that did not come back.
   */
  creationFeesUsdAvailable: boolean;
  /** Every allowlisted swap's open interval and notional (current price snapshot), for time-weighted open interest. */
  swapOpenIntervals: SwapOpenInterval[];
}

export interface SwapOpenInterval {
  /** The address that opened the swap. */
  buyer: string;
  createdTimestamp: number;
  /** Null while open (the indexer's "open" status, which includes matured-but-unsettled). */
  closedTimestamp: number | null;
  notionalUsd: number;
}

const EMPTY_PROTOCOL_METRICS: ProtocolMetricsData = {
  totalSwaps: 0n,
  activeSwaps: 0n,
  marketsCount: 0n,
  totalLiquidations: 0n,
  earlyExitCount: 0n,
  openInterestUsd: 0,
  totalVolumeUsd: 0,
  weightedVolumeUsd: 0,
  totalSettlementVolumeUsd: 0,
  totalProtocolFeesUsd: 0,
  totalCreatorFeesUsd: 0,
  totalCreationFeesUsd: 0,
  totalLpDepositedUsd: 0,
  totalLpWithdrawnUsd: 0,
  liquidationVolumeUsd: 0,
};

const DAY_SECONDS = 86_400;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Canonical WETH per indexer chain — DeFiLlama has no entry for native ETH, so a fee paid
 * in it is priced through WETH instead. Mirrors WETH_BY_CHAIN in
 * packages/indexer/src/swapCore.ts, which is the basis the indexer's own
 * MarketCreationFeeCollected handler uses; keep the two in step or this page and the
 * indexer's totalCreationFeesUsd disagree on the same fee.
 */
const WETH_BY_INDEXER_CHAIN: Record<string, string> = {
  mainnet: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  sepolia: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  base: "0x4200000000000000000000000000000000000006",
};

/** ERC20 decimals are immutable, so one read per token lasts the session. */
const decimalsCache = new Map<string, number>();

/**
 * On-chain `decimals()` for a token the indexer has no `tokenMetrics` row for — the case
 * for a token used only to pay market-creation fees. Uses the app's configured transport
 * for that chain, so it works for chains other than the wallet's. Null on any failure;
 * callers withhold the figure rather than valuing it wrong.
 */
async function fetchTokenDecimals(chain: string, token: string): Promise<number | null> {
  const key = `${chain}-${token.toLowerCase()}`;
  const cached = decimalsCache.get(key);
  if (cached !== undefined) return cached;

  const chainId = chainIdFromIndexerName(chain);
  if (chainId === undefined) return null;
  try {
    // INDEXER_CHAIN_NAMES is keyed by the same viem chains the wagmi config is built from,
    // so the id is always one of its own; the cast just satisfies the literal-union param.
    const client = getPublicClient(wagmiConfig, {
      chainId: chainId as (typeof wagmiConfig)["chains"][number]["id"],
    });
    if (!client) return null;
    const decimals = await client.readContract({
      address: token as `0x${string}`,
      abi: erc20Abi,
      functionName: "decimals",
    });
    decimalsCache.set(key, Number(decimals));
    return Number(decimals);
  } catch {
    return null;
  }
}

/**
 * Allowlist-scoped protocol totals plus the daily series behind the charts.
 *
 * The indexer's `protocolMetrics` / `protocolMetricsDaily` tables are one pre-summed row
 * per chain with no token dimension, so a dev/mock token cannot be filtered back out of
 * them — kUSD reached every count and every chart through those two tables. Everything
 * here is re-derived from per-market and per-token rows restricted to the swap tokens in
 * `token_whitelist.json`, so an unlisted token reaches no figure on the page.
 *
 * Scope is the requested chain, or every chain with allowlist entries. A chain with none
 * contributes nothing.
 *
 * Pricing has two bases. Volume, weighted volume and liquidation volume come from
 * `marketMetricsDaily`, whose USD columns were computed at event time. The rest — fees,
 * LP flows, settlement volume, open interest — have no stored USD at token grain and are
 * valued at the indexer's current price snapshot: correct for open interest, which is a
 * stock, and an approximation for the cumulative flows that holds while the allowlist is
 * dollar-pegged. A listed token with activity but no price flips `pricedUsdAvailable`.
 *
 * Market-creation fees are the exception to the allowlist. The fee token is admin policy,
 * not creator input, so there is nothing to screen: every fee on an in-scope chain counts,
 * valued on its own token the way the indexer values it — native ETH through the chain's
 * canonical WETH, an ERC20 through its own decimals and snapshot.
 *
 * Buyers are counted from `swaps.originalBuyer`, the address that opened the position.
 * `swaps.buyer` follows ownership — a transfer overwrites it, and while a position is
 * wrapped it is the SwapPositionWrapper contract rather than any user — so it is never
 * the right field for a buyer count.
 *
 * `daily` populates only the fields the charts read: openInterestUsd,
 * totalProtocolFeesUsd, totalCreationFeesUsd, weightedVolumeUsd, plus
 * totalSwaps / totalVolumeUsd / liquidationVolumeUsd. Cumulative fields are a running
 * total, matching the snapshot semantics the protocol daily table used to provide.
 */
export function useAllowlistedProtocolMetrics(chain?: string) {
  const [data, setData] = useState<AllowlistedProtocolMetrics | null>(null);
  const [daily, setDaily] = useState<DailyMetricsPoint[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  // Bumped by every refetch (and on effect cleanup); a response only commits if it is still current.
  const requestGenRef = useRef(0);

  const fetchKey = chain?.toLowerCase() || "";

  const refetch = useCallback(async () => {
    const gen = ++requestGenRef.current;
    setIsLoading(true);
    setError(null);

    // chain → listed tokens, narrowed to the requested chain when one is given.
    const scope = new Map<string, ReadonlySet<string>>();
    for (const [scopeChain, tokens] of WHITELISTED_TOKENS_BY_INDEXER_CHAIN) {
      if (!fetchKey || scopeChain === fetchKey) scope.set(scopeChain, tokens);
    }
    if (scope.size === 0) {
      setData({
        protocol: EMPTY_PROTOCOL_METRICS,
        tokens: [],
        uniqueBuyers: 0,
        uniqueLps: 0,
        uniqueUsers: 0,
        userFirstDay: new Map(),
        pricedUsdAvailable: true,
        creationFeesUsdAvailable: true,
        swapOpenIntervals: [],
      });
      setDaily([]);
      setIsLoading(false);
      return;
    }

    // A token listed on one chain must not be counted on another that shares the address
    // (cbBTC is the same address on mainnet and Base), so every row is re-checked as a pair.
    const listed = (rowChain: string, token: string) =>
      scope.get(rowChain.toLowerCase())?.has(token.toLowerCase()) ?? false;

    const inList = (values: string[]) => values.map(value => `"${sanitizeGqlString(value)}"`).join(", ");
    const chainIn = `chain_in: [${inList([...scope.keys()])}]`;
    // Addresses are stored lowercased; getWhitelistedTokens already lowercases the file.
    const allTokens = [...new Set([...scope.values()].flatMap(tokens => [...tokens]))];
    const tokenIn = `token_in: [${inList(allTokens)}]`;

    try {
      const [marketRows, swapRows, suppliedRows, withdrawnRows, creationFeeRows, singletons] = await Promise.all([
        fetchAllIndexerPages<{ chain: string; marketId: string; swapToken: string }>(
          "marketCreateds",
          `${chainIn}, swapToken_in: [${inList(allTokens)}]`,
          "timestamp",
          "chain marketId swapToken",
        ),
        // `originalBuyer` is the address that opened the position and is never mutated.
        // `swaps.buyer` follows ownership — a transfer overwrites it, and while a position
        // is wrapped it is the SwapPositionWrapper contract — so it cannot count buyers.
        fetchAllIndexerPages<{
          chain: string;
          token: string;
          originalBuyer: string;
          status: string;
          notionalAmount: string;
          createdTimestamp: number;
          closedTimestamp: number | null;
        }>(
          "swapss",
          `${chainIn}, ${tokenIn}`,
          "createdTimestamp",
          "chain token originalBuyer status notionalAmount createdTimestamp closedTimestamp",
        ),
        fetchAllIndexerPages<{ chain: string; token: string; onBehalfOf: string; timestamp: number }>(
          "collateralSupplieds",
          `${chainIn}, ${tokenIn}`,
          "timestamp",
          "chain token onBehalfOf timestamp",
        ),
        fetchAllIndexerPages<{ chain: string; token: string; onBehalfOf: string; timestamp: number }>(
          "collateralTokenWithdrawns",
          `${chainIn}, ${tokenIn}`,
          "timestamp",
          "chain token onBehalfOf timestamp",
        ),
        // The creation fee is charged in its own token, not the market's collateral, so a
        // market on an unlisted collateral still yields real revenue. Deliberately NOT
        // filtered on feeToken: a fee this page cannot value must withhold the figure, not
        // shrink it silently. SwapCore accepts native ETH (feeToken == address(0), which no
        // token allowlist can carry) as well as an ERC20, so dropping those server-side
        // would under-report with no way to tell.
        fetchAllIndexerPages<{ chain: string; feeToken: string; feeAmount: string; timestamp: number }>(
          "marketCreationFeeCollecteds",
          chainIn,
          "timestamp",
          "chain feeToken feeAmount timestamp",
        ),
        queryIndexer<{
          tokenMetricss: { items: any[] };
          tokenPriceSnapshots: { items: { chain: string; token: string; priceUsd: number }[] };
        }>(`{
          tokenMetricss(where: { ${chainIn}, ${tokenIn} }, limit: 1000) {
            items {
              chain token decimals totalVolume openInterest totalProtocolFees totalCreatorFees
              totalLpDeposited totalLpWithdrawn totalEarlyExitFees
              totalSettlementVolume liquidationVolume lockedCollateral weightedVolume
            }
          }
          tokenPriceSnapshots(where: { ${chainIn}, ${tokenIn} }, limit: 1000) {
            items { chain token priceUsd }
          }
        }`),
      ]);

      const tokenRows = (singletons.tokenMetricss?.items ?? []).filter((row: any) => listed(row.chain, row.token));
      const decimalsByToken = new Map<string, number>();
      const priceByToken = new Map<string, number>();
      for (const row of tokenRows) {
        decimalsByToken.set(`${row.chain}-${row.token.toLowerCase()}`, Number(row.decimals));
      }
      for (const row of singletons.tokenPriceSnapshots?.items ?? []) {
        if (listed(row.chain, row.token))
          priceByToken.set(`${row.chain}-${row.token.toLowerCase()}`, Number(row.priceUsd ?? 0));
      }

      // ── Market-creation fee valuation ─────────────────────────────────────
      // The fee is protocol revenue whatever it is denominated in, and its token is policy,
      // not creator input: SwapCore reads admin.CREATE_MARKET_FEE_TOKEN() and reverts E154
      // on a caller whose expectedFeeToken disagrees. So the collateral allowlist has
      // nothing to protect here, and gating on it would blank the figure outright the day
      // admin switches the fee to native ETH. Value each fee exactly as the indexer's
      // MarketCreationFeeCollected handler does (packages/indexer/src/swapCore.ts):
      // native ETH at 18 decimals priced through the chain's canonical WETH, an ERC20 at
      // its own decimals and its own snapshot.
      const feeBases = creationFeeRows.map(row => {
        const rowChain = row.chain.toLowerCase();
        const feeToken = row.feeToken.toLowerCase();
        const isNative = feeToken === ZERO_ADDRESS;
        return {
          row,
          rowChain,
          feeToken,
          isNative,
          decimalsKey: `${rowChain}-${feeToken}`,
          priceKey: `${rowChain}-${isNative ? (WETH_BY_INDEXER_CHAIN[rowChain] ?? feeToken) : feeToken}`,
        };
      });

      // The handler reads an ERC20 fee token's decimals on-chain without persisting them,
      // so a fee-only token has no tokenMetrics row to take them from. Immutable and
      // cached: one read per token per session, and usually none at all.
      const feeDecimals = new Map<string, number>();
      const feePrices = new Map<string, number>();
      for (const base of feeBases) {
        if (base.isNative) feeDecimals.set(base.decimalsKey, 18);
        const known = decimalsByToken.get(base.decimalsKey);
        if (known !== undefined) feeDecimals.set(base.decimalsKey, known);
        const knownPrice = priceByToken.get(base.priceKey);
        if (knownPrice !== undefined) feePrices.set(base.priceKey, knownPrice);
      }

      const missingDecimals = [...new Set(feeBases.map(b => b.decimalsKey).filter(key => !feeDecimals.has(key)))];
      // WETH and any off-allowlist fee token are outside the snapshot query above, which is
      // scoped to listed tokens — fetch just the ones the fees actually reference.
      const missingPrices = [...new Set(feeBases.map(b => b.priceKey).filter(key => !feePrices.has(key)))];
      await Promise.all([
        ...missingDecimals.map(async key => {
          const separator = key.indexOf("-");
          const decimals = await fetchTokenDecimals(key.slice(0, separator), key.slice(separator + 1));
          if (decimals !== null) feeDecimals.set(key, decimals);
        }),
        missingPrices.length
          ? queryIndexer<{ tokenPriceSnapshots: { items: { chain: string; token: string; priceUsd: number }[] } }>(`{
              tokenPriceSnapshots(where: {
                chain_in: [${inList([...new Set(missingPrices.map(key => key.slice(0, key.indexOf("-"))))])}],
                token_in: [${inList([...new Set(missingPrices.map(key => key.slice(key.indexOf("-") + 1)))])}]
              }, limit: 1000) {
                items { chain token priceUsd }
              }
            }`).then(result => {
              for (const row of result.tokenPriceSnapshots?.items ?? []) {
                feePrices.set(`${row.chain.toLowerCase()}-${row.token.toLowerCase()}`, Number(row.priceUsd ?? 0));
              }
            })
          : Promise.resolve(),
      ]);

      // Valued at the current snapshot. Null means "cannot value" — never $0, since a
      // transient DeFiLlama zero must not read as "this token contributed nothing".
      const valueUsd = (rowChain: string, token: string, raw: bigint): number | null => {
        if (raw === 0n) return 0;
        const key = `${rowChain}-${token.toLowerCase()}`;
        const decimals = decimalsByToken.get(key);
        const price = priceByToken.get(key) ?? 0;
        if (decimals === undefined || price <= 0) return null;
        return Number(formatUnits(raw, decimals)) * price;
      };

      // Two availability flags rather than one: creation fees resolve decimals and price
      // through their own lookups, which fail on their own (RPC down, a fee token with no
      // snapshot yet), and a fee that cannot be valued must not blank open interest, LP
      // flows and the collateral figures alongside it.
      let pricedUsdAvailable = true;
      let creationFeesUsdAvailable = true;
      const priceUsdOf = (rowChain: string, token: string, raw: bigint): number => {
        const value = valueUsd(rowChain, token, raw);
        if (value === null) {
          pricedUsdAvailable = false;
          return 0;
        }
        return value;
      };
      const creationFeeUsdOf = (base: (typeof feeBases)[number], raw: bigint): number => {
        if (raw === 0n) return 0;
        const decimals = feeDecimals.get(base.decimalsKey);
        const price = feePrices.get(base.priceKey) ?? 0;
        if (decimals === undefined || price <= 0) {
          creationFeesUsdAvailable = false;
          return 0;
        }
        return Number(formatUnits(raw, decimals)) * price;
      };

      const allowlistedMarkets = marketRows.filter(row => listed(row.chain, row.swapToken));
      const marketKeys = new Set(allowlistedMarkets.map(row => `${row.chain}-${row.marketId.toLowerCase()}`));
      const marketIds = [...new Set(allowlistedMarkets.map(row => row.marketId.toLowerCase()))];

      // Both of these are scoped by the market set discovered above, so they can only run
      // once it is known — skip the round trips entirely when it is empty.
      const [dailyRows, protocolFeeRows] = marketIds.length
        ? await Promise.all([
            fetchAllIndexerPages<{
              chain: string;
              marketId: string;
              dayTimestamp: number;
              swapsOpened: number;
              earlyExitsCount: number;
              liquidationsCount: number;
              volumeOpenedUsd: number;
              weightedVolumeOpenedUsd: number;
              liquidationVolumeUsd: number;
            }>(
              "marketMetricsDailys",
              `${chainIn}, marketId_in: [${inList(marketIds)}]`,
              "dayTimestamp",
              "chain marketId dayTimestamp swapsOpened earlyExitsCount liquidationsCount volumeOpenedUsd weightedVolumeOpenedUsd liquidationVolumeUsd",
            ).then(rows => rows.filter(row => marketKeys.has(`${row.chain}-${row.marketId.toLowerCase()}`))),
            // `swaps.protocolFee` is the GROSS fee pulled from the buyer: Utils.distributeProtocolFee
            // carves the creator's share out of it, and refunds the whole remainder (emitting
            // ProtocolFeeForegone, no Collected event) when the multisig cannot receive. Only
            // ProtocolFeeCollected.feeAmount is what the protocol actually kept, and it is the same
            // source behind the overview's Protocol Fees, so the chart and the card agree.
            fetchAllIndexerPages<{ chain: string; marketId: string; feeAmount: string; timestamp: number }>(
              "protocolFeeCollecteds",
              `${chainIn}, marketId_in: [${inList(marketIds)}]`,
              "timestamp",
              "chain marketId feeAmount timestamp",
            ).then(rows => rows.filter(row => marketKeys.has(`${row.chain}-${row.marketId.toLowerCase()}`))),
          ])
        : [[], []];

      // Fee rows carry a market, not a token — price them through the market's collateral.
      const tokenByMarket = new Map(
        allowlistedMarkets.map(row => [`${row.chain}-${row.marketId.toLowerCase()}`, row.swapToken.toLowerCase()]),
      );

      const swaps = swapRows.filter(row => listed(row.chain, row.token));
      const supplied = suppliedRows.filter(row => listed(row.chain, row.token));
      const withdrawn = withdrawnRows.filter(row => listed(row.chain, row.token));

      const protocol: ProtocolMetricsData = { ...EMPTY_PROTOCOL_METRICS };
      protocol.marketsCount = BigInt(allowlistedMarkets.length);
      protocol.activeSwaps = BigInt(swaps.filter(row => row.status === "open").length);
      for (const row of dailyRows) {
        protocol.totalSwaps += BigInt(row.swapsOpened ?? 0);
        protocol.earlyExitCount += BigInt(row.earlyExitsCount ?? 0);
        protocol.totalLiquidations += BigInt(row.liquidationsCount ?? 0);
        protocol.totalVolumeUsd += Number(row.volumeOpenedUsd) || 0;
        protocol.weightedVolumeUsd += Number(row.weightedVolumeOpenedUsd) || 0;
        protocol.liquidationVolumeUsd += Number(row.liquidationVolumeUsd) || 0;
      }

      const tokens: TokenMetricsData[] = tokenRows.map((row: any) => ({
        chain: row.chain,
        token: row.token,
        decimals: Number(row.decimals),
        totalVolume: BigInt(row.totalVolume),
        openInterest: BigInt(row.openInterest),
        totalProtocolFees: BigInt(row.totalProtocolFees),
        totalCreatorFees: BigInt(row.totalCreatorFees),
        totalLpDeposited: BigInt(row.totalLpDeposited),
        totalLpWithdrawn: BigInt(row.totalLpWithdrawn),
        totalEarlyExitFees: BigInt(row.totalEarlyExitFees),
        totalSettlementVolume: BigInt(row.totalSettlementVolume),
        liquidationVolume: BigInt(row.liquidationVolume),
        lockedCollateral: BigInt(row.lockedCollateral),
        weightedVolume: BigInt(row.weightedVolume),
      }));

      for (const token of tokens) {
        protocol.openInterestUsd += priceUsdOf(token.chain, token.token, token.openInterest);
        protocol.totalSettlementVolumeUsd += priceUsdOf(token.chain, token.token, token.totalSettlementVolume);
        protocol.totalProtocolFeesUsd += priceUsdOf(token.chain, token.token, token.totalProtocolFees);
        protocol.totalCreatorFeesUsd += priceUsdOf(token.chain, token.token, token.totalCreatorFees);
        protocol.totalLpDepositedUsd += priceUsdOf(token.chain, token.token, token.totalLpDeposited);
        protocol.totalLpWithdrawnUsd += priceUsdOf(token.chain, token.token, token.totalLpWithdrawn);
      }
      for (const base of feeBases) {
        protocol.totalCreationFeesUsd += creationFeeUsdOf(base, BigInt(base.row.feeAmount));
      }

      // Distinct wallets, not the indexer's uniqueUser rows: those are keyed per chain, so a
      // wallet active on two chains counts twice there. A buyer is whoever opened the
      // position; receiving one by transfer, or holding the wrapper NFT, does not count.
      const buyerFirstDay = new Map<string, number>();
      for (const row of swaps) {
        const address = row.originalBuyer.toLowerCase();
        const day = toDayBucket(Number(row.createdTimestamp));
        buyerFirstDay.set(address, Math.min(buyerFirstDay.get(address) ?? day, day));
      }
      const lpFirstDay = new Map<string, number>();
      for (const row of [...supplied, ...withdrawn]) {
        const address = row.onBehalfOf.toLowerCase();
        const day = toDayBucket(Number(row.timestamp));
        lpFirstDay.set(address, Math.min(lpFirstDay.get(address) ?? day, day));
      }

      // ── Daily series ────────────────────────────────────────────────────────
      const weightedVolumeByDay = new Map<number, number>();
      const volumeByDay = new Map<number, number>();
      const liquidationVolumeByDay = new Map<number, number>();
      const swapsByDay = new Map<number, number>();
      const add = (map: Map<number, number>, day: number, value: number) => map.set(day, (map.get(day) ?? 0) + value);
      for (const row of dailyRows) {
        const day = Number(row.dayTimestamp);
        add(weightedVolumeByDay, day, Number(row.weightedVolumeOpenedUsd) || 0);
        add(volumeByDay, day, Number(row.volumeOpenedUsd) || 0);
        add(liquidationVolumeByDay, day, Number(row.liquidationVolumeUsd) || 0);
        add(swapsByDay, day, Number(row.swapsOpened) || 0);
      }
      const protocolFeeByDay = new Map<number, number>();
      for (const row of protocolFeeRows) {
        const token = tokenByMarket.get(`${row.chain}-${row.marketId.toLowerCase()}`);
        if (!token) continue;
        add(
          protocolFeeByDay,
          toDayBucket(Number(row.timestamp)),
          priceUsdOf(row.chain, token, BigInt(row.feeAmount || 0)),
        );
      }
      const creationFeeByDay = new Map<number, number>();
      for (const base of feeBases) {
        add(
          creationFeeByDay,
          toDayBucket(Number(base.row.timestamp)),
          creationFeeUsdOf(base, BigInt(base.row.feeAmount || 0)),
        );
      }

      // Open interest is a stock, so it enters as a signed delta — notional on the day a
      // swap opens, negated on the day it closes — and comes back out of the cumulative
      // sweep below. Every series here is delta-then-cumsum for the same reason: the sweep
      // stays linear in days + rows rather than re-scanning every swap once per day.
      const openInterestDelta = new Map<number, number>();
      const swapOpenIntervals: SwapOpenInterval[] = [];
      for (const row of swaps) {
        const notionalUsd = priceUsdOf(row.chain, row.token, BigInt(row.notionalAmount || 0));
        add(openInterestDelta, toDayBucket(Number(row.createdTimestamp)), notionalUsd);
        if (row.closedTimestamp !== null && row.closedTimestamp !== undefined) {
          add(openInterestDelta, toDayBucket(Number(row.closedTimestamp)), -notionalUsd);
        }
        swapOpenIntervals.push({
          buyer: row.originalBuyer,
          createdTimestamp: Number(row.createdTimestamp),
          closedTimestamp:
            row.closedTimestamp === null || row.closedTimestamp === undefined ? null : Number(row.closedTimestamp),
          notionalUsd,
        });
      }

      const firstDays = [
        ...weightedVolumeByDay.keys(),
        ...protocolFeeByDay.keys(),
        ...creationFeeByDay.keys(),
        ...buyerFirstDay.values(),
        ...lpFirstDay.values(),
      ];
      const points: DailyMetricsPoint[] = [];
      if (firstDays.length) {
        const today = toDayBucket(Math.floor(Date.now() / 1000));
        let cumulativeSwaps = 0;
        let cumulativeVolume = 0;
        let cumulativeWeighted = 0;
        let cumulativeLiquidation = 0;
        let cumulativeProtocolFees = 0;
        let cumulativeCreationFees = 0;
        let openInterestUsd = 0;
        for (let day = Math.min(...firstDays); day <= today; day += DAY_SECONDS) {
          cumulativeSwaps += swapsByDay.get(day) ?? 0;
          cumulativeVolume += volumeByDay.get(day) ?? 0;
          cumulativeWeighted += weightedVolumeByDay.get(day) ?? 0;
          cumulativeLiquidation += liquidationVolumeByDay.get(day) ?? 0;
          cumulativeProtocolFees += protocolFeeByDay.get(day) ?? 0;
          cumulativeCreationFees += creationFeeByDay.get(day) ?? 0;
          openInterestUsd += openInterestDelta.get(day) ?? 0;

          points.push({
            date: formatDay(day),
            dayTimestamp: day,
            totalSwaps: cumulativeSwaps,
            activeSwaps: 0,
            marketsCount: 0,
            openInterestUsd,
            totalVolumeUsd: cumulativeVolume,
            weightedVolumeUsd: cumulativeWeighted,
            totalSettlementVolumeUsd: 0,
            totalProtocolFeesUsd: cumulativeProtocolFees,
            totalCreatorFeesUsd: 0,
            totalCreationFeesUsd: cumulativeCreationFees,
            totalLpDepositedUsd: 0,
            totalLpWithdrawnUsd: 0,
            liquidationVolumeUsd: cumulativeLiquidation,
          });
        }
      }

      const userFirstDay = new Map(buyerFirstDay);
      for (const [address, day] of lpFirstDay) {
        userFirstDay.set(address, Math.min(userFirstDay.get(address) ?? day, day));
      }

      if (gen !== requestGenRef.current) return;
      setData({
        protocol,
        tokens,
        uniqueBuyers: buyerFirstDay.size,
        uniqueLps: lpFirstDay.size,
        uniqueUsers: userFirstDay.size,
        userFirstDay,
        pricedUsdAvailable,
        creationFeesUsdAvailable,
        swapOpenIntervals,
      });
      setDaily(points);
      setIsLoading(false);
    } catch (e) {
      if (gen !== requestGenRef.current) return;
      setError(e as Error);
      setIsLoading(false);
    }
  }, [fetchKey]);

  // A new chain filter drops the old figures, which would otherwise show beside figures for the new one; Refresh keeps them.
  useEffect(() => {
    setData(null);
    setDaily([]);
    refetch();
    return () => {
      requestGenRef.current++;
    };
  }, [refetch]);

  return { data, daily, isLoading, error, refetch };
}

export interface OrderBookMetrics {
  /** Whether the chain filter covers any allowlisted book. */
  inScope: boolean;
  fills: BookFill[];
  /** By lowercased book address. */
  books: Map<string, BookValuation>;
  /** Each series' settlement time, null while unsettled, by `fillSeriesId`. */
  finalizedAt: Map<string, number | null>;
  /** Now, from the books themselves, across unsettled series. */
  openInterestUsd: number;
  collateralUsd: number;
  /** False when those two could not be read from the books. Everything else here comes from the indexer. */
  liveFiguresAvailable: boolean;
  /** False when a book with activity has a collateral with no price, so its USD figures cannot be trusted. */
  pricedUsdAvailable: boolean;
}

/** Reads that all succeed or all throw, on `chainId` whatever the wallet's. */
async function multicallOn<Result>(chainId: number, contracts: ContractFunctionParameters[]) {
  const client = getPublicClient(wagmiConfig, {
    chainId: chainId as (typeof wagmiConfig)["chains"][number]["id"],
  });
  return (await client.multicall({ allowFailure: false, contracts })) as Result[];
}

const gqlList = (values: readonly string[]) => values.map(value => `"${sanitizeGqlString(value)}"`).join(", ");

/** An order book that counts toward protocol figures. `chain` is an indexer chain name; `book` and `token` lowercased. */
interface ListedBook {
  chain: string;
  chainId: number;
  book: string;
  token: string;
  kind: BookValuation["kind"];
}

/**
 * Every order book deployed on a chain with token_whitelist.json entries (only `fetchKey`'s, when set), retired ones
 * included, kept when its collateral is listed: a book's collateral decides whether it counts, so kUSD books fall out
 * like kUSD swaps. Collateral is read on each book's own chain, whatever the wallet's.
 */
async function fetchListedBooks(fetchKey = ""): Promise<ListedBook[]> {
  const listed: ListedBook[] = [];
  for (const [chain, tokens] of WHITELISTED_TOKENS_BY_INDEXER_CHAIN) {
    const chainId = chainIdFromIndexerName(chain);
    if ((fetchKey && chain !== fetchKey) || chainId === undefined) continue;
    const deployed = everyBookAddress(chainId);
    if (deployed.length === 0) continue;
    const collateral = await multicallOn<string>(
      chainId,
      deployed.map(({ book }) => ({
        address: book as `0x${string}`,
        abi: RATE_ORDER_BOOK_ABI,
        functionName: "collateralToken",
      })),
    );
    deployed.forEach(({ book, profile }, i) => {
      const token = collateral[i].toLowerCase();
      if (tokens.has(token)) listed.push({ chain, chainId, book, token, kind: profile.kind });
    });
  }
  return listed;
}

/**
 * What values each listed book's amounts, by book: its kind, its collateral's decimals, and the indexer's price
 * snapshot for that collateral (0 when there is none). Throws when a collateral's decimals cannot be read.
 */
async function fetchBookValuations(books: readonly ListedBook[]): Promise<Map<string, BookValuation>> {
  const priceSources = books.map(b => collateralPriceSource(b.chain, b.token));
  const [snapshots, decimals] = await Promise.all([
    queryIndexer<{ tokenPriceSnapshots: { items: { chain: string; token: string; priceUsd: number }[] } }>(`{
      tokenPriceSnapshots(where: {
        chain_in: [${gqlList([...new Set(priceSources.map(source => source.chain))])}],
        token_in: [${gqlList([...new Set(priceSources.map(source => source.token))])}]
      }, limit: 1000) {
        items { chain token priceUsd }
      }
    }`),
    Promise.all(books.map(({ chain, token }) => fetchTokenDecimals(chain, token))),
  ]);
  const prices = new Map(
    snapshots.tokenPriceSnapshots.items.map(row => [
      `${row.chain.toLowerCase()}-${row.token.toLowerCase()}`,
      Number(row.priceUsd ?? 0),
    ]),
  );
  return new Map(
    books.map(({ chain, book, token, kind }, i) => {
      const tokenDecimals = decimals[i];
      if (tokenDecimals === null) throw new Error(`Could not read the decimals of ${token} on ${chain}`);
      const source = priceSources[i];
      const valuation: BookValuation = {
        kind,
        decimals: tokenDecimals,
        priceUsd: prices.get(`${source.chain}-${source.token}`) ?? 0,
      };
      return [book, valuation];
    }),
  );
}

async function fetchOrderBookMetrics(fetchKey: string): Promise<OrderBookMetrics> {
  const scoped = await fetchListedBooks(fetchKey);
  if (scoped.length === 0) {
    return {
      inScope: false,
      fills: [],
      books: new Map(),
      finalizedAt: new Map(),
      openInterestUsd: 0,
      collateralUsd: 0,
      liveFiguresAvailable: true,
      pricedUsdAvailable: true,
    };
  }

  const bookIn = `book_in: [${gqlList(scoped.map(b => b.book))}]`;
  const [fillRows, seriesRows, books] = await Promise.all([
    fetchAllIndexerPages<
      Pick<BookFill, "book" | "expiry" | "maker" | "taker" | "makerSide" | "timestamp"> &
        Record<"notional" | "indexAtFill" | "indexUnits" | "fee" | "rebate", string>
    >(
      "orderBookFills",
      bookIn,
      "timestamp",
      "book expiry maker taker makerSide notional indexAtFill indexUnits fee rebate timestamp",
    ),
    fetchAllIndexerPages<{ id: string; book: string; expiry: number; finalizedAt: number | null }>(
      "orderBookSeriess",
      bookIn,
      "expiry",
      "id book expiry finalizedAt",
    ),
    fetchBookValuations(scoped),
  ]);

  const fills: BookFill[] = fillRows.map(row => ({
    ...row,
    makerSide: Number(row.makerSide),
    notional: BigInt(row.notional),
    indexAtFill: BigInt(row.indexAtFill),
    indexUnits: BigInt(row.indexUnits),
    fee: BigInt(row.fee),
    rebate: BigInt(row.rebate),
  }));
  const finalizedAt = new Map(seriesRows.map(row => [row.id, row.finalizedAt]));

  // A settled series keeps its last indexUnitsPos on-chain, so only unsettled ones still hold open interest.
  const liveSeries = new Map<string, BookFill>();
  for (const fill of fills) {
    const id = fillSeriesId(fill);
    if ((finalizedAt.get(id) ?? null) === null) liveSeries.set(id, fill);
  }

  let openInterestUsd = 0;
  let collateralUsd = 0;
  let liveFiguresAvailable = true;
  const activeBooks = new Set(fills.map(fill => fill.book));
  for (const chainId of new Set(scoped.map(b => b.chainId))) {
    const chainBooks = scoped.filter(b => b.chainId === chainId);
    const chainBookSet = new Set(chainBooks.map(b => b.book));
    const chainSeries = [...liveSeries.values()].filter(fill => chainBookSet.has(fill.book));
    // A failed read costs only the live figures: `openInterest` reverts while a book's index source is invalid.
    let results: bigint[];
    try {
      results = await multicallOn<bigint>(chainId, [
        ...chainSeries.map(({ book, expiry }) => ({
          address: book as `0x${string}`,
          abi: RATE_ORDER_BOOK_ABI,
          functionName: "openInterest",
          args: [BigInt(expiry)],
        })),
        ...chainBooks.map(({ book }) => ({
          address: book as `0x${string}`,
          abi: RATE_ORDER_BOOK_ABI,
          functionName: "totalCollateral",
        })),
      ]);
    } catch {
      liveFiguresAvailable = false;
      continue;
    }
    chainSeries.forEach(({ book }, i) => {
      openInterestUsd += bookUsd(books.get(book)!, results[i]);
    });
    chainBooks.forEach(({ book }, i) => {
      const collateral = results[chainSeries.length + i];
      collateralUsd += bookUsd(books.get(book)!, collateral);
      if (collateral > 0n) activeBooks.add(book);
    });
  }

  return {
    inScope: true,
    fills,
    books,
    finalizedAt,
    openInterestUsd,
    collateralUsd,
    liveFiguresAvailable,
    pricedUsdAvailable: [...activeBooks].every(book => (books.get(book)?.priceUsd ?? 0) > 0),
  };
}

/**
 * Allowlisted order books' fills and live figures, for the protocol-metrics page. `chain` is an indexer chain name, or
 * every chain with allowlist entries when absent. Reads run on each book's own chain, whatever the wallet's.
 */
export function useOrderBookMetrics(chain?: string) {
  const fetchKey = chain?.toLowerCase() || "";
  return useQuery({
    queryKey: ["orderBookMetrics", fetchKey],
    queryFn: () => fetchOrderBookMetrics(fetchKey),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

/**
 * Lifetime volume on every chain at once (`protocolVolumeUsd`): the swaps in `marketIdsByChain` (indexer chain name →
 * lowercased market ids) whose swap token is listed in token_whitelist.json for that chain, plus every fill on a book
 * `fetchListedBooks` counts. Throws rather than under-report: on any failed read, or on a book with fills whose
 * collateral has no price.
 */
async function fetchProtocolVolume(
  marketIdsByChain: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<ProtocolVolume> {
  // Only a chain with listed tokens can hold a market that counts.
  const chains = [...marketIdsByChain.keys()].filter(chain => WHITELISTED_TOKENS_BY_INDEXER_CHAIN.has(chain));
  const ids = [...new Set(chains.flatMap(chain => [...(marketIdsByChain.get(chain) ?? [])]))];
  // `marketId_in` spans chains; `protocolVolumeUsd` matches each row back to its own chain's ids.
  const where = `chain_in: [${gqlList(chains)}], marketId_in: [${gqlList(ids)}]`;

  const [markets, daily, listedBooks] = await Promise.all([
    ids.length
      ? fetchAllIndexerPages<{ chain: string; marketId: string; swapToken: string }>(
          "marketCreateds",
          where,
          "timestamp",
          "chain marketId swapToken",
        )
      : [],
    ids.length
      ? fetchAllIndexerPages<{ chain: string; marketId: string; volumeOpenedUsd: number }>(
          "marketMetricsDailys",
          where,
          "dayTimestamp",
          "chain marketId volumeOpenedUsd",
        )
      : [],
    fetchListedBooks(),
  ]);

  const [fillRows, books] = listedBooks.length
    ? await Promise.all([
        fetchAllIndexerPages<{ book: string; notional: string }>(
          "orderBookFills",
          `book_in: [${gqlList(listedBooks.map(b => b.book))}]`,
          "timestamp",
          "book notional",
        ),
        fetchBookValuations(listedBooks),
      ])
    : [[], new Map<string, BookValuation>()];

  return protocolVolumeUsd({
    marketIdsByChain,
    markets,
    daily,
    fills: fillRows.map(row => ({ book: row.book, notional: BigInt(row.notional) })),
    books,
    listed: isTokenWhitelistedOnIndexerChain,
  });
}

/**
 * `fetchProtocolVolume` as a query: the same figure whatever network the wallet is on, since every read names its own
 * chain. `marketIdsByChain` is a build-time constant (`STATS_MARKET_IDS_BY_INDEXER_CHAIN`).
 */
export function useProtocolVolume(marketIdsByChain: ReadonlyMap<string, ReadonlySet<string>>) {
  const idsKey = useMemo(
    () =>
      [...marketIdsByChain]
        .map(([chain, ids]) => `${chain}:${[...ids].sort().join(",")}`)
        .sort()
        .join(";"),
    [marketIdsByChain],
  );
  return useQuery({
    queryKey: ["protocolVolume", idsKey],
    queryFn: () => fetchProtocolVolume(marketIdsByChain),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

// ─── Market share price history ─────────────────────────────────────────────

export interface SharePricePoint {
  timestamp: number; // unix seconds
  sharePrice: bigint; // fair midpoint, WAD (1e18 = 1.0)
  /** Transactable mint price (what supplyCollateral pays), WAD. Null for rows indexed
   *  before the mint/burn split shipped. */
  mintPrice: bigint | null;
  /** Transactable burn price (what withdrawCollateral receives, pre vest-cap), WAD. */
  burnPrice: bigint | null;
  /** Still-withheld settlement vesting at the day's close (token decimals). */
  vestingOutstanding: bigint | null;
}

export interface SharePriceHistoryResult {
  /** Chronologically ascending. Both supply + withdraw events merged. */
  points: SharePricePoint[];
  isLoading: boolean;
}

/**
 * Daily share-price history for a market, sourced from the indexer's
 * denormalized `marketMetricsDaily` table. Each row carries the last share
 * price observed during its UTC day across all value-moving events
 * (CollateralSupplied / CollateralTokenWithdrawn / SwapClosed / SwapLiquidated),
 * so the series captures swap-settlement drift, not just LP supply/withdraw
 * moments. Rows whose `sharePrice` is null (e.g. day with only swap opens) are
 * dropped client-side.
 *
 * Returned `timestamp` is the UTC midnight of the day in unix seconds.
 */
export function useMarketSharePriceHistory(
  marketId: string | undefined,
  chain: string | undefined,
): SharePriceHistoryResult {
  const [points, setPoints] = useState<SharePricePoint[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = `${marketId?.toLowerCase() || ""}-${chain?.toLowerCase() || ""}`;

  useEffect(() => {
    if (!marketId || !chain) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);

    const where = `chain: "${sanitizeGqlString(chain.toLowerCase())}", marketId: "${sanitizeGqlString(marketId)}"`;
    const query = `{
      marketMetricsDailys(where: { ${where} }, orderBy: "dayTimestamp", orderDirection: "asc", limit: 1000) {
        items { sharePrice mintPrice burnPrice vestingOutstanding dayTimestamp }
      }
    }`;

    queryIndexer<{
      marketMetricsDailys: {
        items: {
          sharePrice: string | null;
          mintPrice: string | null;
          burnPrice: string | null;
          vestingOutstanding: string | null;
          dayTimestamp: number;
        }[];
      };
    }>(query)
      .then(result => {
        if (cancelled) return;
        const series: SharePricePoint[] = result.marketMetricsDailys.items
          .filter(it => it.sharePrice != null)
          .map(it => ({
            timestamp: Number(it.dayTimestamp),
            sharePrice: BigInt(it.sharePrice as string),
            mintPrice: it.mintPrice != null ? BigInt(it.mintPrice) : null,
            burnPrice: it.burnPrice != null ? BigInt(it.burnPrice) : null,
            vestingOutstanding: it.vestingOutstanding != null ? BigInt(it.vestingOutstanding) : null,
          }));
        setPoints(series);
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  return { points, isLoading };
}

// ─── Settlement-vesting reserve events ──────────────────────────────────────

export interface VestingReserveEventRow {
  swapId: string;
  /** "earlyExit" | "liquidation" (bookings) | "clipped" (solvency clamp refused excess). */
  kind: string;
  /** Booked into the reserve, token decimals. */
  amount: bigint;
  /** Clipped rows only: excess the solvency clamp refused. */
  clipped: bigint | null;
  /** Booking rows only: unix seconds when this booking's drip completes. */
  dripEnd: number | null;
  timestamp: number;
}

export interface VestingReserveEventsResult {
  /** Newest first. */
  events: VestingReserveEventRow[];
  /**
   * The market's current drip horizon (unix seconds), or null when nothing is
   * vesting. A later booking re-bases the whole schedule, so this is the most
   * recent booking's dripEnd — already-elapsed horizons resolve to null. Pair
   * with the on-chain `vestingOutstanding` scalar (the struct has no getter):
   * countdown from here, amount from the chain.
   */
  currentDripEnd: number | null;
  isLoading: boolean;
}

/**
 * Settlement-vesting reserve bookings for a market, from the indexer's
 * `vestingReserveEvent` table. This is the only source for the drip *window* —
 * on-chain only the decayed `vestingOutstanding` scalar is exposed — so UI
 * countdowns (e.g. "full exit unavailable until…", E419) derive from here.
 */
export function useVestingReserveEvents(
  marketId: string | undefined,
  chain: string | undefined,
): VestingReserveEventsResult {
  const [events, setEvents] = useState<VestingReserveEventRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = `vesting-reserve-${marketId?.toLowerCase() || ""}-${chain?.toLowerCase() || ""}`;

  useEffect(() => {
    if (!marketId || !chain) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);

    const where = `chain: "${sanitizeGqlString(chain.toLowerCase())}", marketId: "${sanitizeGqlString(marketId)}"`;
    const query = `{
      vestingReserveEvents(where: { ${where} }, orderBy: "timestamp", orderDirection: "desc", limit: 100) {
        items { swapId kind amount clipped dripEnd timestamp }
      }
    }`;

    queryIndexer<{
      vestingReserveEvents: {
        items: {
          swapId: string;
          kind: string;
          amount: string;
          clipped: string | null;
          dripEnd: number | null;
          timestamp: number;
        }[];
      };
    }>(query)
      .then(result => {
        if (cancelled) return;
        setEvents(
          result.vestingReserveEvents.items.map(it => ({
            swapId: it.swapId,
            kind: it.kind,
            amount: BigInt(it.amount),
            clipped: it.clipped != null ? BigInt(it.clipped) : null,
            dripEnd: it.dripEnd,
            timestamp: it.timestamp,
          })),
        );
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  // Most recent booking's dripEnd is the market's live horizon (bookings re-base
  // the schedule); an elapsed horizon means nothing is vesting anymore.
  const currentDripEnd = useMemo(() => {
    const latestBooking = events.find(e => e.dripEnd != null);
    if (!latestBooking?.dripEnd) return null;
    return latestBooking.dripEnd * 1000 > Date.now() ? latestBooking.dripEnd : null;
  }, [events]);

  return { events, currentDripEnd, isLoading };
}

export type { LpPortfolioPoint } from "~~/utils/lpPortfolioPoints";

const WAD = 10n ** 18n;

export interface LpPortfolioHistoryResult {
  /** Chronologically ascending, one point per UTC day from first deposit through today. */
  points: LpPortfolioPoint[];
  isLoading: boolean;
  /** True when any underlying indexer fetch failed — distinct from "no positions". */
  error: boolean;
}

type LpEventRow = {
  marketId: string;
  amount: string;
  sharesMinted?: string | null;
  sharesRedeemed?: string | null;
  sharePrice: string;
  timestamp: number;
};

type LpEventConnection = {
  items: LpEventRow[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

type MarketDailyRow = {
  marketId: string;
  dayTimestamp: number;
  sharePrice: string | null;
  poolTotalCollateral: string | null;
  poolTotalCollateralUsd: number | null;
  decimals: number;
};

/**
 * Aggregated LP portfolio history for a single wallet, summed in USD across
 * every market the wallet has supplied to. Returns one point per UTC day from
 * the first deposit through today.
 *
 * Two series per point:
 *   suppliedUsd = Σ_m (cumulative net supplied tokens in m) × (m's token USD price on D)
 *   valueUsd    = Σ_m (shares_m at end of D) × (sharePrice_m on D) × (m's token USD price on D)
 *
 * Per-day USD prices are derived from `marketMetricsDaily.poolTotalCollateralUsd /
 * formatUnits(poolTotalCollateral, decimals)` (carry-forward across quiet days),
 * with a fallback to the current `tokenPriceSnapshot` for tokens that have no
 * historical row yet. Per-day sharePrice is also carried forward across quiet
 * days. Days before a market's first daily row fall back to the per-event
 * sharePrice from the LP event itself so day-1 deposits aren't blank.
 */
/**
 * @param liveSharePriceByMarket  Optional live fair share price (WAD) per
 *   lowercased marketId from on-chain reads. Folded into the point build as an
 *   observation at "now", so today's yield includes accrual since the last
 *   indexed close and quiet stretches are interpolated rather than lumped.
 */
export function useLpPortfolioHistory(
  account: string | undefined,
  chain: string | undefined,
  liveSharePriceByMarket?: Map<string, bigint>,
): LpPortfolioHistoryResult {
  // The fetch stores per-market inputs; points are derived below so a live
  // price update re-derives them without refetching.
  const [state, setState] = useState<{ key: string; markets: LpMarketInput[]; error: boolean }>({
    key: "",
    markets: [],
    error: false,
  });
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = `lp-portfolio-${account?.toLowerCase() || ""}-${chain?.toLowerCase() || ""}`;

  useEffect(() => {
    if (!account || !chain) {
      setState({ key: fetchKey, markets: [], error: false });
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);

    const accountLc = account.toLowerCase();
    const chainLc = chain.toLowerCase();
    const eventWhere = `chain: "${sanitizeGqlString(chainLc)}", onBehalfOf: "${sanitizeGqlString(accountLc)}"`;

    // Same paginate-or-fail idiom as useLpCapitalFlows — a truncated event set
    // would silently misreport the portfolio P&L.
    const fetchAllEvents = async (
      entity: "collateralSupplieds" | "collateralTokenWithdrawns",
    ): Promise<LpEventRow[]> => {
      const fields =
        entity === "collateralSupplieds"
          ? "marketId amount sharesMinted sharePrice timestamp"
          : "marketId amount sharesRedeemed sharePrice timestamp";
      const all: LpEventRow[] = [];
      let after: string | null = null;
      for (let page = 0; page < 100; page++) {
        const afterArg: string = after ? `, after: "${sanitizeGqlString(after)}"` : "";
        const result = await queryIndexer<Record<string, LpEventConnection>>(`{
          ${entity}(where: { ${eventWhere} }, orderBy: "timestamp", orderDirection: "asc", limit: 1000${afterArg}) {
            items { ${fields} }
            pageInfo { hasNextPage endCursor }
          }
        }`);
        const conn = result[entity];
        all.push(...(conn?.items ?? []));
        if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) return all;
        after = conn.pageInfo.endCursor;
      }
      throw new Error(`useLpPortfolioHistory: ${entity} pagination exceeded safety cap (100 × 1000 rows)`);
    };

    const fetchMarketDailys = async (marketIds: string[]): Promise<MarketDailyRow[]> => {
      if (marketIds.length === 0) return [];
      const idList = marketIds.map(id => `"${sanitizeGqlString(id)}"`).join(", ");
      const all: MarketDailyRow[] = [];
      let after: string | null = null;
      for (let page = 0; page < 100; page++) {
        const afterArg: string = after ? `, after: "${sanitizeGqlString(after)}"` : "";
        const result = await queryIndexer<{
          marketMetricsDailys: {
            items: MarketDailyRow[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        }>(`{
          marketMetricsDailys(
            where: { chain: "${sanitizeGqlString(chainLc)}", marketId_in: [${idList}] },
            orderBy: "dayTimestamp",
            orderDirection: "asc",
            limit: 1000${afterArg}
          ) {
            items { marketId dayTimestamp sharePrice poolTotalCollateral poolTotalCollateralUsd decimals }
            pageInfo { hasNextPage endCursor }
          }
        }`);
        const conn = result.marketMetricsDailys;
        all.push(...(conn?.items ?? []));
        if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) return all;
        after = conn.pageInfo.endCursor;
      }
      throw new Error("useLpPortfolioHistory: marketMetricsDailys pagination exceeded safety cap");
    };

    const fetchPricesAndDecimals = async (): Promise<{
      prices: Map<string, number>;
      decimals: Map<string, number>;
    }> => {
      // Two chain-wide lookups in one round-trip:
      //   tokenPriceSnapshots → fallback USD price for the most recent day
      //   tokenMetricss       → authoritative token decimals (used when a market
      //                         has no marketMetricsDaily row yet, so we don't
      //                         fall back to the 18-decimal default and underflow
      //                         6-decimal stablecoin amounts by 1e12)
      const result = await queryIndexer<{
        tokenPriceSnapshots: { items: { token: string; priceUsd: number }[] };
        tokenMetricss: { items: { token: string; decimals: number }[] };
      }>(`{
        tokenPriceSnapshots(where: { chain: "${sanitizeGqlString(chainLc)}" }) {
          items { token priceUsd }
        }
        tokenMetricss(where: { chain: "${sanitizeGqlString(chainLc)}" }) {
          items { token decimals }
        }
      }`);
      const prices = new Map<string, number>();
      for (const item of result.tokenPriceSnapshots?.items ?? []) {
        prices.set(item.token.toLowerCase(), Number(item.priceUsd ?? 0));
      }
      // Dev mock tokens (kUSD/kBTC/kETH) have no DeFiLlama listing and the
      // indexer stores priceUsd=0 for them. Without this overlay the chart's
      // suppliedUsd line multiplies by 0 and flatlines at $0 even though the
      // headline "Current Value" stat (which goes through useTokenPricesUsd)
      // displays correctly via the same override.
      const overrides = DEV_PRICE_OVERRIDES[chainLc];
      if (overrides) {
        for (const [token, price] of Object.entries(overrides)) {
          prices.set(token, price);
        }
      }
      const decimals = new Map<string, number>();
      for (const item of result.tokenMetricss?.items ?? []) {
        decimals.set(item.token.toLowerCase(), Number(item.decimals ?? 18));
      }
      return { prices, decimals };
    };

    // We also need a marketId → token mapping so we can look up fallback USD
    // prices for markets that have no `marketMetricsDaily` rows yet. Pulling
    // it from `collateralSupplieds` would require an extra field; pull from
    // `markets` directly instead.
    const fetchMarketTokens = async (marketIds: string[]): Promise<Map<string, string>> => {
      if (marketIds.length === 0) return new Map();
      const idList = marketIds.map(id => `"${sanitizeGqlString(id)}"`).join(", ");
      const result = await queryIndexer<{
        marketCreateds: { items: { marketId: string; swapToken: string }[] };
      }>(`{
        marketCreateds(where: { chain: "${sanitizeGqlString(chainLc)}", marketId_in: [${idList}] }) {
          items { marketId swapToken }
        }
      }`);
      const map = new Map<string, string>();
      for (const item of result.marketCreateds?.items ?? []) {
        map.set(item.marketId.toLowerCase(), item.swapToken.toLowerCase());
      }
      return map;
    };

    (async () => {
      try {
        const [supplies, withdrawals] = await Promise.all([
          fetchAllEvents("collateralSupplieds"),
          fetchAllEvents("collateralTokenWithdrawns"),
        ]);

        if (supplies.length === 0 && withdrawals.length === 0) {
          if (cancelled) return;
          setState({ key: fetchKey, markets: [], error: false });
          setIsLoading(false);
          return;
        }

        // Merge & sort chronologically. Tag each event with its type so we can
        // increment shares correctly without re-keying.
        type Event = LpEventRow & { kind: "supply" | "withdraw" };
        const events: Event[] = [
          ...supplies.map(e => ({ ...e, kind: "supply" as const })),
          ...withdrawals.map(e => ({ ...e, kind: "withdraw" as const })),
        ].sort((a, b) => a.timestamp - b.timestamp);

        const marketIds = Array.from(new Set(events.map(e => e.marketId.toLowerCase())));
        const [dailyRows, pricesAndDecimals, marketTokens] = await Promise.all([
          fetchMarketDailys(marketIds),
          fetchPricesAndDecimals(),
          fetchMarketTokens(marketIds),
        ]);
        const { prices: currentPrices, decimals: tokenDecimals } = pricesAndDecimals;

        // Per-market daily observations: the fair sharePrice at the day's close
        // and the implied USD token price, each only where the row carries one.
        // Rows arrive ascending by dayTimestamp (query orderBy), so both lists
        // are sorted.
        type DailyObs = {
          sharePrices: { dayTimestamp: number; sharePrice: number; reset?: boolean }[];
          usdPrices: { dayTimestamp: number; usdPrice: number }[];
          decimals: number;
        };
        const dailyByMarket = new Map<string, DailyObs>();
        for (const row of dailyRows) {
          const mid = row.marketId.toLowerCase();
          let daily = dailyByMarket.get(mid);
          if (!daily) {
            daily = { sharePrices: [], usdPrices: [], decimals: row.decimals };
            dailyByMarket.set(mid, daily);
          }
          if (row.sharePrice != null) {
            daily.sharePrices.push({
              dayTimestamp: row.dayTimestamp,
              sharePrice: Number(formatUnits(BigInt(row.sharePrice), 18)),
              // Exactly 1.0 WAD is the contract's empty-pool value (the
              // indexer keeps that price but drops the zero totals, so the
              // price is the reliable signal) — a reset, not a point on the
              // holders' path. See LpMarketInput.dailySharePrices.
              reset: BigInt(row.sharePrice) === WAD,
            });
          }
          // Implied per-token USD price at the day's close. Treat a derived
          // price of 0 as "no price" — a stored $0 (e.g. dev mock token before
          // its override was wired in) would otherwise pin every following day
          // to suppliedUsd=$0.
          if (
            row.poolTotalCollateral != null &&
            row.poolTotalCollateralUsd != null &&
            row.poolTotalCollateral !== "0" &&
            row.poolTotalCollateralUsd > 0
          ) {
            const tokens = Number(formatUnits(BigInt(row.poolTotalCollateral), row.decimals));
            if (tokens > 0)
              daily.usdPrices.push({ dayTimestamp: row.dayTimestamp, usdPrice: row.poolTotalCollateralUsd / tokens });
          }
        }

        // Per market: the LP's own flows at their exact timestamps, in token
        // units, plus the daily fair-price observations and current USD price.
        // The event's sharePrice rides along only as the builder's last-resort
        // fallback (it is burn-side, not fair — see utils/lpPortfolioPoints).
        const marketsById = new Map<string, LpMarketInput>();
        const decimalsById = new Map<string, number>();
        // Exact running balances per market; converted to numbers per flow so
        // no floating-point residue survives a full exit.
        const runningById = new Map<string, { shares: bigint; supplied: bigint }>();
        for (const ev of events) {
          const mid = ev.marketId.toLowerCase();
          let market = marketsById.get(mid);
          if (!market) {
            const daily = dailyByMarket.get(mid);
            const token = marketTokens.get(mid);
            // Chain of fallbacks: daily snapshot (authoritative if any value-moving
            // event has fired) → chain-wide tokenMetrics row keyed by the market's
            // swap token → 18 as a last-resort default. The middle hop protects
            // brand-new/quiet markets from silently underflowing 6-decimal
            // stablecoin amounts by 1e12 when no daily row exists yet.
            decimalsById.set(mid, daily?.decimals ?? tokenDecimals.get(token ?? "") ?? 18);
            market = {
              marketId: mid,
              flows: [],
              dailySharePrices: daily?.sharePrices ?? [],
              dailyUsdPrices: daily?.usdPrices ?? [],
              currentUsdPrice: token ? (currentPrices.get(token) ?? null) : null,
            };
            marketsById.set(mid, market);
          }
          const decimals = decimalsById.get(mid) ?? 18;
          const isSupply = ev.kind === "supply";
          const sharesRaw = isSupply ? ev.sharesMinted : ev.sharesRedeemed;
          const shares = sharesRaw ? BigInt(sharesRaw) : 0n;
          const amount = BigInt(ev.amount);
          const running = runningById.get(mid) ?? { shares: 0n, supplied: 0n };
          running.shares += isSupply ? shares : -shares;
          running.supplied += isSupply ? amount : -amount;
          runningById.set(mid, running);
          const flow: LpMarketFlow = {
            timestamp: ev.timestamp,
            kind: ev.kind,
            sharesAfter: Number(formatUnits(running.shares, decimals)),
            suppliedAfter: Number(formatUnits(running.supplied, decimals)),
            sharePrice: Number(formatUnits(BigInt(ev.sharePrice), 18)),
          };
          market.flows.push(flow);
        }

        if (cancelled) return;
        setState({ key: fetchKey, markets: Array.from(marketsById.values()), error: false });
        setIsLoading(false);
      } catch (e) {
        if (cancelled) return;
        console.error("useLpPortfolioHistory: failed", e);
        setState({ key: fetchKey, markets: [], error: true });
        setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  const matched = state.key === fetchKey;
  const points = useMemo(() => {
    if (!matched || state.markets.length === 0) return [];
    // A live price of exactly 1.0 WAD is the empty-pool value (this LP cannot
    // hold shares in an empty pool), so it is dropped rather than observed.
    const markets = liveSharePriceByMarket
      ? state.markets.map(m => {
          const live = liveSharePriceByMarket.get(m.marketId);
          return live !== undefined && live > 0n && live !== WAD
            ? { ...m, liveSharePrice: Number(formatUnits(live, 18)) }
            : m;
        })
      : state.markets;
    return buildLpPortfolioPoints(markets, Math.floor(Date.now() / 1000));
  }, [matched, state.markets, liveSharePriceByMarket]);
  return {
    points,
    isLoading: !matched || isLoading,
    error: matched ? state.error : false,
  };
}

// ─── Market return attribution (per-day accrual decomposition) ─────────────

export interface AccrualPoint {
  /** UTC midnight of the day in unix seconds. */
  timestamp: number;
  utilFeeUsd: number;
  riskPremiumUsd: number;
  ratePnlUsd: number; // signed — pool gain from rate movement
  earlyExitFeeUsd: number;
  swapsOpened: number;
  volumeOpenedUsd: number;
}

export interface MarketLifetimeTotals {
  utilFeeUsd: number;
  riskPremiumUsd: number;
  ratePnlUsd: number;
  earlyExitFeeUsd: number;
  swapsOpened: number;
  volumeOpenedUsd: number;
}

export interface AccrualHistoryResult {
  points: AccrualPoint[];
  totals: MarketLifetimeTotals;
  isLoading: boolean;
}

/**
 * Daily attribution of LP returns for a market. Each point decomposes that
 * day's pool-value flow into util fee, risk premium, rate P&L (signed), and
 * early-exit fee — all in USD via the same DeFiLlama price cache used to
 * compute the indexer's other USD aggregates.
 *
 * Used by the LP share-price detail page's attribution chart so the user can
 * see *what* drove share-price drift on each day, not just how much.
 */
export function useMarketAccrualHistory(marketId: string | undefined, chain: string | undefined): AccrualHistoryResult {
  const [points, setPoints] = useState<AccrualPoint[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = `${marketId?.toLowerCase() || ""}-${chain?.toLowerCase() || ""}`;

  useEffect(() => {
    if (!marketId || !chain) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    setIsLoading(true);

    const where = `chain: "${sanitizeGqlString(chain.toLowerCase())}", marketId: "${sanitizeGqlString(marketId)}"`;
    const query = `{
      marketMetricsDailys(where: { ${where} }, orderBy: "dayTimestamp", orderDirection: "asc", limit: 1000) {
        items {
          dayTimestamp
          utilFeeAccruedUsd
          riskPremiumAccruedUsd
          ratePnlAccruedUsd
          earlyExitFeeAccruedUsd
          swapsOpened
          volumeOpenedUsd
        }
      }
    }`;

    queryIndexer<{
      marketMetricsDailys: {
        items: {
          dayTimestamp: number;
          utilFeeAccruedUsd: number;
          riskPremiumAccruedUsd: number;
          ratePnlAccruedUsd: number;
          earlyExitFeeAccruedUsd: number;
          swapsOpened: number;
          volumeOpenedUsd: number;
        }[];
      };
    }>(query)
      .then(result => {
        if (cancelled) return;
        const series: AccrualPoint[] = result.marketMetricsDailys.items.map(it => ({
          timestamp: Number(it.dayTimestamp),
          utilFeeUsd: Number(it.utilFeeAccruedUsd) || 0,
          riskPremiumUsd: Number(it.riskPremiumAccruedUsd) || 0,
          ratePnlUsd: Number(it.ratePnlAccruedUsd) || 0,
          earlyExitFeeUsd: Number(it.earlyExitFeeAccruedUsd) || 0,
          swapsOpened: Number(it.swapsOpened) || 0,
          volumeOpenedUsd: Number(it.volumeOpenedUsd) || 0,
        }));
        setPoints(series);
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  // Lifetime totals — summed across all fetched daily rows. Cheap to derive
  // since the rows are already in hand.
  const totals = useMemo<MarketLifetimeTotals>(() => {
    return points.reduce<MarketLifetimeTotals>(
      (acc, p) => {
        acc.utilFeeUsd += p.utilFeeUsd;
        acc.riskPremiumUsd += p.riskPremiumUsd;
        acc.ratePnlUsd += p.ratePnlUsd;
        acc.earlyExitFeeUsd += p.earlyExitFeeUsd;
        acc.swapsOpened += p.swapsOpened;
        acc.volumeOpenedUsd += p.volumeOpenedUsd;
        return acc;
      },
      {
        utilFeeUsd: 0,
        riskPremiumUsd: 0,
        ratePnlUsd: 0,
        earlyExitFeeUsd: 0,
        swapsOpened: 0,
        volumeOpenedUsd: 0,
      },
    );
  }, [points]);

  return { points, totals, isLoading };
}

// ─── Lifetime volume per market ─────────────────────────────────────────────

export interface MarketLifetimeVolume {
  /** Σ `marketMetricsDaily.volumeOpened` — notional opened, raw units of the market's swap token. */
  notional: bigint;
  /** Σ `marketMetricsDaily.volumeOpenedUsd`. 0 on chains/tokens DeFiLlama cannot price (e.g. sepolia). */
  usd: number;
}

export interface AllMarketLifetimeVolumeResult {
  /** lowercase marketId → lifetime volume opened. Markets with no swaps have no entry. */
  volumes: Map<string, MarketLifetimeVolume>;
  isLoading: boolean;
  /** Non-null when the fetch failed — callers should render a dash rather than a false zero. */
  error: Error | null;
}

/**
 * Fetches every `marketMetricsDailys` row for the chain (cursor-paginated — Ponder caps a
 * page at 1000 rows and rejects a larger `limit` outright) and aggregates lifetime notional
 * opened per marketId, in both token units and USD. Bandwidth scales linearly with
 * (markets × days). Fine for the foreseeable future; if you need this for a hundred-market
 * protocol, a server-side `marketMetricsAllTime` aggregate is the next step.
 */
export function useAllMarketLifetimeVolume(chain?: string): AllMarketLifetimeVolumeResult {
  const [volumes, setVolumes] = useState<Map<string, MarketLifetimeVolume>>(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const fetchKey = chain?.toLowerCase() || "";

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setError(null);

    const where = fetchKey ? `chain: "${sanitizeGqlString(fetchKey)}"` : "";
    fetchAllIndexerPages<{ marketId: string; volumeOpened: string; volumeOpenedUsd: number }>(
      "marketMetricsDailys",
      where,
      "id",
      "marketId volumeOpened volumeOpenedUsd",
    )
      .then(rows => {
        if (cancelled) return;
        const map = new Map<string, MarketLifetimeVolume>();
        for (const row of rows) {
          const key = row.marketId.toLowerCase();
          const prev = map.get(key) ?? { notional: 0n, usd: 0 };
          map.set(key, {
            notional: prev.notional + BigInt(row.volumeOpened || 0),
            usd: prev.usd + (Number(row.volumeOpenedUsd) || 0),
          });
        }
        setVolumes(map);
        setIsLoading(false);
      })
      .catch(e => {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  return { volumes, isLoading, error };
}

// ─── Aggregate metrics over an explicit set of markets ──────────────────────

export interface MarketSetMetrics {
  /** Σ `marketMetricsDaily.volumeOpenedUsd` over the requested markets (lifetime, USD). */
  volumeOpenedUsd: number;
  /** Σ `marketMetricsDaily.swapsOpened` over the requested markets (lifetime). */
  swapsOpened: number;
  /**
   * Buyer-side collateral currently posted in the requested markets: Σ (buyerCollateral +
   * liquidationBounty) over swaps with status "open", grouped by lowercased swap-token
   * address, in raw token units. Callers convert with the token's decimals.
   */
  openSwapCollateralByToken: Map<string, bigint>;
}

export interface MarketSetMetricsResult {
  /** Null while loading, after a failed fetch, and while the hook is disabled. */
  data: MarketSetMetrics | null;
  isLoading: boolean;
  error: Error | null;
}

interface PageConnection<Row> {
  items: Row[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

/**
 * Walk every page of a cursor-paginated connection (Ponder caps a page at 1000 rows).
 * Same paginate-or-fail idiom as useLpPortfolioHistory — a truncated page set would
 * silently under-report every stat built from it.
 */
async function fetchAllIndexerPages<Row>(
  entity:
    | "marketMetricsDailys"
    | "swapss"
    | "marketCreateds"
    | "collateralSupplieds"
    | "collateralTokenWithdrawns"
    | "marketCreationFeeCollecteds"
    | "protocolFeeCollecteds"
    | "orderBookFills"
    | "orderBookSeriess",
  whereClause: string,
  orderBy: string,
  fields: string,
): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | null = null;
  for (let page = 0; page < 100; page++) {
    const afterArg: string = after ? `, after: "${sanitizeGqlString(after)}"` : "";
    const result = await queryIndexer<Record<string, PageConnection<Row> | undefined>>(`{
      ${entity}(where: { ${whereClause} }, orderBy: "${orderBy}", orderDirection: "asc", limit: 1000${afterArg}) {
        items { ${fields} }
        pageInfo { hasNextPage endCursor }
      }
    }`);
    const conn = result[entity];
    rows.push(...(conn?.items ?? []));
    if (!conn?.pageInfo?.hasNextPage || !conn.pageInfo.endCursor) return rows;
    after = conn.pageInfo.endCursor;
  }
  throw new Error(`${entity} pagination exceeded safety cap (100 × 1000 rows)`);
}

/**
 * Lifetime volume, swap count and open-swap collateral for an explicit set of markets
 * on one chain — the hero's view of an allowlisted market set (see `useProtocolHeroStats`
 * for how the set is chosen). Two cursor-paginated queries run in
 * parallel, both filtered with `marketId_in`: `marketMetricsDailys` for volume and
 * count, `swapss(status: "open")` for collateral. Ids are lowercased before they are
 * sent — the indexer stores them as viem emits them, and the filter is an exact match.
 *
 * Fails closed: an empty `marketIds` resolves to all-zero without a round trip.
 * `enabled=false` skips the fetch and reports idle with no data.
 */
export function useMarketSetMetrics(
  chain: string | undefined,
  marketIds: readonly string[],
  enabled = true,
): MarketSetMetricsResult {
  const [data, setData] = useState<MarketSetMetrics | null>(null);
  const [isLoading, setIsLoading] = useState(enabled);
  const [error, setError] = useState<Error | null>(null);

  const chainLc = chain?.toLowerCase() || "";
  // Order-insensitive, de-duplicated key so a re-created array of the same ids does not refetch.
  const idsKey = useMemo(() => [...new Set(marketIds.map(id => id.toLowerCase()))].sort().join(","), [marketIds]);

  useEffect(() => {
    if (!enabled || !chainLc) {
      setData(null);
      setError(null);
      setIsLoading(false);
      return;
    }
    const ids = idsKey ? idsKey.split(",") : [];
    if (ids.length === 0) {
      setData({ volumeOpenedUsd: 0, swapsOpened: 0, openSwapCollateralByToken: new Map() });
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setData(null);
    setError(null);

    const idList = ids.map(id => `"${sanitizeGqlString(id)}"`).join(", ");
    const where = `chain: "${sanitizeGqlString(chainLc)}", marketId_in: [${idList}]`;

    (async () => {
      try {
        const [dailyRows, openSwaps] = await Promise.all([
          fetchAllIndexerPages<{ volumeOpenedUsd: number; swapsOpened: number }>(
            "marketMetricsDailys",
            where,
            "dayTimestamp",
            "volumeOpenedUsd swapsOpened",
          ),
          fetchAllIndexerPages<{ token: string; buyerCollateral: string; liquidationBounty: string }>(
            "swapss",
            `${where}, status: "open"`,
            "createdTimestamp",
            "token buyerCollateral liquidationBounty",
          ),
        ]);
        if (cancelled) return;

        let volumeOpenedUsd = 0;
        let swapsOpened = 0;
        for (const row of dailyRows) {
          volumeOpenedUsd += Number(row.volumeOpenedUsd) || 0;
          swapsOpened += Number(row.swapsOpened) || 0;
        }
        const openSwapCollateralByToken = new Map<string, bigint>();
        for (const swap of openSwaps) {
          const token = swap.token.toLowerCase();
          const posted = BigInt(swap.buyerCollateral || 0) + BigInt(swap.liquidationBounty || 0);
          openSwapCollateralByToken.set(token, (openSwapCollateralByToken.get(token) ?? 0n) + posted);
        }
        setData({ volumeOpenedUsd, swapsOpened, openSwapCollateralByToken });
        setIsLoading(false);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, chainLc, idsKey]);

  return { data, isLoading, error };
}

// ─── Per-market swap aggregates (open interest / expired) ───────────────────

export interface SwapStatusStats {
  /** Σ notionalAmount, raw swap-token units. */
  notional: bigint;
  /** Σ (buyerCollateral + liquidationBounty) — buyer-side collateral posted, raw units. Same definition as `useMarketSetMetrics`. */
  collateral: bigint;
  swapCount: number;
  /** Distinct `originalBuyer` (falls back to `buyer` on indexers that predate the column). */
  uniqueAddresses: number;
}

export interface MarketSwapStats {
  open: SwapStatusStats;
  expired: SwapStatusStats;
}

export interface MarketSwapStatsResult {
  /** Null while loading, after a failed fetch, and while the hook is disabled. */
  data: MarketSwapStats | null;
  isLoading: boolean;
  error: Error | null;
}

const emptySwapStatusStats = (): SwapStatusStats => ({
  notional: 0n,
  collateral: 0n,
  swapCount: 0,
  uniqueAddresses: 0,
});

interface SwapStatsRow {
  status: string;
  buyer: string;
  originalBuyer?: string;
  notionalAmount: string;
  buyerCollateral: string;
  liquidationBounty: string;
}

/**
 * Every open and expired swap for one market on one chain (`swapss` filtered by
 * `status_in`), cursor-paginated. `originalBuyer` postdates some deployed indexers, so a
 * query rejecting the field is retried without it (buyer then stands in — see SwapEntity).
 */
async function fetchMarketSwapRows(chainLc: string, marketIdLc: string): Promise<SwapStatsRow[]> {
  const where = `chain: "${sanitizeGqlString(chainLc)}", marketId: "${sanitizeGqlString(marketIdLc)}", status_in: ["open", "expired"]`;
  const baseFields = "status buyer notionalAmount buyerCollateral liquidationBounty";
  try {
    return await fetchAllIndexerPages<SwapStatsRow>("swapss", where, "createdTimestamp", `${baseFields} originalBuyer`);
  } catch (e) {
    if (!isUnknownFieldError(e, "originalBuyer")) throw e;
    return fetchAllIndexerPages<SwapStatsRow>("swapss", where, "createdTimestamp", baseFields);
  }
}

/**
 * Open interest and expired-swap totals for a single market: notional, buyer-side
 * collateral, swap count and distinct buyer addresses, split by `status` ("open" vs
 * "expired" — early exits and liquidations are excluded from both). Raw token units;
 * callers convert with the market's swap-token decimals. Ids are lowercased before they
 * are sent because the indexer's marketId filter is an exact match.
 */
export function useMarketSwapStats(chain: string | undefined, marketId: string | undefined): MarketSwapStatsResult {
  const [data, setData] = useState<MarketSwapStats | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const chainLc = chain?.toLowerCase() || "";
  const marketIdLc = marketId?.toLowerCase() || "";

  useEffect(() => {
    if (!chainLc || !marketIdLc) {
      setData(null);
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setData(null);
    setError(null);

    fetchMarketSwapRows(chainLc, marketIdLc)
      .then(rows => {
        if (cancelled) return;
        const open = emptySwapStatusStats();
        const expired = emptySwapStatusStats();
        const openAddrs = new Set<string>();
        const expiredAddrs = new Set<string>();
        for (const row of rows) {
          const isOpen = row.status === "open";
          if (!isOpen && row.status !== "expired") continue;
          const acc = isOpen ? open : expired;
          acc.notional += BigInt(row.notionalAmount || 0);
          acc.collateral += BigInt(row.buyerCollateral || 0) + BigInt(row.liquidationBounty || 0);
          acc.swapCount += 1;
          (isOpen ? openAddrs : expiredAddrs).add((row.originalBuyer ?? row.buyer).toLowerCase());
        }
        open.uniqueAddresses = openAddrs.size;
        expired.uniqueAddresses = expiredAddrs.size;
        setData({ open, expired });
        setIsLoading(false);
      })
      .catch(e => {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chainLc, marketIdLc]);

  return { data, isLoading, error };
}

// ─── Open swap count per market ─────────────────────────────────────────────

export interface AllMarketOpenSwapCountsResult {
  /** lowercase marketId → number of swaps with status "open". Markets with none are absent. */
  counts: Map<string, number>;
  isLoading: boolean;
  error: Error | null;
}

/**
 * Current open-swap count for every market on the chain, from one cursor-paginated
 * `swapss(status: "open")` query aggregated client-side — the table-wide companion to
 * `useMarketSwapStats`.
 */
export function useAllMarketOpenSwapCounts(chain?: string): AllMarketOpenSwapCountsResult {
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const chainLc = chain?.toLowerCase() || "";

  useEffect(() => {
    if (!chainLc) {
      setCounts(new Map());
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(null);

    fetchAllIndexerPages<{ marketId: string }>(
      "swapss",
      `chain: "${sanitizeGqlString(chainLc)}", status: "open"`,
      "createdTimestamp",
      "marketId",
    )
      .then(rows => {
        if (cancelled) return;
        const map = new Map<string, number>();
        for (const row of rows) {
          const key = row.marketId.toLowerCase();
          map.set(key, (map.get(key) ?? 0) + 1);
        }
        setCounts(map);
        setIsLoading(false);
      })
      .catch(e => {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chainLc]);

  return { counts, isLoading, error };
}

// ─── Supply APY (spot fee yield off the live book) ──────────────────────────

export interface SupplyApyValue {
  /** Decimal fraction — 0.023 = 2.30%. null → render an em dash (no live book). */
  apy: number | null;
  /** "2.30%", or null when there is no figure to show. */
  apyFormatted: string | null;
}

export interface MarketSupplyApyResult extends SupplyApyValue {
  /** Annualized fee income from the live book, in the market's token decimals. */
  annualFeeIncome: bigint | null;
  isLoading: boolean;
  /** true → nothing to show: no pool, or no live swaps accruing. */
  hasInsufficientData: boolean;
}

interface OpenSwapFeeRow {
  notionalAmount: string;
  utilFee: string;
  riskPremium: string;
  entryTimestamp: number;
  swapTerm: number;
}

/** Selection shared by the per-market and chain-wide open-swap queries. */
const OPEN_SWAP_FEE_FIELDS = "notionalAmount utilFee riskPremium entryTimestamp swapTerm";

/**
 * Annualized pool fee income from a set of open swaps, in the market's token decimals.
 *
 * Settlement values the fixed leg as `calculateSwapPayment(notionalAmount, swapRate,
 * duration, 0, 0)` (Utils.settleSwap), and `swapRate == baseRate + utilFee +
 * riskPremium` exactly — so the fee reaches the pool as
 * `notional × (utilFee + riskPremium) × duration / (WAD × YEAR)`, on the FULL notional.
 * Its annual rate while a swap is live is therefore `notional × (utilFee +
 * riskPremium) / WAD`, independent of term.
 *
 * NOT divided by leverage. Leverage sizes the buyer's COLLATERAL — `buyerCollateral ==
 * notional × swapRate × term / (leverage × YEAR)`, which holds to the wei on chain —
 * because that collateral only has to cover the NET (fixed − floating) move, while the
 * fee is a gross payment on full notional. Reading the collateral identity as if it
 * were the income identity understated every pool's yield by its own leverage.
 *
 * `status: "open"` is the indexer's pre-SwapClosed state, so it still carries swaps
 * that have MATURED but not yet settled. Those have stopped accruing, so they are
 * dropped on their own maturity rather than trusted to the status field.
 */
function annualFeeIncomeOf(rows: OpenSwapFeeRow[], nowSec: number): bigint {
  let total = 0n;
  for (const row of rows) {
    if (row.entryTimestamp + row.swapTerm <= nowSec) continue;
    const feeWad = BigInt(row.utilFee) + BigInt(row.riskPremium);
    // notional (token decimals) × fee (WAD) / WAD → token decimals.
    total += (BigInt(row.notionalAmount) * feeWad) / WAD;
  }
  return total;
}

/**
 * Spot LP yield: annualized fee income over the pool backing it. Same shape as a
 * lending protocol's supply APY — an instantaneous rate read off the present book,
 * with no window, no anchor and no annualization exponent, so it cannot turn a
 * one-off settlement or a rate mark into a headline rate the way a trailing
 * price-delta APY does.
 *
 * Rate P&L is deliberately excluded: it is the LP's RISK, not their yield, it can be
 * either sign, and it is already on screen as the mint/burn spread. Same convention
 * as a Uniswap fee APR, which excludes impermanent loss.
 *
 * A pool with no live swaps earns nothing, which is a real fact but not a rate —
 * it reports null so callers render an em dash rather than an authoritative 0.00%.
 */
export function supplyApyFrom(annualFeeIncome: bigint | null, totalCollateral: bigint | undefined): SupplyApyValue {
  if (annualFeeIncome === null || annualFeeIncome === 0n) return { apy: null, apyFormatted: null };
  if (totalCollateral === undefined || totalCollateral === 0n) return { apy: null, apyFormatted: null };
  // Both sides are token decimals, so the ratio is dimensionless; scale to WAD before
  // the Number() hop to keep the divide exact for large pools.
  const apy = Number(formatUnits((annualFeeIncome * WAD) / totalCollateral, 18));
  return { apy, apyFormatted: `${(apy * 100).toFixed(2)}%` };
}

/**
 * Spot supply APY for ONE market — the market page's lens, where a chain-wide fetch
 * would be pure overhead. `totalCollateral` comes from the caller's live
 * `viewMarketPoolState` read so the denominator is never a block behind the numerator.
 */
export function useMarketSupplyApy(
  marketId: string | undefined,
  chain: string | undefined,
  totalCollateral: bigint | undefined,
): MarketSupplyApyResult {
  const [rows, setRows] = useState<OpenSwapFeeRow[] | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const chainLc = chain?.toLowerCase() || "";
  const marketIdLc = marketId?.toLowerCase() || "";

  useEffect(() => {
    if (!chainLc || !marketIdLc) {
      setRows(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setFailed(false);

    const where = `chain: "${sanitizeGqlString(chainLc)}", marketId: "${sanitizeGqlString(marketIdLc)}"`;

    fetchAllIndexerPages<OpenSwapFeeRow>("swapss", `${where}, status: "open"`, "entryTimestamp", OPEN_SWAP_FEE_FIELDS)
      .then(swapRows => {
        if (cancelled) return;
        setRows(swapRows);
        setIsLoading(false);
      })
      .catch(e => {
        if (cancelled) return;
        console.error("useMarketSupplyApy failed", e);
        setFailed(true);
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chainLc, marketIdLc]);

  return useMemo<MarketSupplyApyResult>(() => {
    if (isLoading) {
      return { apy: null, apyFormatted: null, annualFeeIncome: null, isLoading: true, hasInsufficientData: false };
    }
    const annualFeeIncome = failed || rows === null ? null : annualFeeIncomeOf(rows, Math.floor(Date.now() / 1000));
    const value = supplyApyFrom(annualFeeIncome, totalCollateral);
    return { ...value, annualFeeIncome, isLoading: false, hasInsufficientData: value.apy === null };
  }, [isLoading, failed, rows, totalCollateral]);
}

export interface AllMarketSupplyApyResult {
  /**
   * Lowercased marketId → annualized fee income (token decimals). A market with no
   * live swaps is ABSENT, not zero. Pair with the caller's own live `totalCollateral`
   * via `supplyApyFrom` — the denominator is the figure least worth having stale, and
   * every consuming surface already reads it.
   */
  incomeByMarket: Map<string, bigint>;
  isLoading: boolean;
  /** Non-null when the fetch failed — callers should render a dash, not a false 0. */
  error: Error | null;
}

/**
 * Annualized fee income for EVERY market on the chain, off ONE cursor-paginated
 * query over the open book, aggregated client-side — the table/hero/ticker companion
 * to `useMarketSupplyApy`, which those surfaces would otherwise call once per market.
 * Same arithmetic, same maturity filter. Nothing market-level is needed: the fee rate
 * rides on each swap row, so no per-market config has to be joined in.
 */
export function useAllMarketSupplyApy(chain?: string): AllMarketSupplyApyResult {
  const [incomeByMarket, setIncomeByMarket] = useState<Map<string, bigint>>(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const chainLc = chain?.toLowerCase() || "";

  useEffect(() => {
    if (!chainLc) {
      setIncomeByMarket(new Map());
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(null);

    const chainWhere = `chain: "${sanitizeGqlString(chainLc)}"`;

    fetchAllIndexerPages<OpenSwapFeeRow & { marketId: string }>(
      "swapss",
      `${chainWhere}, status: "open"`,
      "entryTimestamp",
      `marketId ${OPEN_SWAP_FEE_FIELDS}`,
    )
      .then(swapRows => {
        if (cancelled) return;

        const rowsByMarket = new Map<string, OpenSwapFeeRow[]>();
        for (const row of swapRows) {
          const key = row.marketId.toLowerCase();
          const bucket = rowsByMarket.get(key);
          if (bucket) bucket.push(row);
          else rowsByMarket.set(key, [row]);
        }

        const now = Math.floor(Date.now() / 1000);
        const income = new Map<string, bigint>();
        for (const [key, rows] of rowsByMarket) {
          const total = annualFeeIncomeOf(rows, now);
          // Every row matured: the book is live in name only and accrues nothing.
          if (total > 0n) income.set(key, total);
        }

        setIncomeByMarket(income);
        setIsLoading(false);
      })
      .catch(e => {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chainLc]);

  return { incomeByMarket, isLoading, error };
}

// ─── LP suppliers per market ────────────────────────────────────────────────

export interface AllMarketLpSuppliersResult {
  /**
   * Lowercased marketId → lowercased addresses that have ever supplied collateral to it
   * (`collateralSupplied.onBehalfOf`, distinct). Lifetime set — a supplier who has since
   * fully redeemed is still listed; read `getLpShares` on-chain for current holders.
   */
  suppliers: Map<string, Set<string>>;
  isLoading: boolean;
  /** Non-null when the fetch failed — callers should render a dash rather than a false 0. */
  error: Error | null;
}

/**
 * Every LP address that has supplied to each market on `chain`, from the cursor-paginated
 * `collateralSupplieds` collection. One query covers the whole markets table; the detail
 * page re-uses it (filtered to one market) as the address list for on-chain share reads.
 */
export function useAllMarketLpSuppliers(chain?: string, marketId?: string): AllMarketLpSuppliersResult {
  const [suppliers, setSuppliers] = useState<Map<string, Set<string>>>(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const chainLc = chain?.toLowerCase() || "";
  const marketIdLc = marketId?.toLowerCase() || "";

  useEffect(() => {
    if (!chainLc) {
      setSuppliers(new Map());
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(null);

    // Market ids are bytes32 hex — the indexer stores them as viem emits them (lowercase),
    // and the filter is an exact match.
    const where = marketIdLc
      ? `chain: "${sanitizeGqlString(chainLc)}", marketId: "${sanitizeGqlString(marketIdLc)}"`
      : `chain: "${sanitizeGqlString(chainLc)}"`;
    fetchAllIndexerPages<{ marketId: string; onBehalfOf: string }>(
      "collateralSupplieds",
      where,
      "timestamp",
      "marketId onBehalfOf",
    )
      .then(rows => {
        if (cancelled) return;
        const map = new Map<string, Set<string>>();
        for (const row of rows) {
          const key = row.marketId.toLowerCase();
          let set = map.get(key);
          if (!set) {
            set = new Set();
            map.set(key, set);
          }
          set.add(row.onBehalfOf.toLowerCase());
        }
        setSuppliers(map);
        setIsLoading(false);
      })
      .catch(e => {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [chainLc, marketIdLc]);

  return { suppliers, isLoading, error };
}

// ─── Markets on a chain, with their swap token ──────────────────────────────

export interface IndexedMarketTokensResult {
  /**
   * Lowercased marketId → lowercased swap-token address for every market the indexer has
   * seen on the chain. Null while loading, after a failed fetch, and while disabled.
   */
  data: Map<string, string> | null;
  isLoading: boolean;
  error: Error | null;
}

/**
 * Every market indexed on `chain` (`marketCreateds`) keyed by id with its swap token —
 * the discovery step for callers that select a market set by token before handing it to
 * `useMarketSetMetrics`. `enabled=false` skips the fetch and reports idle with no data.
 */
export function useIndexedMarketTokens(chain: string | undefined, enabled = true): IndexedMarketTokensResult {
  const [data, setData] = useState<Map<string, string> | null>(null);
  const [isLoading, setIsLoading] = useState(enabled);
  const [error, setError] = useState<Error | null>(null);

  const chainLc = chain?.toLowerCase() || "";

  useEffect(() => {
    if (!enabled || !chainLc) {
      setData(null);
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setData(null);
    setError(null);

    (async () => {
      try {
        const rows = await fetchAllIndexerPages<{ marketId: string; swapToken: string }>(
          "marketCreateds",
          `chain: "${sanitizeGqlString(chainLc)}"`,
          "timestamp",
          "marketId swapToken",
        );
        if (cancelled) return;
        setData(new Map(rows.map(row => [row.marketId.toLowerCase(), row.swapToken.toLowerCase()])));
        setIsLoading(false);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e : new Error(String(e)));
        setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, chainLc]);

  return { data, isLoading, error };
}

// ─── Recent swap counts per market ──────────────────────────────────────────

export interface RecentSwapCountsResult {
  /** marketId (lowercase) → swap-open count within the requested window. */
  counts: Map<string, number>;
  isLoading: boolean;
}

/**
 * Counts swaps opened per market within the last `sinceSeconds` seconds.
 * Used by Hot Markets (Buy view) to rank markets by 24h volume of buy-orders.
 *
 * Pulls swap records in pages and aggregates client-side. Ponder's GraphQL
 * doesn't expose GROUP BY, so this is the simplest path. Page size is capped
 * to keep response small; for very high volumes an indexer-side aggregate
 * would scale better.
 */
export function useRecentSwapCounts(chain?: string, sinceSeconds = 86_400): RecentSwapCountsResult {
  const [counts, setCounts] = useState<Map<string, number>>(new Map());
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = `${chain?.toLowerCase() || ""}-${sinceSeconds}`;

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);

    const sinceTimestamp = Math.floor(Date.now() / 1000) - sinceSeconds;
    const filters = [
      chain ? `chain: "${sanitizeGqlString(chain.toLowerCase())}"` : "",
      `createdTimestamp_gte: ${sinceTimestamp}`,
    ]
      .filter(Boolean)
      .join(", ");

    const query = `{
      swapss(where: { ${filters} }, limit: 1000) {
        items { marketId }
      }
    }`;

    queryIndexer<{ swapss: { items: { marketId: string }[] } }>(query)
      .then(result => {
        if (cancelled) return;
        const map = new Map<string, number>();
        for (const item of result.swapss.items) {
          const key = item.marketId.toLowerCase();
          map.set(key, (map.get(key) ?? 0) + 1);
        }
        setCounts(map);
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  return { counts, isLoading };
}

// ─── Token prices ───────────────────────────────────────────────────────────

export interface TokenPricesResult {
  /** Lowercase-address → USD price. Empty map while loading. */
  prices: Map<string, number>;
  isLoading: boolean;
}

/**
 * Pulls the latest `tokenPriceSnapshot` rows from the indexer (populated by
 * DeFiLlama writes on each swap event). Returns a lookup map keyed by
 * lowercased token address. Tokens not yet snapshotted simply won't appear in
 * the map — callers should fall back to 1:1 USD if they expect stables.
 */
export function useTokenPrices(chain?: string): TokenPricesResult {
  const [prices, setPrices] = useState<Map<string, number>>(new Map());
  const [isLoading, setIsLoading] = useState(true);

  const fetchKey = chain?.toLowerCase() || "";

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);

    const chainFilter = fetchKey ? `(where: { chain: "${sanitizeGqlString(fetchKey)}" })` : "";
    const query = `{
      tokenPriceSnapshots${chainFilter} {
        items { token priceUsd }
      }
    }`;

    queryIndexer<{ tokenPriceSnapshots: { items: { token: string; priceUsd: number }[] } }>(query)
      .then(result => {
        if (cancelled) return;
        const map = new Map<string, number>();
        for (const item of result.tokenPriceSnapshots.items) {
          map.set(item.token.toLowerCase(), item.priceUsd);
        }
        setPrices(map);
        setIsLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [fetchKey]);

  return { prices, isLoading };
}

// ─── Daily metrics time series ──────────────────────────────────────────────

export interface DailyMetricsPoint {
  date: string; // "YYYY-MM-DD"
  dayTimestamp: number;
  totalSwaps: number;
  activeSwaps: number;
  marketsCount: number;
  // USD metrics (from protocol daily snapshot — safe to aggregate across tokens)
  openInterestUsd: number;
  totalVolumeUsd: number;
  weightedVolumeUsd: number;
  totalSettlementVolumeUsd: number;
  totalProtocolFeesUsd: number;
  totalCreatorFeesUsd: number;
  /** Market creation fees in USD; 0 until the indexer schema carrying it is deployed. */
  totalCreationFeesUsd: number;
  totalLpDepositedUsd: number;
  totalLpWithdrawnUsd: number;
  liquidationVolumeUsd: number;
}

function formatDay(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

// Dev mock tokens (kUSD/kBTC/kETH) aren't priced by DeFiLlama, so the indexer
// stores priceUsd=0. Override with static dev prices so portfolio aggregates
// display sensibly. Addresses come from deployedContracts.ts (autoregenerated
// on deploy) so a redeploy doesn't silently break the override.
const DEV_TOKEN_PRICES_BY_NAME: Record<string, number> = {
  MockERC20: 1, // kUSD
  MockERC20_kBTC: 75_000,
  MockERC20_kETH: 2_000,
};

const DEV_PRICE_OVERRIDES: Record<string, Record<string, number>> = (() => {
  const out: Record<string, Record<string, number>> = {};
  for (const chain of [chains.base, chains.sepolia, chains.hardhat]) {
    const chainContracts = (deployedContracts as Record<number, Record<string, { address: string }>>)[chain.id];
    if (!chainContracts) continue;
    const byAddress: Record<string, number> = {};
    for (const [name, price] of Object.entries(DEV_TOKEN_PRICES_BY_NAME)) {
      const addr = chainContracts[name]?.address;
      if (addr) byAddress[addr.toLowerCase()] = price;
    }
    out[indexerChainName(chain)] = byAddress;
  }
  return out;
})();

/**
 * Returns DeFiLlama-derived USD prices and ERC20 decimals for every token the indexer
 * has seen on the given chain. Snapshots refresh on swap events with a 5-min indexer-side
 * cache; if a token has been idle for a while, its price may be older than that.
 *
 * Data comes from `tokenPriceSnapshots` (priceUsd + timestamp) and `tokenMetrics` (decimals).
 */
/** USD price and decimals of every token the indexer has seen on `chain` (lowercased), keyed by lowercased token. */
async function fetchTokenPricesUsd(chain: string) {
  const chainFilter = `"${sanitizeGqlString(chain)}"`;
  const result = await queryIndexer<{
    tokenPriceSnapshots: { items: Array<{ token: string; priceUsd: number; timestamp: number }> };
    tokenMetricss: { items: Array<{ token: string; decimals: number }> };
  }>(`{
    tokenPriceSnapshots(where: { chain: ${chainFilter} }, limit: 1000) {
      items { token priceUsd timestamp }
    }
    tokenMetricss(where: { chain: ${chainFilter} }, limit: 1000) {
      items { token decimals }
    }
  }`);

  const priceByToken = new Map<string, number>();
  for (const item of result.tokenPriceSnapshots?.items ?? []) {
    priceByToken.set(item.token.toLowerCase(), Number(item.priceUsd ?? 0));
  }
  const overrides = DEV_PRICE_OVERRIDES[chain];
  if (overrides) {
    for (const [token, price] of Object.entries(overrides)) {
      priceByToken.set(token, price);
    }
  }
  const decimalsByToken = new Map<string, number>();
  for (const item of result.tokenMetricss?.items ?? []) {
    decimalsByToken.set(item.token.toLowerCase(), Number(item.decimals ?? 0));
  }
  return { priceByToken, decimalsByToken };
}

export function useTokenPricesUsd(chain?: string) {
  const [priceByToken, setPriceByToken] = useState<Map<string, number>>(new Map());
  const [decimalsByToken, setDecimalsByToken] = useState<Map<string, number>>(new Map());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const fetchKey = chain?.toLowerCase() || "";
  // Only the latest request may write: after a chain switch, a slower response for the
  // previous chain would otherwise land last and price the new chain with the old maps.
  const requestGenRef = useRef(0);

  const refetch = useCallback(async () => {
    const gen = ++requestGenRef.current;
    if (!fetchKey) {
      setPriceByToken(new Map());
      setDecimalsByToken(new Map());
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setError(null);
    try {
      const prices = await fetchTokenPricesUsd(fetchKey);
      if (gen !== requestGenRef.current) return;
      setPriceByToken(prices.priceByToken);
      setDecimalsByToken(prices.decimalsByToken);
      setIsLoading(false);
    } catch (e) {
      if (gen !== requestGenRef.current) return;
      setError(e as Error);
      setIsLoading(false);
    }
  }, [fetchKey]);

  useEffect(() => {
    // A new chain never inherits the previous chain's maps, even for a render.
    setPriceByToken(new Map());
    setDecimalsByToken(new Map());
    refetch();
  }, [refetch]);

  return { priceByToken, decimalsByToken, isLoading, error, refetch };
}

/**
 * Every OPEN swap in a set of markets — the whole pool's book, not one buyer's. Feeds the LP
 * exposure view (utils/lpExposure): an LP's rate risk is their share of each pool's open
 * swaps, so the query is by market, never by owner. Walks every page; disabled until a
 * chain and at least one market id are known.
 */
export function useOpenSwapsForMarkets(chain: string | undefined, marketIds: readonly string[] | undefined) {
  const ids = useMemo(() => (marketIds ?? []).map(id => id.toLowerCase()).sort(), [marketIds]);
  const query = useQuery({
    queryKey: ["openSwapsForMarkets", chain?.toLowerCase(), ids],
    queryFn: async (): Promise<SwapEntity[]> => {
      const chainLc = sanitizeGqlString(chain!.toLowerCase());
      const inList = ids.map(id => `"${sanitizeGqlString(id)}"`).join(", ");
      const { items } = await querySwaps(
        `where: { chain: "${chainLc}", status: "open", marketId_in: [${inList}] }`,
        true,
      );
      return items;
    },
    enabled: !!chain && ids.length > 0,
    // The book changes under the LP while the page is open (new buys, settlements), so poll
    // rather than rely on remounts; the caller advances its clock on the same cadence.
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: false,
  });
  return { swaps: query.data, isLoading: query.isLoading, error: query.error as Error | null, refetch: query.refetch };
}

// ─── Order book fills (RateOrderBook on Base) ───────────────────────────────

/** One order book fill as the indexer records it; amounts are collateral-token units, as strings. */
export interface OrderBookFillEntity {
  id: string;
  book: string;
  expiry: number;
  maker: string;
  taker: string;
  /** 0 = PAY_FIXED, 1 = RECEIVE_FIXED. */
  makerSide: number;
  tick: number;
  notional: string;
  /** The book's index the fill traded at. */
  indexAtFill: string;
  /** The fill's fixed leg and index units, both magnitudes; the side gives each its sign. */
  fixedLeg: string;
  indexUnits: string;
  fee: string;
  rebate: string;
  timestamp: number;
  txHash: string;
}

/** A fill's series: settled once `finalizedAt` is set, at an index within its settlement band [indexLo, indexHi]. */
export interface OrderBookSeriesEntity {
  id: string;
  /** Block time the series opened, unix seconds. */
  openedAt: number;
  indexLo: string;
  indexHi: string;
  settlementIndex: string | null;
  finalizedAt: number | null;
}

export { fillSeriesId };

/** The series with these ids, by id; an unknown id is left out. */
async function fetchOrderBookSeries(ids: readonly string[]): Promise<Map<string, OrderBookSeriesEntity>> {
  const series = new Map<string, OrderBookSeriesEntity>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return series;
  const inIds = unique.map(id => `"${sanitizeGqlString(id)}"`).join(", ");
  const { orderBookSeriess } = await queryIndexer<{ orderBookSeriess: { items: OrderBookSeriesEntity[] } }>(
    `{ orderBookSeriess(where: { id_in: [${inIds}] }, limit: 1000) { items { id openedAt indexLo indexHi settlementIndex finalizedAt } } }`,
  );
  for (const s of orderBookSeriess.items) series.set(s.id, s);
  return series;
}

/** The series `fills` belong to, read again while shown so a settlement replaces its estimate. */
export function useOrderBookSeries(fills: readonly OrderBookFillEntity[]) {
  const ids = useMemo(() => [...new Set(fills.map(fillSeriesId))].sort(), [fills]);
  const query = useQuery({
    queryKey: ["orderBookSeries", ids],
    queryFn: () => fetchOrderBookSeries(ids),
    enabled: ids.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchInterval: ORDER_BOOK_FILL_REFRESH_MS,
  });
  return query.data;
}

/** Fills read per role (maker, taker): the latest this many of each. */
export const ORDER_BOOK_FILL_LIMIT = 100;

/** How often the fills are read again while they're shown. */
const ORDER_BOOK_FILL_REFRESH_MS = 60_000;

const ORDER_BOOK_FILL_FIELDS =
  "id book expiry maker taker makerSide tick notional indexAtFill fixedLeg indexUnits fee rebate timestamp txHash";

/**
 * `account`'s fills on `books` (lowercased addresses), as maker or as taker, newest first, with the series each
 * belongs to. The indexer keeps every fill, so this reaches past the current series without scanning logs.
 */
export function useOrderBookFills(account: string | undefined, books: readonly string[]) {
  const owner = account?.toLowerCase();
  const bookList = useMemo(() => books.map(b => b.toLowerCase()).sort(), [books]);
  const query = useQuery({
    queryKey: ["orderBookFills", owner, bookList],
    queryFn: async () => {
      const inBooks = bookList.map(b => `"${sanitizeGqlString(b)}"`).join(", ");
      const byRole = (role: "maker" | "taker") =>
        `${role}: orderBookFills(where: { ${role}: "${sanitizeGqlString(owner!)}", book_in: [${inBooks}] }, orderBy: "timestamp", orderDirection: "desc", limit: ${ORDER_BOOK_FILL_LIMIT}) { items { ${ORDER_BOOK_FILL_FIELDS} } totalCount }`;
      type Page = { items: OrderBookFillEntity[]; totalCount: number };
      const { maker, taker } = await queryIndexer<{ maker: Page; taker: Page }>(
        `{ ${byRole("maker")} ${byRole("taker")} }`,
      );
      // A fill can't have the same account on both sides (the book cancels a self-trade), but dedupe anyway.
      const byId = new Map([...maker.items, ...taker.items].map(f => [f.id, f]));
      // A role cut at the limit may hold fills older than its last row that the other role's list goes past, so the
      // merge stops there: what's shown is then every fill since, the latest overall.
      const cutoff = Math.max(
        ...[maker, taker].map(p => (p.items.length < p.totalCount ? (p.items.at(-1)?.timestamp ?? 0) : 0)),
      );
      const fills = [...byId.values()].filter(f => f.timestamp >= cutoff).sort((a, b) => b.timestamp - a.timestamp);

      const series = await fetchOrderBookSeries(fills.map(fillSeriesId));
      return { fills, series, total: maker.totalCount + taker.totalCount };
    },
    enabled: !!owner && isAddress(owner) && bookList.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    // Read again while the view is open, so new trades appear (the indexer can lag a trade, and one can be made in
    // another tab) and a series' settlement replaces its estimate. React Query pauses it while the tab is hidden.
    refetchInterval: ORDER_BOOK_FILL_REFRESH_MS,
  });
  return {
    fills: query.data?.fills,
    series: query.data?.series,
    total: query.data?.total ?? 0,
    isLoading: query.isLoading,
    error: query.error as Error | null,
    refetch: query.refetch,
  };
}

/**
 * Every fill `account` made on `books` (lowercased addresses), as maker or as taker, with the series each belongs
 * to: all pages, for totals that can't stop at the latest few.
 */
export function useAllOrderBookFills(account: string | undefined, books: readonly string[]) {
  const owner = account?.toLowerCase();
  const bookList = useMemo(() => books.map(b => b.toLowerCase()).sort(), [books]);
  const query = useQuery({
    queryKey: ["allOrderBookFills", owner, bookList],
    queryFn: async () => {
      const inBooks = bookList.map(b => `"${sanitizeGqlString(b)}"`).join(", ");
      type Page = { items: OrderBookFillEntity[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
      const byRole = async (role: "maker" | "taker") => {
        const fills: OrderBookFillEntity[] = [];
        let after: string | null = null;
        // The cap guards against a non-terminating cursor, as in querySwaps.
        for (let i = 0; i < 100; i++) {
          const cursor: string = after ? `, after: "${sanitizeGqlString(after)}"` : "";
          const { orderBookFills }: { orderBookFills: Page } = await queryIndexer(
            `{ orderBookFills(where: { ${role}: "${sanitizeGqlString(owner!)}", book_in: [${inBooks}] }, limit: 1000${cursor}) { items { ${ORDER_BOOK_FILL_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
          );
          fills.push(...orderBookFills.items);
          if (!orderBookFills.pageInfo.hasNextPage || !orderBookFills.pageInfo.endCursor) return fills;
          after = orderBookFills.pageInfo.endCursor;
        }
        throw new Error("useAllOrderBookFills: pagination exceeded safety cap (100 × 1000 rows)");
      };
      const [maker, taker] = await Promise.all([byRole("maker"), byRole("taker")]);
      const fills = [...new Map([...maker, ...taker].map(f => [f.id, f])).values()];
      const series = await fetchOrderBookSeries(fills.map(fillSeriesId));
      return { fills, series };
    },
    enabled: !!owner && isAddress(owner) && bookList.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchInterval: ORDER_BOOK_FILL_REFRESH_MS,
  });
  return {
    fills: query.data?.fills,
    series: query.data?.series,
    isLoading: query.isLoading,
    error: query.error as Error | null,
  };
}
