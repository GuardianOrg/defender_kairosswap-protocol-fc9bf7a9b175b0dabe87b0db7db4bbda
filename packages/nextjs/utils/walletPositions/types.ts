/**
 * Wallet position discovery — shared types.
 *
 * A *position source adapter* describes one lending / yield venue (Aave V3, Compound V3, …)
 * as a list of *probes* per chain. A probe is a set of independent contract reads plus a
 * decoder that turns their results into an amount of a single underlying asset. Every probe
 * on a chain is batched into one multicall by `useWalletPositions`, so adding a venue never
 * adds a round trip.
 *
 * Adding a venue: create `adapters/<venue>.ts` exporting a `PositionSourceAdapter`, register
 * it in `registry.ts`, and run `pnpm --filter @se-2/nextjs verify:positions` against an RPC.
 */
import type { Abi, Address } from "viem";

/** Which side of a venue's book the position sits on. */
export type PositionSide = "debt" | "yield";

/** One contract read. Mirrors the shape wagmi's useReadContracts accepts (chainId is added by the hook). */
export interface ReadCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/** The decoded result of one ReadCall — `undefined` when the call reverted or is still loading. */
export type ProbeResult = unknown | undefined;

/** Context handed to a probe's follow-up builder. */
export interface FollowUpContext {
  user: Address;
  /** Wall-clock seconds, for accrual since an on-chain `lastUpdate`. */
  nowSeconds: number;
}

/**
 * A dependent second read round: calls whose arguments come from the probe's own first-round
 * results (e.g. Morpho's `borrowRateView(marketParams, market)`), plus the decoder that folds
 * them into the final amount. When any follow-up read fails, the probe's base `decode` is used.
 */
export interface FollowUp {
  calls: ReadCall[];
  decode: (results: ProbeResult[]) => bigint | null;
}

export interface PositionProbe {
  /** Stable within (adapter, chain). Used for React keys, dedupe and the desired-market record. */
  key: string;
  side: PositionSide;
  /** Underlying token the decoded amount is denominated in (the market's swapToken must equal it). */
  asset: Address;
  /**
   * Expected ERC-20 symbol of `asset`. Optional for probes built from on-chain discovery (the
   * hook fills it from symbol()); when present, verify:positions checks it against the chain.
   */
  assetSymbol?: string;
  /** The contract the position lives in (pool, comet, vault, cToken, spoke) — recorded as meta. */
  source: Address;
  /** Human label for the option list, e.g. "USDC debt". Defaults to "<symbol> <debt|supply>". */
  label?: string;
  /** Appended to the default label in parentheses, e.g. the spoke or vault name. */
  venueContext?: string;
  /**
   * Extra requirement on the market's reference-oracle description() beyond the adapter's
   * `venueMatch` — for venues where a market is finer than the asset (Morpho collateral).
   */
  descriptionMatch?: RegExp;
  /** The reads needed for `user`. All must be independent of one another. */
  calls: (user: Address) => ReadCall[];
  /** Results in `calls` order → amount in `asset` base units, or null when unknown / not a position. */
  decode: (results: ProbeResult[]) => bigint | null;
  /** Optional dependent round built from the first-round results; null when none is needed. */
  followUp?: (results: ProbeResult[], ctx: FollowUpContext) => FollowUp | null;
}

/**
 * A user-independent read round that yields probes — for venues whose reserve table lives
 * on-chain (Aave V4 spokes) rather than in this registry. Cached indefinitely by the hook.
 */
export interface ProbeDiscovery {
  calls: ReadCall[];
  /** Results in `calls` order → the probes to run for a user. Missing results are `undefined`. */
  build: (results: ProbeResult[]) => PositionProbe[];
}

export interface PositionSourceAdapter {
  /** Slug persisted to `desired_markets.protocol`, e.g. "aave-v3". Lowercase, [a-z0-9-]. */
  id: string;
  /** Display name, e.g. "Aave V3". */
  name: string;
  /** Matched against a market's reference-oracle description() to tie positions to markets. */
  venueMatch: RegExp;
  /** Static probes keyed by chain id. A chain with no entry simply contributes nothing. */
  probes: Partial<Record<number, PositionProbe[]>>;
  /** Optional on-chain discovery per chain; its probes are added to the static ones. */
  discovery?: Partial<Record<number, ProbeDiscovery>>;
}

/** A non-zero position found in the connected wallet. */
export interface DetectedPosition {
  /** `${adapter.id}:${chainId}:${probe.key}` */
  id: string;
  adapterId: string;
  adapterName: string;
  venueMatch: RegExp;
  descriptionMatch?: RegExp;
  chainId: number;
  side: PositionSide;
  asset: Address;
  /** Lowercased `asset`, for map lookups against swapToken. */
  assetLower: string;
  assetSymbol: string;
  source: Address;
  label: string;
  /** e.g. "Aave V3 USDC borrow" — what a matching market would be called. */
  marketName: string;
  amountRaw: bigint;
}
