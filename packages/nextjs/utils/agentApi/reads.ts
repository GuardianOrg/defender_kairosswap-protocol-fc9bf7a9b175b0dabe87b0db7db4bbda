/**
 * Server-side chain reads for the public agent API. Every number comes from the same view functions the
 * app reads (Views, Utils, SwapFormulas, Admin), so an API quote and an in-app quote agree. Each request's
 * reads are pinned to one block, so a quote is internally consistent.
 *
 * Server-only: reads the private RPC URLs (same env vars as app/api/rpc/[chainId]).
 */
import { MIN_LOAN_TERM_SECONDS } from "./loans";
import { liquidationHealth, positionState } from "./positions";
import { amountField, directionOf, marketLabel, referenceRateLabel, wadField } from "./quote";
import {
  type Abi,
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type PublicClient,
  createPublicClient,
  encodeFunctionData,
  erc20Abi,
  http,
  parseAbi,
} from "viem";
import { base, mainnet, sepolia } from "viem/chains";
import deployedContracts from "~~/contracts/deployedContracts";
import { MARKET_WHITELIST, RETIRED_MARKETS } from "~~/market_whitelist";
import {
  AAVE_DATA_PROVIDER_ABI,
  AAVE_DEBT_TOKEN_ABI,
  AAVE_ORACLE_ABI,
  AAVE_POOL_ABI,
  FIXED_RATE_LOAN_ROUTER_ABI,
} from "~~/utils/aave/abis";
import { AAVE_V3, type CollateralOption } from "~~/utils/aave/addresses";
import { INDEXER_URL } from "~~/utils/apiBase";

export const AGENT_API_CHAINS = { 1: mainnet, 8453: base, 11155111: sepolia } as const;
export type AgentChainId = keyof typeof AGENT_API_CHAINS;
export const DEFAULT_CHAIN_ID: AgentChainId = 1;

export const isAgentChainId = (v: number): v is AgentChainId => v in AGENT_API_CHAINS;

/** Notional (whole tokens) the market list quotes its indicative rate at. */
export const REFERENCE_NOTIONAL_TOKENS = 1_000n;

// Read at first use, not import: Amplify injects env vars lazily. Unset falls back to viem's public RPC.
const rpcUrl = (chainId: AgentChainId): string | undefined =>
  ({ 1: process.env.RPC_URL_MAINNET, 8453: process.env.RPC_URL_BASE, 11155111: process.env.RPC_URL_SEPOLIA })[chainId];

const clients = new Map<AgentChainId, PublicClient>();
const getClient = (chainId: AgentChainId): PublicClient => {
  let client = clients.get(chainId);
  if (!client) {
    client = createPublicClient({
      chain: AGENT_API_CHAINS[chainId],
      transport: http(rpcUrl(chainId), { timeout: 8_000 }),
    }) as PublicClient;
    clients.set(chainId, client);
  }
  return client;
};

type Deployed = Record<string, { address: Address; abi: Abi }>;
const deployedOn = (chainId: number): Deployed => ((deployedContracts as any)[chainId] ?? {}) as Deployed;

/** The contracts an integrator calls, by deployment name. `SwapCore` is the protocol proxy (SwapStore). */
export const INTEGRATOR_CONTRACTS = [
  "SwapCore",
  "Views",
  "Utils",
  "SwapFormulas",
  "Admin",
  "AaveFixedRateLoanRouter",
  "SwapPositionWrapper",
] as const;
export type IntegratorContract = (typeof INTEGRATOR_CONTRACTS)[number];

export const getIntegratorContracts = (chainId: number) => {
  const deployed = deployedOn(chainId);
  const out: Partial<Record<IntegratorContract, { address: Address; abi: Abi }>> = {};
  for (const name of INTEGRATOR_CONTRACTS) if (deployed[name]) out[name] = deployed[name];
  return out;
};

const requireContract = (chainId: number, name: IntegratorContract) => {
  const c = deployedOn(chainId)[name];
  if (!c) throw new Error(`${name} is not deployed on chain ${chainId}`);
  return c;
};

/** Deployment-record name for an address on this chain (used to name oracles). */
const nameByAddress = (chainId: number): Map<string, string> => {
  const map = new Map<string, string>();
  for (const [name, c] of Object.entries(deployedOn(chainId))) map.set(c.address.toLowerCase(), name);
  return map;
};

export const listedMarketIds = (chainId: number): `0x${string}`[] =>
  (MARKET_WHITELIST[chainId] ?? []).map(id => id.toLowerCase() as `0x${string}`);

export const listingStatus = (chainId: number, marketId: string): "listed" | "retired" | "unlisted" => {
  const id = marketId.toLowerCase();
  if (listedMarketIds(chainId).includes(id as `0x${string}`)) return "listed";
  if ((RETIRED_MARKETS[chainId] ?? []).some(r => r.toLowerCase() === id)) return "retired";
  return "unlisted";
};

/** Types.Market as viem decodes it from Views.viewMarkets. */
interface MarketStruct {
  baseSwapRateOracle: Address;
  referenceRateOracle: Address;
  swapToken: Address;
  leverageMultiplier: bigint;
  swapTerm: number;
  rateType: number;
  exists: boolean;
  correspondingMarketId: `0x${string}`;
  pool: { totalShares: bigint; totalCollateral: bigint; lockedCollateral: bigint };
  earlyExitAllowed: boolean;
  earlyExitFee: bigint;
  liquidationIncentive: bigint;
  terminated: boolean;
  riskPremiumOracle: Address;
  lpWhitelistEnabled: boolean;
  minCollateral: bigint;
}

export interface MarketSnapshot {
  id: `0x${string}`;
  struct: MarketStruct;
  token: { address: Address; symbol: string; decimals: number };
  referenceOracleName?: string;
  baseRate: bigint | null;
  riskPremium: bigint | null;
  floatingRate: bigint | null;
  availableLiquidity: bigint | null;
}

/** The two views every `CumulativeIndexBorrowAave` reference oracle exposes. */
const AAVE_INDEX_ORACLE_ABI = parseAbi([
  "function aavePool() view returns (address)",
  "function asset() view returns (address)",
]) as Abi;

type Call = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

const multicall = async (client: PublicClient, blockNumber: bigint, calls: Call[]) => {
  const results = await client.multicall({ contracts: calls as any, allowFailure: true, blockNumber });
  return results.map(r => (r.status === "success" ? (r.result as unknown) : null));
};

/** Pin reads to the latest block so every figure in one response comes from the same state. */
export const latestBlock = (chainId: AgentChainId) => getClient(chainId).getBlockNumber();

/** Config + live rates for `ids` at `blockNumber`. Missing markets are dropped. */
export const readMarketSnapshots = async (
  chainId: AgentChainId,
  ids: `0x${string}`[],
  blockNumber: bigint,
): Promise<MarketSnapshot[]> => {
  if (ids.length === 0) return [];
  const client = getClient(chainId);
  const views = requireContract(chainId, "Views");
  const utils = requireContract(chainId, "Utils");

  const structs = (await client.readContract({
    address: views.address,
    abi: views.abi,
    functionName: "viewMarkets",
    args: [ids],
    blockNumber,
  })) as unknown as MarketStruct[];

  const present = ids.map((id, i) => ({ id, struct: structs[i] })).filter(m => m.struct?.exists);
  const tokens = [...new Set(present.map(m => m.struct.swapToken.toLowerCase() as Address))];
  const tokenReads = await multicall(
    client,
    blockNumber,
    tokens.flatMap(address => [
      { address, abi: erc20Abi as Abi, functionName: "symbol" },
      { address, abi: erc20Abi as Abi, functionName: "decimals" },
    ]),
  );
  const tokenInfo = new Map(
    tokens.map((address, i) => [
      address,
      { address, symbol: (tokenReads[2 * i] as string) ?? "?", decimals: Number(tokenReads[2 * i + 1] ?? 18) },
    ]),
  );

  const rateReads = await multicall(
    client,
    blockNumber,
    present.flatMap(({ id, struct }) => [
      { address: views.address, abi: views.abi, functionName: "getBaseRate", args: [id] },
      { address: views.address, abi: views.abi, functionName: "getCalculatedAvailableLiquidity", args: [id] },
      // Returns 0 for a market with no premium oracle (address(0)), as buySwap does.
      {
        address: utils.address,
        abi: utils.abi,
        functionName: "getRiskPremiumOracleRate",
        args: [struct.riskPremiumOracle],
      },
      { address: utils.address, abi: utils.abi, functionName: "getOracleRate", args: [struct.referenceRateOracle] },
      // Cumulative Aave index oracles have no getRate() (getOracleRate reverts on them) but expose
      // their Aave pool and asset, so the live rate is read from the reserve below.
      { address: struct.referenceRateOracle, abi: AAVE_INDEX_ORACLE_ABI, functionName: "aavePool" },
      { address: struct.referenceRateOracle, abi: AAVE_INDEX_ORACLE_ABI, functionName: "asset" },
    ]),
  );
  const PER = 6;

  // Aave reserve reads for markets whose reference oracle had no spot rate, deduped by (pool, asset).
  const reserveKey = (i: number) => {
    const pool = rateReads[PER * i + 4] as Address | null;
    const asset = rateReads[PER * i + 5] as Address | null;
    return rateReads[PER * i + 3] === null && pool && asset ? `${pool}:${asset}`.toLowerCase() : null;
  };
  const reserves = [...new Set(present.map((_, i) => reserveKey(i)).filter((k): k is string => k !== null))];
  const reserveReads = await multicall(
    client,
    blockNumber,
    reserves.map(key => {
      const [pool, asset] = key.split(":") as [Address, Address];
      return { address: pool, abi: AAVE_POOL_ABI as Abi, functionName: "getReserveData", args: [asset] };
    }),
  );
  // currentVariableBorrowRate is a RAY APR (per-second compounding); RAY → WAD is ÷1e9.
  const aaveRateWad = new Map(
    reserves.map((key, j) => {
      const data = reserveReads[j] as { currentVariableBorrowRate: bigint } | null;
      return [key, data ? data.currentVariableBorrowRate / 10n ** 9n : null];
    }),
  );

  const names = nameByAddress(chainId);
  return present.map(({ id, struct }, i) => {
    const key = reserveKey(i);
    return {
      id,
      struct,
      token: tokenInfo.get(struct.swapToken.toLowerCase() as Address)!,
      referenceOracleName: names.get(struct.referenceRateOracle.toLowerCase()),
      baseRate: rateReads[PER * i] as bigint | null,
      availableLiquidity: rateReads[PER * i + 1] as bigint | null,
      riskPremium: rateReads[PER * i + 2] as bigint | null,
      floatingRate: key ? (aaveRateWad.get(key) ?? null) : (rateReads[PER * i + 3] as bigint | null),
    };
  });
};

/**
 * Quote-time reads at `notional`: the BUY_FIXED all-in rate and seasoned util fee exactly as buySwap prices
 * them, plus the paired market's base rate (buySwap sizes buyer collateral off the larger-magnitude quote
 * of the pair). `twinId` null = unpaired market.
 */
export const readPricing = async (
  chainId: AgentChainId,
  id: `0x${string}`,
  twinId: `0x${string}` | null,
  notional: bigint,
  blockNumber: bigint,
) => {
  const views = requireContract(chainId, "Views");
  const [swapRate, utilFee, twinBaseRate] = await multicall(getClient(chainId), blockNumber, [
    { address: views.address, abi: views.abi, functionName: "calculateSwapRate", args: [id, notional] },
    { address: views.address, abi: views.abi, functionName: "previewUtilizationFee", args: [id, notional] },
    ...(twinId ? [{ address: views.address, abi: views.abi, functionName: "getBaseRate", args: [twinId] }] : []),
  ]);
  return {
    swapRate: swapRate as bigint | null,
    utilFee: utilFee as bigint | null,
    twinBaseRate: twinId ? ((twinBaseRate ?? null) as bigint | null) : undefined,
  };
};

/**
 * Indicative all-in fixed rate per BUY_FIXED market at REFERENCE_NOTIONAL_TOKENS, one multicall for the
 * whole list. BUY_FLOATING markets map to null: their fixed leg is `baseRate`, already in the snapshot.
 */
export const readIndicativeSwapRates = async (chainId: AgentChainId, snaps: MarketSnapshot[], blockNumber: bigint) => {
  const views = requireContract(chainId, "Views");
  const fixed = snaps.filter(m => m.struct.rateType === 0);
  const reads = await multicall(
    getClient(chainId),
    blockNumber,
    fixed.map(m => ({
      address: views.address,
      abi: views.abi,
      functionName: "calculateSwapRate",
      args: [m.id, REFERENCE_NOTIONAL_TOKENS * 10n ** BigInt(m.token.decimals)],
    })),
  );
  const byId = new Map(fixed.map((m, i) => [m.id, reads[i] as bigint | null]));
  return (id: `0x${string}`) => byId.get(id) ?? null;
};

export const readProtocolFeeRate = async (chainId: AgentChainId, blockNumber: bigint) => {
  const admin = requireContract(chainId, "Admin");
  return (await getClient(chainId).readContract({
    address: admin.address,
    abi: admin.abi,
    functionName: "PROTOCOL_FEE_RATE",
    blockNumber,
  })) as bigint;
};

/** SwapFormulas.calculateBuyerCollateral — the authoritative collateral buySwap posts. */
export const readBuyerCollateral = async (
  chainId: AgentChainId,
  args: readonly [bigint, bigint, bigint, bigint, bigint, bigint],
  blockNumber: bigint,
) => {
  const formulas = requireContract(chainId, "SwapFormulas");
  return (await getClient(chainId).readContract({
    address: formulas.address,
    abi: formulas.abi,
    functionName: "calculateBuyerCollateral",
    args,
    blockNumber,
  })) as bigint;
};

/** ERC-20 allowance `owner` has granted `spender`, at `blockNumber`. */
export const readAllowance = async (
  chainId: AgentChainId,
  token: Address,
  owner: Address,
  spender: Address,
  blockNumber: bigint,
) =>
  getClient(chainId).readContract({
    address: token,
    abi: erc20Abi,
    functionName: "allowance",
    args: [owner, spender],
    blockNumber,
  });

// ─── Positions (phase 2a) ────────────────────────────────────────────────────────────────

/** Types.SwapPosition as viem decodes it from Views.viewSwap. */
export interface SwapStruct {
  marketId: `0x${string}`;
  userAddress: Address;
  settled: boolean;
  isEarlyExit: boolean;
  collateralBalance: bigint;
  notionalAmount: bigint;
  baseRate: bigint;
  swapRate: bigint;
  entryTimestamp: bigint;
  entryFloatingIndex: bigint;
  poolCollateralBacking: bigint;
  utilFee: bigint;
  riskPremium: bigint;
  liquidationBounty: bigint;
}

export interface SwapSnapshot {
  id: `0x${string}`;
  swap: SwapStruct;
  /** SwapCore.getBuyerSettlementValue: what the buyer could claim now (conservative while open). */
  buyerValue: bigint | null;
  /** SwapCore.getSwapNetAmount, accrued to now. Null when it reverts (e.g. settled, E450). */
  net: { amount: bigint; recipient: number } | null;
}

export const blockTimestamp = async (chainId: AgentChainId, blockNumber: bigint) =>
  (await getClient(chainId).getBlock({ blockNumber })).timestamp;

/** Swap structs and live values for `ids` at `blockNumber`. Ids that don't exist are dropped. */
/** SwapCore.earlyExitGainCapped(marketId); false on implementations that predate the gain cap (no getter). */
export const readEarlyExitGainCapped = async (chainId: AgentChainId, marketId: `0x${string}`, blockNumber: bigint) => {
  const [capped] = await multicall(getClient(chainId), blockNumber, [
    {
      address: requireContract(chainId, "SwapCore").address,
      abi: parseAbi(["function earlyExitGainCapped(bytes32) view returns (bool)"]) as Abi,
      functionName: "earlyExitGainCapped",
      args: [marketId],
    },
  ]);
  return capped === true;
};

export const readSwapSnapshots = async (
  chainId: AgentChainId,
  ids: `0x${string}`[],
  blockNumber: bigint,
): Promise<SwapSnapshot[]> => {
  if (ids.length === 0) return [];
  const views = requireContract(chainId, "Views");
  const core = requireContract(chainId, "SwapCore");
  const reads = await multicall(
    getClient(chainId),
    blockNumber,
    ids.flatMap(id => [
      { address: views.address, abi: views.abi, functionName: "viewSwap", args: [id] },
      { address: core.address, abi: core.abi, functionName: "getBuyerSettlementValue", args: [id] },
      { address: core.address, abi: core.abi, functionName: "getSwapNetAmount", args: [id] },
    ]),
  );
  return ids
    .map((id, i) => {
      const net = reads[3 * i + 2] as readonly [bigint, number] | null;
      return {
        id,
        swap: reads[3 * i] as SwapStruct | null,
        buyerValue: reads[3 * i + 1] as bigint | null,
        net: net ? { amount: net[0], recipient: Number(net[1]) } : null,
      };
    })
    .filter((s): s is SwapSnapshot => s.swap !== null && s.swap.entryTimestamp > 0n);
};

/** SwapCore's ABI plus every protocol error (library reverts surface errors SwapCore's ABI lacks). */
const coreAbiWithErrors = (chainId: number): Abi => {
  const core = requireContract(chainId, "SwapCore").abi;
  const known = new Set(core.filter(x => x.type === "error").map(x => (x as { name: string }).name));
  const extra = (deployedOn(chainId).Errors?.abi ?? []).filter(
    x => x.type === "error" && !known.has((x as { name: string }).name),
  );
  return [...core, ...extra] as Abi;
};

export type SimulationResult = { ok: true } | { ok: false; errorName: string | null };

/**
 * eth_call a SwapCore write as `account` (or anonymously) at `blockNumber` and report whether it would
 * revert, with the custom error name when there is one. Nothing is sent.
 */
export const simulateCore = async (
  chainId: AgentChainId,
  functionName: "exitSwapEarly" | "makePayment",
  args: readonly unknown[],
  blockNumber: bigint,
  account?: Address,
): Promise<SimulationResult> => {
  const core = requireContract(chainId, "SwapCore");
  try {
    await getClient(chainId).simulateContract({
      address: core.address,
      abi: coreAbiWithErrors(chainId),
      functionName,
      args,
      account,
      blockNumber,
    } as any);
    return { ok: true };
  } catch (err) {
    if (err instanceof BaseError) {
      const reverted = err.walk(e => e instanceof ContractFunctionRevertedError);
      if (reverted instanceof ContractFunctionRevertedError) {
        return { ok: false, errorName: reverted.data?.errorName ?? null };
      }
    }
    throw err; // RPC failure, not a revert: the route reports it as upstream trouble.
  }
};

export const encodeCore = (
  chainId: number,
  functionName: "exitSwapEarly" | "makePayment" | "liquidateSwap",
  args: readonly unknown[],
) => encodeFunctionData({ abi: requireContract(chainId, "SwapCore").abi, functionName, args } as any);

// The `chain` value the Ponder indexer stamps on rows. Mirrors INDEXER_CHAIN_NAMES in
// utils/scaffold-eth/networks.ts, which can't be imported here (it pulls in a client store).
const INDEXER_CHAIN: Record<AgentChainId, string> = { 1: "mainnet", 8453: "base", 11155111: "sepolia" };

export interface IndexedSwap {
  swapId: `0x${string}`;
  marketId: `0x${string}`;
  status: "open" | "expired" | "earlyExit" | "liquidated";
  notionalAmount: string;
  entryTimestamp: number;
  swapTerm: number;
  closedTimestamp: number | null;
  amountSettled: string | null;
  netRecipient: number | null;
  buyerCollateralReleased: string | null;
}

/** Indexer GraphQL. Throws on any failure so callers can fall back to explicit swap ids. */
const queryIndexer = async <T>(query: string): Promise<T> => {
  const res = await fetch(INDEXER_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(8_000),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`indexer ${res.status}`);
  const json = (await res.json()) as { data?: T; errors?: unknown };
  if (!json.data) throw new Error(`indexer error: ${JSON.stringify(json.errors).slice(0, 200)}`);
  return json.data;
};

const SWAP_FIELDS =
  "swapId marketId status notionalAmount entryTimestamp swapTerm closedTimestamp amountSettled netRecipient buyerCollateralReleased";

/** Ponder page cursors are opaque base64-like strings; anything else is refused before it reaches GraphQL. */
export const isIndexerCursor = (v: string) => v.length <= 512 && /^[A-Za-z0-9+/=_-]+$/.test(v);

/**
 * One page of a wallet's swaps from the indexer, newest first, filtered by status in the query (so old open
 * swaps are never crowded out by newer closed ones). `account` must be a validated address and `after` a
 * cursor that passed isIndexerCursor. `nextCursor` is null on the last page.
 */
export const indexedSwapsFor = async (
  chainId: AgentChainId,
  account: Address,
  which: "open" | "closed",
  limit: number,
  after?: string,
) => {
  const status = which === "open" ? `status: "open"` : `status_not: "open"`;
  const data = await queryIndexer<{
    swapss: { items: IndexedSwap[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } };
  }>(
    `{ swapss(where: { buyer: "${account.toLowerCase()}", chain: "${INDEXER_CHAIN[chainId]}", ${status} }, ` +
      `orderBy: "createdTimestamp", orderDirection: "desc", limit: ${limit}${after ? `, after: "${after}"` : ""}) ` +
      `{ items { ${SWAP_FIELDS} } pageInfo { hasNextPage endCursor } } }`,
  );
  const { items, pageInfo } = data.swapss;
  return { items, nextCursor: pageInfo.hasNextPage ? pageInfo.endCursor : null };
};

/**
 * Swaps in a market that have matured but are still unsettled, as of `now`: the ones whose settlement an
 * early exit in that market waits on (E415). Best effort: [] if the indexer is unavailable.
 */
export const expiredUnsettledIn = async (
  chainId: AgentChainId,
  marketId: `0x${string}`,
  swapTerm: number,
  now: bigint,
): Promise<`0x${string}`[]> => {
  try {
    const data = await queryIndexer<{ swapss: { items: { swapId: `0x${string}` }[] } }>(
      `{ swapss(where: { marketId: "${marketId.toLowerCase()}", chain: "${INDEXER_CHAIN[chainId]}", status: "open", ` +
        `entryTimestamp_lte: ${Number(now) - swapTerm} }, limit: 25) { items { swapId } } }`,
    );
    return data.swapss.items.map(i => i.swapId);
  } catch {
    return [];
  }
};

/** JSON shape of one market, shared by /markets and /quote. */
export const marketJson = (chainId: number, m: MarketSnapshot) => {
  const s = m.struct;
  const direction = directionOf(s.rateType);
  return {
    marketId: m.id,
    label: marketLabel(m.token.symbol, m.referenceOracleName, s.swapTerm, s.rateType),
    direction,
    youPay:
      direction === "BUY_FIXED" ? "fixed rate (swapRate)" : "floating reference rate + utilization fee + risk premium",
    youReceive: direction === "BUY_FIXED" ? "floating reference rate" : "fixed rate (baseRate)",
    pairedMarketId: s.correspondingMarketId,
    listing: listingStatus(chainId, m.id),
    status: s.terminated ? "terminated" : "active",
    swapToken: m.token,
    referenceRate: {
      oracle: s.referenceRateOracle,
      description: referenceRateLabel(m.referenceOracleName),
      current: m.floatingRate === null ? null : wadField(m.floatingRate),
      // Aave markets: the reserve's variable borrow APR right now. The floating leg settles on the
      // borrow index's growth over the term, which compounds this rate.
      currentBasis: "instantaneous annual rate (Aave variable borrow APR)",
    },
    baseRate: m.baseRate === null ? null : wadField(m.baseRate),
    riskPremium: m.riskPremium === null ? null : wadField(m.riskPremium),
    termSeconds: s.swapTerm,
    termDays: s.swapTerm / 86_400,
    leverageMultiplier: wadField(s.leverageMultiplier).wad,
    leverage: Number(s.leverageMultiplier) / 1e18,
    earlyExitAllowed: s.earlyExitAllowed,
    earlyExitFee: wadField(s.earlyExitFee),
    liquidationIncentive: wadField(s.liquidationIncentive),
    minCollateral: amountField(s.minCollateral, m.token.decimals),
    availableNotional: m.availableLiquidity === null ? null : amountField(m.availableLiquidity, m.token.decimals),
    pool: {
      totalCollateral: amountField(s.pool.totalCollateral, m.token.decimals),
      lockedCollateral: amountField(s.pool.lockedCollateral, m.token.decimals),
      lpWhitelistEnabled: s.lpWhitelistEnabled,
    },
    appUrl: `https://kairosswap.com/market/${m.id}`,
  };
};

/**
 * JSON shape of one position, shared by /positions, /position and /build-exit. `market` may be missing
 * when the swap's market is unknown on this chain; amounts then fall back to 18 decimals.
 */
export const positionJson = (s: SwapSnapshot, m: MarketSnapshot | undefined, now: bigint) => {
  const decimals = m?.token.decimals ?? 18;
  const amt = (v: bigint) => amountField(v, decimals);
  const term = BigInt(m?.struct.swapTerm ?? 0);
  const maturesAt = s.swap.entryTimestamp + term;
  const state = positionState({ settled: s.swap.settled, entryTimestamp: s.swap.entryTimestamp, swapTerm: term, now });
  const isFixed = m?.struct.rateType === 0;
  const health =
    state === "open" && s.net
      ? liquidationHealth({
          netAmount: s.net.amount,
          netRecipient: s.net.recipient,
          collateralBalance: s.swap.collateralBalance,
          poolCollateralBacking: s.swap.poolCollateralBacking,
          liquidationIncentive: m?.struct.liquidationIncentive ?? 0n,
        })
      : null;
  const posted = s.swap.collateralBalance + s.swap.liquidationBounty;
  const availableActions: string[] = [];
  if (state === "open" && m?.struct.earlyExitAllowed) availableActions.push("build_early_exit");
  if (state === "awaiting_settlement") availableActions.push("build_settle");
  return {
    swapId: s.id,
    owner: s.swap.userAddress,
    state,
    market: m
      ? {
          marketId: m.id,
          label: marketLabel(m.token.symbol, m.referenceOracleName, m.struct.swapTerm, m.struct.rateType),
          direction: directionOf(m.struct.rateType),
          token: m.token.symbol,
        }
      : { marketId: s.swap.marketId },
    notional: amt(s.swap.notionalAmount),
    // BUY_FIXED: the fixed rate you pay. BUY_FLOATING: the fixed rate you receive (swapRate is stored as 0).
    fixedRate: wadField(isFixed ? s.swap.swapRate : s.swap.baseRate),
    collateral: amt(s.swap.collateralBalance),
    liquidationBounty: amt(s.swap.liquidationBounty),
    openedAt: Number(s.swap.entryTimestamp),
    maturesAt: Number(maturesAt),
    secondsToMaturity: Number(maturesAt > now ? maturesAt - now : 0n),
    // What closing now would return (conservative while open). The protocol fee paid at entry is not in P&L.
    currentValue: s.buyerValue === null || state === "settled" ? null : amt(s.buyerValue),
    unrealizedPnl: s.buyerValue === null || state === "settled" ? null : amt(s.buyerValue - posted),
    health: health && {
      owedByYou: amt(health.owedByBuyer),
      owedToYou: amt(health.owedToBuyer),
      cushionBeforeLiquidation: amt(health.cushion),
      collateralUsedPercent: health.collateralUsedPercent,
      gainCapUsedPercent: health.gainCapUsedPercent,
      liquidatable: health.liquidatable,
      // "buyer": the accrued loss reached the collateral (you lose it). "pool": your gain reached the cap and
      // anyone can close the swap, paying you the capped gain.
      liquidationSide: health.liquidationSide,
      risk: health.risk,
    },
    earlyExitAllowed: m?.struct.earlyExitAllowed ?? null,
    availableActions,
  };
};

// ─── Fixed-rate loans (phase 2b) ─────────────────────────────────────────────────────────

/**
 * Listed markets the AaveFixedRateLoanRouter accepts: BUY_FIXED, a loan-length term, and a floating leg that
 * is exactly the Aave borrow index the router pins for the swap token (`referenceOracleOf`). The router
 * rejects anything else on-chain (utils/fixedRateLoan/markets.ts is the app's version of this filter).
 */
export const readLoanMarkets = async (chainId: AgentChainId, blockNumber: bigint) => {
  const router = getIntegratorContracts(chainId).AaveFixedRateLoanRouter;
  if (!router) return [];
  const candidates = (await readMarketSnapshots(chainId, listedMarketIds(chainId), blockNumber)).filter(
    m => m.struct.rateType === 0 && m.struct.swapTerm >= MIN_LOAN_TERM_SECONDS && !m.struct.terminated,
  );
  const tokens = [...new Set(candidates.map(m => m.struct.swapToken.toLowerCase() as Address))];
  const oracles = await multicall(
    getClient(chainId),
    blockNumber,
    tokens.map(t => ({
      address: router.address,
      abi: FIXED_RATE_LOAN_ROUTER_ABI as Abi,
      functionName: "referenceOracleOf",
      args: [t],
    })),
  );
  const pinned = new Map<string, string>(
    tokens.map((t, i) => [t, ((oracles[i] as Address | null) ?? "").toLowerCase()]),
  );
  return candidates.filter(m => {
    const oracle = pinned.get(m.struct.swapToken.toLowerCase());
    // address(0) = no oracle pinned for this asset: the router accepts no market on it.
    return (
      !!oracle &&
      oracle !== "0x0000000000000000000000000000000000000000" &&
      oracle === m.struct.referenceRateOracle.toLowerCase()
    );
  });
};

const BASE_CURRENCY_UNIT = 1e8;

export interface AaveLoanState {
  borrow: {
    asset: Address;
    variableDebtToken: Address;
    /** Aave currentVariableBorrowRate as WAD (RAY ÷ 1e9): an APR, compounded per second. */
    variableAprWad: bigint;
    priceUsd: number;
    borrowingEnabled: boolean;
    isActive: boolean;
    isFrozen: boolean;
  };
  collateral:
    | (CollateralOption & {
        priceUsd: number;
        ltvBps: number;
        liquidationThresholdBps: number;
        usableAsCollateral: boolean;
      })
    | null;
  account: {
    aave: {
      collateralUsd: number;
      debtUsd: number;
      liquidationThresholdBps: number;
      ltvBps: number;
      healthFactorWad: bigint;
    };
    /** Already supplied of the collateral asset and enabled as collateral (whole tokens). */
    existingCollateralTokens: number;
    /**
     * The account already supplies the collateral asset on Aave with collateral use turned off. Aave enables
     * collateral automatically only on an account's first supply of a reserve, so the router's supply leaves
     * it off and the new tokens don't back the borrow.
     */
    collateralSuppliedButDisabled: boolean;
    /**
     * Aave E-mode category (0 = none). E-mode changes which assets may be borrowed and the collateral
     * parameters, so the app (/borrow, LockRateModal) and this API refuse E-mode accounts for now.
     */
    eModeCategory: number;
    borrowAllowance: bigint;
    collateralAllowance: bigint | null;
    collateralBalance: bigint | null;
  } | null;
}

/**
 * The Aave V3 state one loan needs, in two multicalls at `blockNumber`: the borrow reserve (debt token, rate,
 * flags), the collateral reserve config, oracle prices, and, with an account, its Aave position plus the
 * delegation and collateral allowances it has granted the router. Mainnet only (AAVE_V3 / the router).
 */
export const readAaveLoanState = async (
  chainId: AgentChainId,
  args: { borrowAsset: Address; collateral: CollateralOption | null; account: Address | null },
  blockNumber: bigint,
): Promise<AaveLoanState | null> => {
  const aave = AAVE_V3[chainId];
  const router = getIntegratorContracts(chainId).AaveFixedRateLoanRouter;
  if (!aave || !router) return null;
  const client = getClient(chainId);
  const { borrowAsset, collateral, account } = args;
  const pool = { address: aave.pool, abi: AAVE_POOL_ABI as Abi };
  const dp = { address: aave.dataProvider, abi: AAVE_DATA_PROVIDER_ABI as Abi };
  const assets = collateral ? [borrowAsset, collateral.asset] : [borrowAsset];

  const first = await multicall(client, blockNumber, [
    { ...pool, functionName: "getReserveData", args: [borrowAsset] },
    { ...dp, functionName: "getReserveConfigurationData", args: [borrowAsset] },
    { address: aave.oracle, abi: AAVE_ORACLE_ABI as Abi, functionName: "getAssetsPrices", args: [assets] },
    ...(collateral ? [{ ...dp, functionName: "getReserveConfigurationData", args: [collateral.asset] }] : []),
    ...(account
      ? [
          { ...pool, functionName: "getUserAccountData", args: [account] },
          ...(collateral ? [{ ...dp, functionName: "getUserReserveData", args: [collateral.asset, account] }] : []),
          { ...pool, functionName: "getUserEMode", args: [account] },
        ]
      : []),
  ]);
  const reserve = first[0] as { variableDebtTokenAddress: Address; currentVariableBorrowRate: bigint } | null;
  const borrowConfig = first[1] as
    | readonly [bigint, bigint, bigint, bigint, bigint, boolean, boolean, boolean, boolean, boolean]
    | null;
  const prices = first[2] as readonly bigint[] | null;
  if (!reserve || !borrowConfig || !prices) return null;
  let i = 3;
  const collateralConfig = collateral ? (first[i++] as typeof borrowConfig) : null;
  const accountData = account ? (first[i++] as readonly [bigint, bigint, bigint, bigint, bigint, bigint] | null) : null;
  const userReserve =
    account && collateral
      ? (first[i++] as readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, number, boolean] | null)
      : null;
  const eModeCategory = account ? Number((first[i++] as bigint | null) ?? 0n) : 0;

  // Allowances the router needs: credit delegation on the variable debt token, and the collateral pull
  // (none for native ETH, which travels as msg.value).
  const erc20Collateral = collateral && collateral.auth !== "native" ? collateral.asset : null;
  const second = account
    ? await multicall(client, blockNumber, [
        {
          address: reserve.variableDebtTokenAddress,
          abi: AAVE_DEBT_TOKEN_ABI as Abi,
          functionName: "borrowAllowance",
          args: [account, router.address],
        },
        ...(erc20Collateral
          ? [
              {
                address: erc20Collateral,
                abi: erc20Abi as Abi,
                functionName: "allowance",
                args: [account, router.address],
              },
              { address: erc20Collateral, abi: erc20Abi as Abi, functionName: "balanceOf", args: [account] },
            ]
          : []),
      ])
    : [];
  const ethBalance =
    account && collateral?.auth === "native" ? await client.getBalance({ address: account, blockNumber }) : null;

  return {
    borrow: {
      asset: borrowAsset,
      variableDebtToken: reserve.variableDebtTokenAddress,
      variableAprWad: reserve.currentVariableBorrowRate / 10n ** 9n,
      priceUsd: Number(prices[0]) / BASE_CURRENCY_UNIT,
      borrowingEnabled: borrowConfig[6],
      isActive: borrowConfig[8],
      isFrozen: borrowConfig[9],
    },
    collateral:
      collateral && collateralConfig
        ? {
            ...collateral,
            priceUsd: Number(prices[1]) / BASE_CURRENCY_UNIT,
            ltvBps: Number(collateralConfig[1]),
            liquidationThresholdBps: Number(collateralConfig[2]),
            usableAsCollateral:
              collateralConfig[5] && collateralConfig[1] > 0n && collateralConfig[8] && !collateralConfig[9],
          }
        : null,
    account:
      account && accountData
        ? {
            aave: {
              collateralUsd: Number(accountData[0]) / BASE_CURRENCY_UNIT,
              debtUsd: Number(accountData[1]) / BASE_CURRENCY_UNIT,
              liquidationThresholdBps: Number(accountData[3]),
              ltvBps: Number(accountData[4]),
              healthFactorWad: accountData[5],
            },
            existingCollateralTokens:
              collateral && userReserve?.[8] && userReserve[0] > 0n
                ? Number(userReserve[0]) / 10 ** collateral.decimals
                : 0,
            eModeCategory,
            collateralSuppliedButDisabled: !!(collateral && userReserve && userReserve[0] > 0n && !userReserve[8]),
            borrowAllowance: (second[0] as bigint | null) ?? 0n,
            collateralAllowance: erc20Collateral ? ((second[1] as bigint | null) ?? 0n) : null,
            collateralBalance: erc20Collateral ? ((second[2] as bigint | null) ?? 0n) : ethBalance,
          }
        : null,
  };
};

export type RouterSimulation = { ok: true } | { ok: false; errorName: string | null };

/** eth_call AaveFixedRateLoanRouter.openFixedRateLoan as `account` (with `value` for native ETH). Nothing is sent. */
export const simulateLoan = async (
  chainId: AgentChainId,
  args: readonly unknown[],
  value: bigint,
  account: Address,
  blockNumber: bigint,
): Promise<RouterSimulation> => {
  const router = requireContract(chainId, "AaveFixedRateLoanRouter");
  try {
    await getClient(chainId).simulateContract({
      address: router.address,
      abi: [...(FIXED_RATE_LOAN_ROUTER_ABI as Abi), ...coreAbiWithErrors(chainId).filter(x => x.type === "error")],
      functionName: "openFixedRateLoan",
      args,
      value,
      account,
      blockNumber,
    } as any);
    return { ok: true };
  } catch (err) {
    if (err instanceof BaseError) {
      const reverted = err.walk(e => e instanceof ContractFunctionRevertedError);
      if (reverted instanceof ContractFunctionRevertedError)
        return { ok: false, errorName: reverted.data?.errorName ?? null };
    }
    throw err;
  }
};
