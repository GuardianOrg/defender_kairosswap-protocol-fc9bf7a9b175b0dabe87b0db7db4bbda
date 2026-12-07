import { KRYSTALS_TREE_FORMAT, type KrystalsTreeFile, leafHash, verifyProof } from "./merkle";
import { KRYSTAL_DECIMALS } from "./season0";
import type { ProgramStatus } from "./season1";
import { type Address, type Hex, formatUnits, getAddress, isAddress, parseAbi } from "viem";
import * as chains from "viem/chains";
import deployedContracts from "~~/contracts/deployedContracts";

/** Krystals live on Base only, whatever network the app is pointed at. */
export const KRYSTALS_CHAIN_ID = chains.base.id;

/**
 * Where the krystals lambda publishes: `<base>/trees/<root>.json` (one file per root) and
 * `<base>/latest.json` (the newest root and each wallet's earning rate). Set
 * NEXT_PUBLIC_KRYSTALS_TREE_URL to the bucket's public `<env>` prefix.
 */
export const KRYSTALS_TREE_BASE_URL = (process.env.NEXT_PUBLIC_KRYSTALS_TREE_URL || "/krystals").replace(/\/$/, "");

export const KRYSTALS_DISTRIBUTOR_ABI = parseAbi([
  "function merkleRoot() view returns (bytes32)",
  "function claimed(address account) view returns (uint256)",
  "function paused() view returns (bool)",
  "function claim(address account, uint256 cumulative, bytes32[] proof) returns (uint256)",
]);

/**
 * The distributor's Base deployment, once `generateTsAbis` has added it to deployedContracts. Until
 * then the generated types don't know the name, hence the widened lookup.
 */
export const getKrystalsDistributor = (): Address | undefined => {
  const contracts = (deployedContracts as Record<number, Record<string, { address?: string } | undefined>>)[
    KRYSTALS_CHAIN_ID
  ];
  const address = contracts?.KrystalsDistributor?.address;
  return address && isAddress(address) ? getAddress(address) : undefined;
};

export const ZERO_ROOT: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Fetch the tree for `root` and check it belongs to this distributor before trusting any proof in
 * it. Resolves null when no file is published for the root yet (404).
 */
export async function fetchKrystalsTree(root: Hex, distributor: Address): Promise<KrystalsTreeFile | null> {
  const res = await fetch(`${KRYSTALS_TREE_BASE_URL}/trees/${root.toLowerCase()}.json`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Krystals tree HTTP ${res.status}`);
  const tree = (await res.json()) as KrystalsTreeFile;
  if (
    tree.format !== KRYSTALS_TREE_FORMAT ||
    tree.chainId !== KRYSTALS_CHAIN_ID ||
    tree.root?.toLowerCase() !== root.toLowerCase() ||
    !isAddress(tree.distributor) ||
    getAddress(tree.distributor) !== distributor
  ) {
    throw new Error("Krystals tree does not match the distributor's current root");
  }
  return tree;
}

export interface KrystalsClaimProof {
  cumulative: bigint;
  proof: Hex[];
}

/** `account`'s leaf in `tree`, only if its proof verifies against the tree's root. */
export function claimFor(tree: KrystalsTreeFile, account: Address): KrystalsClaimProof | null {
  const entry = tree.claims[account.toLowerCase()];
  if (!entry) return null;
  const cumulative = BigInt(entry.cumulative);
  const domain = { chainId: tree.chainId, distributor: tree.distributor };
  return verifyProof(tree.root, leafHash(domain, account, cumulative), entry.proof)
    ? { cumulative, proof: entry.proof }
    : null;
}

/** What the krystals lambda writes to `latest.json` after each root (packages/lambdas/krystals/run.ts). */
export interface KrystalsLatest {
  root: Hex;
  totalCumulative: string;
  period: number;
  /** Unix seconds when the last closed period ended. */
  periodEnd: number;
  /** account (lowercased) → Krystals per second over the last closed period, 18-decimal units. */
  ratePerSecond: Record<string, string>;
  /** Season, holders, current rate and next cliff, as of the next period. Absent from older files. */
  program?: ProgramStatus;
  chainId: number;
  distributor: Address;
}

export async function fetchKrystalsLatest(): Promise<KrystalsLatest | null> {
  const res = await fetch(`${KRYSTALS_TREE_BASE_URL}/latest.json`, { cache: "no-store" });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Krystals latest HTTP ${res.status}`);
  return (await res.json()) as KrystalsLatest;
}

/** The next root normally lands within two periods; never extrapolate further than this. */
export const MAX_ACCRUAL_SECONDS = 12 * 3_600;

/**
 * Krystals a wallet has likely earned since the last root, at its rate over the last closed period.
 * An estimate for display only: the next root settles the real amount.
 */
export function accruedSince(latest: KrystalsLatest, account: Address, nowSec: number): bigint {
  const rate = BigInt(latest.ratePerSecond[account.toLowerCase()] ?? "0");
  const elapsed = Math.min(Math.max(0, nowSec - latest.periodEnd), MAX_ACCRUAL_SECONDS);
  return rate * BigInt(Math.floor(elapsed));
}

/**
 * Every wallet's Krystals a day at its rate over the last closed period, in whole Krystals, by lowercased address. Null
 * once the period ended more than `MAX_ACCRUAL_SECONDS` ago: the rate no longer says what anyone is earning now.
 */
export function earningPerDay(latest: KrystalsLatest, nowSec: number): Map<string, number> | null {
  if (nowSec - latest.periodEnd > MAX_ACCRUAL_SECONDS) return null;
  return new Map(
    Object.entries(latest.ratePerSecond).map(([account, rate]) => [
      account.toLowerCase(),
      Number(formatUnits(BigInt(rate) * 86_400n, KRYSTAL_DECIMALS)),
    ]),
  );
}

/** One wallet's Krystals: what it holds (claimed) and what it can still claim at the current root. */
export interface SupplyAccount {
  /** Lowercased. */
  account: string;
  /** KTK held on Base: every Krystal it has claimed, beta and quest mints included (transfers are off). */
  held: bigint;
  /** What the distributor has minted to it (its `claimed`). */
  distributorClaimed: bigint;
  /** Its leaf at the current root; 0 without one. */
  cumulative: bigint;
  /** Its leaf less what the distributor has minted to it; never negative. */
  claimable: bigint;
  /** held + claimable: what it holds once it claims everything. */
  total: bigint;
}

export interface KrystalsSupply {
  /** Every wallet that holds KTK or has a leaf, most `total` first, then by address. */
  accounts: SupplyAccount[];
  /** Σ held: KTK minted, all sources. */
  claimed: bigint;
  /** Σ claimable: Krystals the current root owes that nobody has claimed yet. */
  claimable: bigint;
  /** claimed + claimable: the supply once everything owed is claimed. */
  total: bigint;
}

/** Claimed and claimable Krystals per wallet and in total, from maps keyed by lowercased address (18-decimal units). */
export function krystalsSupply(input: {
  held: ReadonlyMap<string, bigint>;
  distributorClaimed: ReadonlyMap<string, bigint>;
  cumulative: ReadonlyMap<string, bigint>;
}): KrystalsSupply {
  const keys = new Set([...input.held.keys(), ...input.distributorClaimed.keys(), ...input.cumulative.keys()]);
  const accounts = [...keys].map(account => {
    const held = input.held.get(account) ?? 0n;
    const distributorClaimed = input.distributorClaimed.get(account) ?? 0n;
    const cumulative = input.cumulative.get(account) ?? 0n;
    const claimable = cumulative > distributorClaimed ? cumulative - distributorClaimed : 0n;
    return { account, held, distributorClaimed, cumulative, claimable, total: held + claimable };
  });
  accounts.sort((a, b) =>
    a.total !== b.total ? (b.total > a.total ? 1 : -1) : a.account < b.account ? -1 : a.account > b.account ? 1 : 0,
  );
  const claimed = accounts.reduce((sum, a) => sum + a.held, 0n);
  const claimable = accounts.reduce((sum, a) => sum + a.claimable, 0n);
  return { accounts, claimed, claimable, total: claimed + claimable };
}
