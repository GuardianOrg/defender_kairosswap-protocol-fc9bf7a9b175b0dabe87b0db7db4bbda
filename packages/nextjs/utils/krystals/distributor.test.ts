/**
 * Run: pnpm test:krystals
 */
import {
  KRYSTALS_CHAIN_ID,
  MAX_ACCRUAL_SECONDS,
  accruedSince,
  claimFor,
  earningPerDay,
  fetchKrystalsTree,
  getKrystalsDistributor,
  krystalsSupply,
} from "./distributor";
import { buildKrystalsTree } from "./merkle";
import { type Address, getAddress } from "viem";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const rejects = async (name: string, fn: () => Promise<unknown>, match: string) => {
  let message = "";
  try {
    await fn();
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  const ok = message.includes(match);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: threw ${JSON.stringify(message)}, want ${JSON.stringify(match)}`);
};

const DISTRIBUTOR = getAddress("0x00000000000000000000000000000000000d1570");
const ALICE: Address = "0x00000000000000000000000000000000000A11cE";
const BOB: Address = "0x0000000000000000000000000000000000000b0b";
const tree = buildKrystalsTree({ chainId: KRYSTALS_CHAIN_ID, distributor: DISTRIBUTOR }, [
  { account: ALICE, cumulative: 5n * 10n ** 18n },
  { account: BOB, cumulative: 7n },
  { account: "0x0000000000000000000000000000000000000c0c", cumulative: 9n },
]);

const serve = (body: unknown, status = 200) => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as typeof fetch;
};

async function main() {
  // ── claimFor: only a verified leaf ────────────────────────────────────────────────────────────
  eq("claim for a leaf (any address case)", claimFor(tree, ALICE)?.cumulative, 5n * 10n ** 18n);
  eq("no leaf, no claim", claimFor(tree, "0x0000000000000000000000000000000000000d0d"), null);
  const tampered = structuredClone(tree);
  tampered.claims[BOB.toLowerCase()].cumulative = "8";
  eq("an edited amount fails its proof", claimFor(tampered, BOB), null);

  // ── fetchKrystalsTree: the file must match the on-chain root and this distributor ─────────────
  serve(tree);
  eq("tree for the current root", (await fetchKrystalsTree(tree.root, DISTRIBUTOR))?.root, tree.root);
  serve({ error: "not found" }, 404);
  eq("no file yet resolves null", await fetchKrystalsTree(tree.root, DISTRIBUTOR), null);
  serve({ error: "boom" }, 500);
  await rejects("server error throws", () => fetchKrystalsTree(tree.root, DISTRIBUTOR), "HTTP 500");
  serve(tree);
  await rejects(
    "a file for another root is refused",
    () => fetchKrystalsTree(`0x${"11".repeat(32)}`, DISTRIBUTOR),
    "does not match",
  );
  await rejects(
    "a file for another distributor is refused",
    () => fetchKrystalsTree(tree.root, getAddress("0x0000000000000000000000000000000000000001")),
    "does not match",
  );
  serve({ ...tree, chainId: 1 });
  await rejects(
    "a file for another chain is refused",
    () => fetchKrystalsTree(tree.root, DISTRIBUTOR),
    "does not match",
  );
  serve({ ...tree, format: "something-else" });
  await rejects("an unknown format is refused", () => fetchKrystalsTree(tree.root, DISTRIBUTOR), "does not match");

  // ── Live accrual between roots ────────────────────────────────────────────────────────────────
  const latest = {
    root: tree.root,
    totalCumulative: tree.totalCumulative,
    period: 4,
    periodEnd: 1_000_000,
    ratePerSecond: { [ALICE.toLowerCase()]: "5" },
    chainId: KRYSTALS_CHAIN_ID,
    distributor: DISTRIBUTOR,
  };
  eq("accrues at the last period's rate", accruedSince(latest, ALICE, 1_000_100), 500n);
  eq("nothing before the period end", accruedSince(latest, ALICE, 999_000), 0n);
  eq(
    "capped if the next root is late",
    accruedSince(latest, ALICE, 1_000_000 + 10 * MAX_ACCRUAL_SECONDS),
    5n * BigInt(MAX_ACCRUAL_SECONDS),
  );
  eq("no rate, no accrual", accruedSince(latest, BOB, 1_000_100), 0n);
  eq(
    "earning a day at the last period's rate, in whole Krystals",
    [...(earningPerDay({ ...latest, ratePerSecond: { [ALICE]: "1000000000000000000" } }, 1_000_100) ?? [])],
    [[ALICE.toLowerCase(), 86_400]],
  );
  eq("no earning rate once the next root is late", earningPerDay(latest, 1_000_001 + MAX_ACCRUAL_SECONDS), null);

  // ── Supply: claimed (KTK held) and claimable (leaf less what the distributor minted) ─────────────
  {
    const K = 10n ** 18n;
    const supply = krystalsSupply({
      // A: beta KTK plus a claim; B: beta only, no leaf (an insider); C: a leaf, nothing claimed yet.
      held: new Map([
        ["0xa", 1_100n * K],
        ["0xb", 50n * K],
      ]),
      distributorClaimed: new Map([["0xa", 1_000n * K]]),
      cumulative: new Map([
        ["0xa", 1_500n * K],
        ["0xc", 700n * K],
      ]),
    });
    eq(
      "per wallet: held, claimable = leaf less what it claimed, total = held + claimable",
      supply.accounts.map(a => [a.account, a.held / K, a.claimable / K, a.total / K]),
      [
        ["0xa", 1_100n, 500n, 1_600n],
        ["0xc", 0n, 700n, 700n],
        ["0xb", 50n, 0n, 50n],
      ],
    );
    eq(
      "totals: claimed, claimable, both",
      [supply.claimed / K, supply.claimable / K, supply.total / K],
      [1_150n, 1_200n, 2_350n],
    );
    eq(
      "a leaf already fully claimed owes nothing",
      krystalsSupply({
        held: new Map([["0xa", 10n]]),
        distributorClaimed: new Map([["0xa", 10n]]),
        cumulative: new Map([["0xa", 10n]]),
      }).claimable,
      0n,
    );
  }

  // ── Unset until the Base deploy lands in deployedContracts, then a checksummed address ─────────
  const deployed = getKrystalsDistributor();
  eq("distributor lookup", deployed === undefined || deployed === getAddress(deployed), true);

  if (failures > 0) {
    console.error(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall distributor tests passed");
}

main();
