import type { Account, Address, Chain, Client, Hash, Hex, Transport, WalletClient } from "viem";
import { getBlock } from "viem/actions";
import { createApiClient, type ApiClient } from "./api";
import { KAIROS_ENDPOINTS, type KairosEnvironment, type SupportedChainId } from "./chains";
import {
  buildBuySwapArgs,
  buySwapCall,
  earlyExitMinAmount,
  exitSwapEarlyCall,
  getApprovalCalls,
  getBaseRate,
  getKairosContracts,
  getLpPositions,
  getMarket,
  getMarkets,
  getPoolState,
  getProtocolFeeRate,
  getRedeemCalls,
  getReferenceRate,
  getSwapNetAmount,
  getSwapPosition,
  getSwapQuote,
  getWrapCalls,
  getWrappedPosition,
  getWrappedTokenId,
  makePaymentCall,
  pairMarkets,
  previewEarlyExit,
  previewSupply,
  previewWithdraw,
  sendCalls,
  supplyCollateralCall,
  supplySlippage,
  withdrawCollateralCall,
  withdrawSlippage,
  type GetMarketsOptions,
  type KairosCall,
} from "./contracts";
import { resolveChainId } from "./contracts/shared";
import { isPoolWiped } from "./math/pool";
import { createIndexerClient, type IndexerClient } from "./indexer";
import type { SlippageBps } from "./types";

export interface KairosClientConfig {
  /** viem client used for reads and simulations. */
  publicClient: Client;
  /** Signs and sends transactions for `send`. Optional for read-only use. */
  walletClient?: WalletClient<Transport, Chain | undefined, Account>;
  /** Defaults to `publicClient.chain.id`. */
  chainId?: number;
  /** Which Kairos indexer/API to use. Default "production". */
  environment?: KairosEnvironment;
  /** Override the indexer GraphQL URL (e.g. a self-hosted indexer). */
  indexerUrl?: string;
  /** Override the REST API base URL. */
  apiUrl?: string;
  /** Fetch implementation for the indexer and API. Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
}

type ChainBound<T> = Omit<T, "chainId">;

/**
 * One object for an app's whole Kairos integration, bound to a chain: on-chain reads,
 * transaction planning (`prepare*` return the quote or preview plus the ordered calls to
 * send, approvals included), and the indexer and API clients.
 *
 * Every `prepare*` result's `calls` can go to `send` (with a walletClient), to wagmi's
 * `writeContract` one by one, or into a Safe / smart-account batch.
 */
export function createKairosClient(config: KairosClientConfig) {
  const client = config.publicClient;
  const chainId: SupportedChainId = resolveChainId(client, config.chainId);
  const endpoints = KAIROS_ENDPOINTS[config.environment ?? "production"];
  const indexer: IndexerClient = createIndexerClient({ url: config.indexerUrl ?? endpoints.indexer, fetch: config.fetch });
  const api: ApiClient = createApiClient({ url: config.apiUrl ?? endpoints.api, fetch: config.fetch });
  const contracts = getKairosContracts(chainId);
  const at = { chainId } as const;
  if (config.walletClient?.chain && config.walletClient.chain.id !== chainId) {
    throw new Error(`walletClient is on chain ${config.walletClient.chain.id}, the Kairos client on ${chainId}`);
  }

  async function withApproval(token: Address, owner: Address, amount: bigint, call: KairosCall) {
    const approvals = await getApprovalCalls(client, { token, owner, spender: contracts.swapCore.address, amount });
    return [...approvals, call] as KairosCall[];
  }

  return {
    chainId,
    contracts,
    indexer,
    api,

    // ── Reads ───────────────────────────────────────────────────────────────────
    getMarkets: (opts: ChainBound<GetMarketsOptions> = {}) => getMarkets(client, { ...opts, ...at }),
    getMarket: (marketId: string) => getMarket(client, { marketId, ...at }),
    /** Markets grouped into pay-fixed / receive-fixed pairs. */
    getMarketPairs: async (opts: ChainBound<GetMarketsOptions> = {}) => pairMarkets(await getMarkets(client, { ...opts, ...at })),
    getPoolState: (marketId: string) => getPoolState(client, { marketId, ...at }),
    getBaseRate: (marketId: string) => getBaseRate(client, { marketId, ...at }),
    getReferenceRate: (marketId: string, windowSeconds?: number) => getReferenceRate(client, { marketId, windowSeconds, ...at }),
    getProtocolFeeRate: () => getProtocolFeeRate(client, at),
    getSwapQuote: (opts: { marketId: string; notional: bigint; blockNumber?: bigint }) => getSwapQuote(client, { ...opts, ...at }),
    getSwapPosition: (swapId: string) => getSwapPosition(client, { swapId, ...at }),
    getSwapNetAmount: (swapId: string) => getSwapNetAmount(client, { swapId, ...at }),
    getLpPositions: (account: Address, marketIds?: readonly string[]) => getLpPositions(client, { account, marketIds, ...at }),
    getWrappedPosition: (tokenId: bigint) => getWrappedPosition(client, { tokenId, ...at }),
    getWrappedTokenId: (swapId: string) => getWrappedTokenId(client, { swapId, ...at }),

    /** An account's swaps from the indexer, newest first (all pages). */
    getSwapsByOwner: (owner: Address, opts: { status?: "open" | "expired" | "earlyExit" | "liquidated" } = {}) =>
      indexer.getAllSwaps({ chainId, owner, ...(opts.status ? { status: [opts.status] } : {}) }),

    /**
     * Open swaps past expiry that nobody has settled yet. While a market has any, LP deposits and
     * withdrawals revert E415: settle them first with `prepareSettle` (anyone may).
     */
    getSettleableSwapIds: async (opts: { marketId?: string } = {}): Promise<Hex[]> => {
      const [swaps, block] = await Promise.all([
        indexer.getAllSwaps({ chainId, status: ["open"], ...(opts.marketId ? { marketIds: [opts.marketId] } : {}) }),
        getBlock(client),
      ]);
      const now = Number(block.timestamp);
      return swaps.filter(s => s.entryTimestamp + s.swapTerm <= now).map(s => s.swapId as Hex);
    },

    // ── Transaction planning ───────────────────────────────────────────────────
    /**
     * Quote a swap and build the calls to open it: any approval SwapCore needs, then buySwap with
     * slippage bounds. Throws when buySwap would revert (capacity, dust, oracle state).
     */
    prepareBuySwap: async (opts: { marketId: string; notional: bigint; account: Address; onBehalfOf?: Address; slippage?: SlippageBps }) => {
      const quote = await getSwapQuote(client, { marketId: opts.marketId, notional: opts.notional, ...at });
      const args = buildBuySwapArgs(quote, { onBehalfOf: opts.onBehalfOf ?? opts.account, slippage: opts.slippage });
      const calls = await withApproval(quote.swapToken, opts.account, args.approvalAmount, buySwapCall(chainId, args));
      return { quote, args, calls };
    },

    /**
     * Preview a deposit and build the calls: approval, then supplyCollateral with minSharesOut.
     * Refuses a wiped pool (outstanding shares, ~zero collateral), where a deposit is priced at the
     * share-price floor and immediately diluted into the dead shares, unless `allowWipedPool`.
     */
    prepareSupply: async (opts: {
      marketId: string;
      amount: bigint;
      account: Address;
      onBehalfOf?: Address;
      slippageBps?: number;
      allowWipedPool?: boolean;
    }) => {
      const [preview, market] = await Promise.all([
        previewSupply(client, { marketId: opts.marketId, amount: opts.amount, ...at }),
        getMarket(client, { marketId: opts.marketId, ...at }),
      ]);
      if (!opts.allowWipedPool && isPoolWiped(market.pool.totalShares, market.pool.totalCollateral)) {
        throw new Error(`Pool ${opts.marketId} is wiped: a deposit would be diluted into worthless shares`);
      }
      const { minSharesOut } = supplySlippage(preview, opts.slippageBps);
      const supply = supplyCollateralCall(chainId, {
        marketId: opts.marketId,
        amount: opts.amount,
        onBehalfOf: opts.onBehalfOf ?? opts.account,
        minSharesOut,
      });
      return { preview, calls: await withApproval(market.swapToken, opts.account, opts.amount, supply) };
    },

    /** Preview a withdrawal (`amount = FULL_EXIT_AMOUNT` for everything) and build the call. */
    prepareWithdraw: async (opts: { marketId: string; amount: bigint; account: Address; receiver?: Address; slippageBps?: number }) => {
      const preview = await previewWithdraw(client, { marketId: opts.marketId, account: opts.account, amount: opts.amount, ...at });
      const call = withdrawCollateralCall(chainId, {
        marketId: opts.marketId,
        amount: opts.amount,
        onBehalfOf: opts.account,
        receiver: opts.receiver ?? opts.account,
        ...withdrawSlippage(preview, opts.slippageBps),
      });
      return { preview, calls: [call] as KairosCall[] };
    },

    /** Simulate an early exit and build the call with a minExitAmount floor. */
    prepareEarlyExit: async (opts: { swapId: string; account: Address; slippageBps?: number }) => {
      const preview = await previewEarlyExit(client, { swapId: opts.swapId, account: opts.account, ...at });
      const call = exitSwapEarlyCall(chainId, {
        requests: [{ swapId: opts.swapId, minExitAmount: earlyExitMinAmount(preview.totalReturned, opts.slippageBps) }],
        onBehalfOf: opts.account,
      });
      return { preview, calls: [call] as KairosCall[] };
    },

    /** Settle expired swaps, in batches of `batchSize` (default 20) per transaction. */
    prepareSettle: (swapIds: readonly string[], batchSize = 20): KairosCall[] => {
      if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError(`batchSize must be a positive integer`);
      const calls: KairosCall[] = [];
      for (let i = 0; i < swapIds.length; i += batchSize) {
        calls.push(makePaymentCall(chainId, { swapIds: swapIds.slice(i, i + batchSize) }));
      }
      return calls;
    },

    /** Calls to wrap a swap as an NFT (authorizes the wrapper first if needed). */
    prepareWrap: async (opts: { swapId: string; account: Address }) =>
      [...(await getWrapCalls(client, { ...opts, ...at }))] as KairosCall[],

    /** Calls to redeem a settled wrapped position (claims escrow first if needed). */
    prepareRedeem: async (tokenId: bigint) => [...(await getRedeemCalls(client, { tokenId, ...at }))] as KairosCall[],

    /** Send calls in order with the configured walletClient, waiting for each to succeed. */
    send: (calls: readonly KairosCall[]): Promise<Hash[]> => {
      if (!config.walletClient) throw new Error("createKairosClient: pass a walletClient to send transactions");
      return sendCalls(config.walletClient, client, calls);
    },
  };
}

export type KairosClient = ReturnType<typeof createKairosClient>;
