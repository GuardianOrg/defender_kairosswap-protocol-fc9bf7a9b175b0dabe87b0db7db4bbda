/**
 * Run: pnpm test:krystals
 *
 * Also checks the Foundry fixture (`packages/hardhat/test-foundry/fixtures/krystals-tree.json`),
 * which `KrystalsDistributor.t.sol` claims against, is exactly what this builder produces.
 * Regenerate it after a deliberate change with: tsx utils/krystals/merkle.test.ts --write-fixture
 */
import {
  KrystalsDomain,
  KrystalsLeaf,
  auditKrystalsTree,
  buildKrystalsTree,
  hashPair,
  leafHash,
  processProof,
  verifyProof,
} from "./merkle";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, type Hex, concat, encodeAbiParameters, keccak256 } from "viem";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const throws = (name: string, fn: () => unknown, match: string) => {
  let message = "";
  try {
    fn();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  const ok = message.includes(match);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: threw ${JSON.stringify(message)}, want ${JSON.stringify(match)}`);
};

const BASE: KrystalsDomain = { chainId: 8453, distributor: "0x00000000000000000000000000000000000d1570" };
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const k = (whole: bigint) => whole * 10n ** 18n;

// ── Leaf: matches the Solidity encoding byte for byte ───────────────────────────────────────────
{
  const account = addr(0xa11ce);
  const inner = keccak256(
    encodeAbiParameters(
      [{ type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
      [8453n, BASE.distributor, account, k(5n)],
    ),
  );
  eq(
    "leaf is keccak(keccak(abi.encode(chainId, distributor, account, cumulative)))",
    leafHash(BASE, account, k(5n)),
    keccak256(inner),
  );
  eq(
    "leaf is case-insensitive in the addresses",
    leafHash({ ...BASE, distributor: BASE.distributor.toUpperCase().replace("0X", "0x") as Address }, account, k(5n)),
    leafHash(BASE, account, k(5n)),
  );
  eq(
    "leaf changes with the chain",
    leafHash({ ...BASE, chainId: 1 }, account, k(5n)) === leafHash(BASE, account, k(5n)),
    false,
  );
  eq(
    "leaf changes with the distributor",
    leafHash({ ...BASE, distributor: addr(1) }, account, k(5n)) === leafHash(BASE, account, k(5n)),
    false,
  );
  eq("leaf changes with the amount", leafHash(BASE, account, k(6n)) === leafHash(BASE, account, k(5n)), false);
}

// ── Pair hashing is commutative and sorted ──────────────────────────────────────────────────────
{
  const a = keccak256("0x01");
  const b = keccak256("0x02");
  eq("hashPair is commutative", hashPair(a, b), hashPair(b, a));
  const [lo, hi] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  eq("hashPair hashes lo ‖ hi", hashPair(a, b), keccak256(concat([lo, hi])));
}

// ── Trees of every small size: each proof verifies, nothing else does ────────────────────────────
for (let size = 1; size <= 9; size++) {
  const leaves: KrystalsLeaf[] = Array.from({ length: size }, (_, i) => ({
    account: addr(i + 1),
    cumulative: k(BigInt(i + 1)),
  }));
  const tree = buildKrystalsTree(BASE, leaves);
  eq(`size ${size}: audit is clean`, auditKrystalsTree(tree), []);
  eq(`size ${size}: one claim per account`, Object.keys(tree.claims).length, size);
  eq(`size ${size}: total is the sum`, tree.totalCumulative, k(BigInt((size * (size + 1)) / 2)).toString());
  const first = tree.claims[addr(1)];
  eq(
    `size ${size}: a proof does not verify a larger amount`,
    verifyProof(tree.root, leafHash(BASE, addr(1), BigInt(first.cumulative) + 1n), first.proof),
    false,
  );
  eq(
    `size ${size}: a proof does not verify another account`,
    verifyProof(tree.root, leafHash(BASE, addr(99), BigInt(first.cumulative)), first.proof),
    false,
  );
  if (size === 1)
    eq("size 1: root is the leaf, proof is empty", [tree.root, first.proof], [leafHash(BASE, addr(1), k(1n)), []]);
}

// ── Root depends on the set, not the order ──────────────────────────────────────────────────────
{
  const leaves: KrystalsLeaf[] = [1, 2, 3, 4, 5].map(i => ({ account: addr(i), cumulative: k(BigInt(i)) }));
  eq(
    "root is order-independent",
    buildKrystalsTree(BASE, [...leaves].reverse()).root,
    buildKrystalsTree(BASE, leaves).root,
  );
  eq(
    "root is domain-bound",
    buildKrystalsTree({ ...BASE, chainId: 1 }, leaves).root === buildKrystalsTree(BASE, leaves).root,
    false,
  );
}

// ── Bad input fails loudly ──────────────────────────────────────────────────────────────────────
throws("empty tree", () => buildKrystalsTree(BASE, []), "no leaves");
throws(
  "duplicate account (any case)",
  () =>
    buildKrystalsTree(BASE, [
      { account: addr(0xabc), cumulative: 1n },
      { account: addr(0xabc).toUpperCase().replace("0X", "0x") as Address, cumulative: 2n },
    ]),
  "Duplicate account",
);
throws("negative amount", () => buildKrystalsTree(BASE, [{ account: addr(1), cumulative: -1n }]), "Negative");

// ── Audit catches tampering ─────────────────────────────────────────────────────────────────────
{
  const tree = buildKrystalsTree(
    BASE,
    [1, 2, 3].map(i => ({ account: addr(i), cumulative: k(BigInt(i)) })),
  );
  const bumped = structuredClone(tree);
  bumped.claims[addr(2)].cumulative = k(20n).toString();
  eq("audit flags an edited amount", auditKrystalsTree(bumped).length, 2);
  const wrongTotal = { ...tree, totalCumulative: "1" };
  eq("audit flags a wrong total", auditKrystalsTree(wrongTotal), [`totalCumulative 1 != sum of leaves ${k(6n)}`]);
}

// ── Foundry fixture: two cumulative roots over an odd-sized set ─────────────────────────────────
// Root 1 has five accounts. Root 2 raises three of them, keeps two unchanged and adds a sixth, so
// the contract tests can claim real proofs across roots.
{
  const FIXTURE = join(__dirname, "../../../hardhat/test-foundry/fixtures/krystals-tree.json");
  const ROOT_1: KrystalsLeaf[] = [
    { account: "0x1000000000000000000000000000000000000001", cumulative: k(1_000n) },
    { account: "0x2000000000000000000000000000000000000002", cumulative: k(250n) + 500_000_000_000_000_000n },
    { account: "0x3000000000000000000000000000000000000003", cumulative: k(42n) },
    { account: "0x4000000000000000000000000000000000000004", cumulative: k(7_777n) },
    { account: "0x5000000000000000000000000000000000000005", cumulative: 1n },
  ];
  const ROOT_2: KrystalsLeaf[] = [
    { account: "0x1000000000000000000000000000000000000001", cumulative: k(1_500n) },
    { account: "0x2000000000000000000000000000000000000002", cumulative: k(250n) + 500_000_000_000_000_000n },
    { account: "0x3000000000000000000000000000000000000003", cumulative: k(100n) },
    { account: "0x4000000000000000000000000000000000000004", cumulative: k(9_000n) },
    { account: "0x5000000000000000000000000000000000000005", cumulative: 1n },
    { account: "0x6000000000000000000000000000000000000006", cumulative: k(3n) },
  ];
  const fixtureRoot = (leaves: KrystalsLeaf[]) => {
    const tree = buildKrystalsTree(BASE, leaves);
    return {
      root: tree.root,
      totalCumulative: tree.totalCumulative,
      claims: leaves.map(({ account }) => {
        const claim = tree.claims[account.toLowerCase()];
        return { account: account.toLowerCase(), cumulative: claim.cumulative, proof: claim.proof as Hex[] };
      }),
    };
  };
  const fixture = {
    chainId: BASE.chainId,
    distributor: BASE.distributor,
    roots: [fixtureRoot(ROOT_1), fixtureRoot(ROOT_2)],
  };
  for (const [i, root] of fixture.roots.entries()) {
    eq(
      `fixture root ${i + 1}: every proof folds to the root`,
      root.claims.every(
        c => processProof(leafHash(BASE, c.account as Address, BigInt(c.cumulative)), c.proof) === root.root,
      ),
      true,
    );
  }
  const text = `${JSON.stringify(fixture, null, 2)}\n`;
  if (process.argv.includes("--write-fixture")) {
    writeFileSync(FIXTURE, text);
    console.log(`wrote ${FIXTURE}`);
  } else {
    eq("Foundry fixture matches this builder", readFileSync(FIXTURE, "utf8") === text, true);
  }
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall merkle tests passed");
