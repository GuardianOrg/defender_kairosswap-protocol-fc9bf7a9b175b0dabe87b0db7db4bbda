/**
 * Krystals supply report — what is claimed (KTK minted on Base) and what is claimable (the distributor's current root
 * less what each wallet has claimed), per wallet and in total, all read at one Base block.
 *
 *   pnpm --filter @se-2/nextjs krystals:supply-report
 *   RPC_URL_8453=https://... pnpm --filter @se-2/nextjs krystals:supply-report --top 50 --out ./supply-report
 *
 * Sources:
 *   - Base, at one block: the distributor's root, totals and each wallet's `claimed`; KTK's totalSupply and balances.
 *   - The tree file for that root (KRYSTALS_TREE_URL, default the prod bucket): each wallet's cumulative leaf.
 *   - The indexer's KTK holders (INDEXER_URL, default the prod indexer): wallets holding KTK without a leaf.
 *   - latest.json next to the trees: the period the root closes and what wallets are earning now.
 * Fails closed: the tree must audit clean and match the on-chain root and total, the balances must add up to KTK's
 * totalSupply, and the per-wallet claims to the distributor's totalClaimed.
 *
 * Options: --top N (rows printed, default 25), --out DIR (writes supply-report.json and supply-report.csv),
 * --distributor 0x… (default: deployedContracts on Base). RPC_URL_8453 (default: a keyless public Base RPC).
 */
import deployedContracts from "../../contracts/deployedContracts";
import { fetchAll } from "../../utils/competitionData";
import { type KrystalsLatest, krystalsSupply } from "../../utils/krystals/distributor";
import { type KrystalsTreeFile, auditKrystalsTree } from "../../utils/krystals/merkle";
import { KRYSTAL_DECIMALS } from "../../utils/krystals/season0";
import { CAP } from "../../utils/krystals/season1";
import { DEFAULT_INDEXER } from "./pointsInputs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Abi, type Address, type Hex, createPublicClient, formatUnits, getAddress, http, isAddress } from "viem";
import { base } from "viem/chains";

const DEFAULT_TREE_URL = "https://kairos-krystals.s3.amazonaws.com/prod";
const ZERO_ROOT = `0x${"0".repeat(64)}`;

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const krystals = (units: bigint) => formatUnits(units, KRYSTAL_DECIMALS);
const fmt = (units: bigint) =>
  Number(krystals(units)).toLocaleString("en-US", { maximumFractionDigits: 0 }).padStart(16);
const pct = (part: bigint, whole: bigint) =>
  whole === 0n ? "—" : `${(Number((part * 1_000_000n) / whole) / 10_000).toFixed(2)}%`;
const date = (ts: number) => new Date(ts * 1000).toISOString().replace(".000Z", "Z");

async function fetchJson<T>(url: string): Promise<T | null> {
  const res = await fetch(url, { cache: "no-store" });
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

async function main() {
  const treeUrl = (process.env.KRYSTALS_TREE_URL || DEFAULT_TREE_URL).replace(/\/$/, "");
  const indexerUrl = process.env.INDEXER_URL || DEFAULT_INDEXER;
  const top = Number(opt("top") ?? 25);
  const outDir = opt("out");

  const onBase = (deployedContracts as Record<number, Record<string, { address: Address; abi: Abi } | undefined>>)[
    base.id
  ];
  const distributorDeployment = onBase?.KrystalsDistributor;
  const ktkDeployment = onBase?.KairosTimeKrystals;
  if (!distributorDeployment || !ktkDeployment)
    throw new Error("No KrystalsDistributor / KTK on Base in deployedContracts");
  const distributorArg = opt("distributor");
  if (distributorArg && !isAddress(distributorArg))
    throw new Error(`--distributor ${distributorArg} is not an address`);
  const distributor = {
    address: getAddress(distributorArg ?? distributorDeployment.address),
    abi: distributorDeployment.abi,
  };
  const ktk = { address: getAddress(ktkDeployment.address), abi: ktkDeployment.abi };

  // A keyless public endpoint by default (the app's PUBLIC_RPC_URLS fallback for Base); set RPC_URL_8453 for a keyed one.
  const client = createPublicClient({
    chain: base,
    transport: http(process.env.RPC_URL_8453 || "https://base.drpc.org"),
  });
  const blockNumber = await client.getBlockNumber();
  const block = await client.getBlock({ blockNumber });

  const [root, epoch, totalCumulative, totalClaimed, maxTotalCumulative, paused, ktkOfDistributor, supply] =
    (await client.multicall({
      allowFailure: false,
      blockNumber,
      contracts: [
        { ...distributor, functionName: "merkleRoot" },
        { ...distributor, functionName: "epoch" },
        { ...distributor, functionName: "totalCumulative" },
        { ...distributor, functionName: "totalClaimed" },
        { ...distributor, functionName: "maxTotalCumulative" },
        { ...distributor, functionName: "paused" },
        { ...distributor, functionName: "krystals" },
        { ...ktk, functionName: "totalSupply" },
      ],
    })) as [Hex, bigint, bigint, bigint, bigint, boolean, Address, bigint];
  if (getAddress(ktkOfDistributor) !== ktk.address) {
    throw new Error(`The distributor mints ${ktkOfDistributor}, not KTK ${ktk.address}`);
  }

  // Each wallet's leaf at the on-chain root, from a tree file that must be exactly that root's.
  const cumulative = new Map<string, bigint>();
  if (root !== ZERO_ROOT) {
    const tree = await fetchJson<KrystalsTreeFile>(`${treeUrl}/trees/${root.toLowerCase()}.json`);
    if (!tree) throw new Error(`No tree file for the on-chain root ${root} under ${treeUrl}/trees/`);
    const problems = auditKrystalsTree(tree);
    if (tree.root.toLowerCase() !== root.toLowerCase()) problems.push(`tree root ${tree.root} != on-chain ${root}`);
    if (BigInt(tree.totalCumulative) !== totalCumulative) {
      problems.push(`tree total ${tree.totalCumulative} != on-chain totalCumulative ${totalCumulative}`);
    }
    if (tree.chainId !== base.id || getAddress(tree.distributor) !== distributor.address) {
      problems.push(`tree is for ${tree.distributor} on chain ${tree.chainId}`);
    }
    if (problems.length > 0) throw new Error(`Tree file for ${root} is not sound:\n  ${problems.join("\n  ")}`);
    for (const [account, claim] of Object.entries(tree.claims)) cumulative.set(account, BigInt(claim.cumulative));
  }

  // Every KTK holder the indexer knows, and every leaf; balances and claims read on chain at the block.
  const holders = await fetchAll<{ address: string }>(
    indexerUrl,
    "krystalHolders",
    `balance_gt: "0"`,
    "address",
    "address",
  );
  const accounts = [...new Set([...holders.map(h => h.address.toLowerCase()), ...cumulative.keys()])].sort();
  const reads = (await client.multicall({
    allowFailure: false,
    blockNumber,
    contracts: accounts.flatMap(account => [
      { ...ktk, functionName: "balanceOf", args: [account as Address] },
      { ...distributor, functionName: "claimed", args: [account as Address] },
    ]),
  })) as bigint[];
  const held = new Map(accounts.map((account, i) => [account, reads[2 * i]]));
  const distributorClaimed = new Map(accounts.map((account, i) => [account, reads[2 * i + 1]]));

  const report = krystalsSupply({ held, distributorClaimed, cumulative });
  const sumClaimed = [...distributorClaimed.values()].reduce((sum, v) => sum + v, 0n);
  if (report.claimed !== supply) {
    throw new Error(
      `Balances add up to ${krystals(report.claimed)} KTK but totalSupply is ${krystals(supply)}: the indexer's holder ` +
        `list is behind block ${blockNumber}. Rerun once it catches up.`,
    );
  }
  if (sumClaimed !== totalClaimed) {
    throw new Error(`Wallets' claims add up to ${krystals(sumClaimed)} but totalClaimed is ${krystals(totalClaimed)}`);
  }
  if (report.claimable !== totalCumulative - totalClaimed) {
    throw new Error(
      `Claimable adds up to ${krystals(report.claimable)} but totalCumulative − totalClaimed is ` +
        `${krystals(totalCumulative - totalClaimed)}`,
    );
  }

  const latest = await fetchJson<KrystalsLatest>(`${treeUrl}/latest.json`);
  const latestForRoot = latest && latest.root.toLowerCase() === root.toLowerCase() ? latest : null;

  console.log(`Krystals supply on Base at block ${blockNumber} (${date(Number(block.timestamp))})`);
  console.log(`  distributor ${distributor.address}, root ${root}, epoch ${epoch}${paused ? ", PAUSED" : ""}`);
  if (latestForRoot) {
    console.log(`  root closes period ${latestForRoot.period}, ending ${date(latestForRoot.periodEnd)}`);
  } else if (latest) {
    console.log(`  latest.json is for root ${latest.root}, not the on-chain root (a new root is pending)`);
  }
  console.log(
    `\nClaimed (KTK minted)          ${fmt(report.claimed)}   ${pct(report.claimed, report.total)} of supply`,
  );
  console.log(`  through the distributor     ${fmt(totalClaimed)}`);
  console.log(`  before it (beta, quests)    ${fmt(report.claimed - totalClaimed)}`);
  console.log(
    `Claimable (owed, unclaimed)   ${fmt(report.claimable)}   ${pct(report.claimable, report.total)} of supply`,
  );
  console.log(
    `Supply once all is claimed    ${fmt(report.total)}   ${pct(report.total, CAP)} of the ${fmt(CAP).trim()} cap`,
  );
  console.log(
    `\nDistributor: total allocated ${fmt(totalCumulative).trim()} of its ${fmt(maxTotalCumulative).trim()} ceiling`,
  );
  const holding = report.accounts.filter(a => a.held > 0n).length;
  const owed = report.accounts.filter(a => a.claimable > 0n).length;
  console.log(`Wallets: ${holding} hold KTK, ${owed} have Krystals to claim, ${cumulative.size} have a leaf`);
  if (latestForRoot) {
    const perDay = Object.values(latestForRoot.ratePerSecond).reduce((sum, rate) => sum + BigInt(rate), 0n) * 86_400n;
    const earning = Object.values(latestForRoot.ratePerSecond).filter(rate => BigInt(rate) > 0n).length;
    console.log(`Earning now: ${fmt(perDay).trim()} Krystals a day across ${earning} wallets (last period's rate)`);
  }

  console.log(`\nTop ${Math.min(top, report.accounts.length)} by claimed + claimable`);
  console.log(
    `  ${"wallet".padEnd(42)} ${"claimed".padStart(16)} ${"claimable".padStart(16)} ${"total".padStart(16)}  share`,
  );
  for (const a of report.accounts.slice(0, top)) {
    console.log(`  ${a.account} ${fmt(a.held)} ${fmt(a.claimable)} ${fmt(a.total)}  ${pct(a.total, report.total)}`);
  }

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const summary = {
      block: blockNumber.toString(),
      timestamp: Number(block.timestamp),
      distributor: distributor.address,
      root,
      epoch: epoch.toString(),
      period: latestForRoot?.period ?? null,
      claimed: krystals(report.claimed),
      claimedThroughDistributor: krystals(totalClaimed),
      claimable: krystals(report.claimable),
      total: krystals(report.total),
      totalCumulative: krystals(totalCumulative),
      maxTotalCumulative: krystals(maxTotalCumulative),
    };
    const accountRows = report.accounts.map(a => ({
      account: a.account,
      claimed: krystals(a.held),
      distributorClaimed: krystals(a.distributorClaimed),
      cumulative: krystals(a.cumulative),
      claimable: krystals(a.claimable),
      total: krystals(a.total),
    }));
    writeFileSync(
      join(outDir, "supply-report.json"),
      `${JSON.stringify({ summary, accounts: accountRows }, null, 2)}\n`,
    );
    const csv = [
      "account,claimed,distributor_claimed,cumulative,claimable,total",
      ...accountRows.map(r =>
        [r.account, r.claimed, r.distributorClaimed, r.cumulative, r.claimable, r.total].join(","),
      ),
    ].join("\n");
    writeFileSync(join(outDir, "supply-report.csv"), `${csv}\n`);
    console.log(`\nwrote ${join(outDir, "supply-report.json")} and supply-report.csv`);
  }
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
