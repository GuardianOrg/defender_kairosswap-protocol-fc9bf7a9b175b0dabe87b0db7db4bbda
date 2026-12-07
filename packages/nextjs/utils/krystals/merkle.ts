import { type Address, type Hex, concat, encodeAbiParameters, getAddress, keccak256 } from "viem";

/**
 * Cumulative merkle tree for `KrystalsDistributor` (packages/hardhat/contracts/krystals).
 *
 * Each leaf commits to one account's lifetime total, bound to the distributor's chain and address:
 *   keccak256(keccak256(abi.encode(chainId, distributor, account, cumulative)))
 * Pairs hash sorted (OpenZeppelin `MerkleProof`), and an unpaired node at the end of a level moves
 * up unchanged. `test-foundry/krystals/KrystalsDistributor.t.sol` claims against a tree built here
 * (`test-foundry/fixtures/krystals-tree.json`), so the two sides cannot drift apart silently.
 *
 * Pure and import-light so `merkle.test.ts` runs under plain tsx.
 */

/** Format tag of a published tree file; bump it if the leaf or file layout changes. */
export const KRYSTALS_TREE_FORMAT = "kairos-krystals-tree-v1";

export interface KrystalsDomain {
  /** Chain the distributor lives on (Base, 8453). */
  chainId: number;
  distributor: Address;
}

export interface KrystalsLeaf {
  account: Address;
  /** Lifetime Krystals in 18-decimal units. */
  cumulative: bigint;
}

export interface KrystalsClaim {
  /** Decimal string, 18-decimal units. */
  cumulative: string;
  proof: Hex[];
}

/** The published tree: one file per root, everything the claim UI and auditors need. */
export interface KrystalsTreeFile {
  format: typeof KRYSTALS_TREE_FORMAT;
  chainId: number;
  distributor: Address;
  root: Hex;
  /** Sum of every leaf's cumulative, as passed to `setRoot`. Decimal string. */
  totalCumulative: string;
  /** Keyed by lowercased account. */
  claims: Record<string, KrystalsClaim>;
}

const LEAF_PARAMS = [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }] as const;

export const leafHash = (domain: KrystalsDomain, account: Address, cumulative: bigint): Hex =>
  keccak256(
    keccak256(
      encodeAbiParameters(LEAF_PARAMS, [
        BigInt(domain.chainId),
        getAddress(domain.distributor),
        getAddress(account),
        cumulative,
      ]),
    ),
  );

/** OpenZeppelin `Hashes.commutativeKeccak256`: hash the pair in ascending order. */
export const hashPair = (a: Hex, b: Hex): Hex =>
  BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a]));

/** Fold a proof up from a leaf, as `MerkleProof.verify` does. */
export const processProof = (leaf: Hex, proof: readonly Hex[]): Hex =>
  proof.reduce<Hex>((node, sibling) => hashPair(node, sibling), leaf);

export const verifyProof = (root: Hex, leaf: Hex, proof: readonly Hex[]): boolean =>
  processProof(leaf, proof).toLowerCase() === root.toLowerCase();

/**
 * Build the tree and every account's proof. Leaves are ordered by hash, so the root depends only
 * on the set of `(account, cumulative)` pairs, not on input order. Throws on an empty set, a
 * duplicate account or a negative amount: callers aggregate per account first.
 */
export function buildKrystalsTree(domain: KrystalsDomain, leaves: readonly KrystalsLeaf[]): KrystalsTreeFile {
  if (leaves.length === 0) throw new Error("Cannot build a Krystals tree with no leaves");
  const seen = new Set<string>();
  const hashed = leaves.map(({ account, cumulative }) => {
    const key = getAddress(account).toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate account in Krystals tree: ${key}`);
    seen.add(key);
    if (cumulative < 0n) throw new Error(`Negative cumulative for ${key}`);
    return { key, cumulative, hash: leafHash(domain, account, cumulative) };
  });
  hashed.sort((a, b) => (BigInt(a.hash) < BigInt(b.hash) ? -1 : BigInt(a.hash) > BigInt(b.hash) ? 1 : 0));

  const levels: Hex[][] = [hashed.map(leaf => leaf.hash)];
  while (levels[levels.length - 1].length > 1) {
    const level = levels[levels.length - 1];
    const next: Hex[] = [];
    for (let i = 0; i < level.length; i += 2)
      next.push(i + 1 < level.length ? hashPair(level[i], level[i + 1]) : level[i]);
    levels.push(next);
  }
  const root = levels[levels.length - 1][0];

  const claims: Record<string, KrystalsClaim> = {};
  hashed.forEach((leaf, leafIndex) => {
    const proof: Hex[] = [];
    let index = leafIndex;
    for (const level of levels.slice(0, -1)) {
      const sibling = index ^ 1;
      if (sibling < level.length) proof.push(level[sibling]);
      index >>= 1;
    }
    claims[leaf.key] = { cumulative: leaf.cumulative.toString(), proof };
  });

  return {
    format: KRYSTALS_TREE_FORMAT,
    chainId: domain.chainId,
    distributor: getAddress(domain.distributor),
    root,
    totalCumulative: hashed.reduce((sum, leaf) => sum + leaf.cumulative, 0n).toString(),
    claims,
  };
}

/**
 * Check a tree file end to end: every proof verifies against its root and the declared total is
 * the sum of the leaves. Returns the problems found; empty means the file is sound.
 */
export function auditKrystalsTree(tree: KrystalsTreeFile): string[] {
  const problems: string[] = [];
  if (tree.format !== KRYSTALS_TREE_FORMAT) problems.push(`unknown format ${String(tree.format)}`);
  const domain = { chainId: tree.chainId, distributor: tree.distributor };
  let sum = 0n;
  for (const [account, claim] of Object.entries(tree.claims)) {
    if (account !== account.toLowerCase()) problems.push(`${account}: key is not lowercased`);
    const cumulative = BigInt(claim.cumulative);
    sum += cumulative;
    if (!verifyProof(tree.root, leafHash(domain, account as Address, cumulative), claim.proof)) {
      problems.push(`${account}: proof does not verify`);
    }
  }
  if (sum.toString() !== tree.totalCumulative) {
    problems.push(`totalCumulative ${tree.totalCumulative} != sum of leaves ${sum}`);
  }
  return problems;
}
