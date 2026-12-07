/**
 * Krystals Season 0 snapshot — every wallet's mainnet Points at the cutoff, as a KrystalsDistributor
 * tree (utils/krystals/season0.ts for the scoring, utils/krystals/merkle.ts for the tree).
 *
 *   # Fetch the inputs from the indexer and build the tree. Needs a mainnet RPC for the contract-wallet check.
 *   RPC_URL_1=https://... pnpm --filter @se-2/nextjs krystals:snapshot \
 *     --cutoff 1760000000 --distributor 0xDistributorOnBase \
 *     --exclude insiders.json --recipients recipients.json --out ./krystals-s0
 *
 *   # Rebuild the same tree from the recorded inputs, offline (what an auditor runs):
 *   pnpm --filter @se-2/nextjs krystals:snapshot --inputs ./krystals-s0/inputs.json \
 *     --distributor 0xDistributorOnBase --exclude insiders.json --recipients recipients.json --out ./check
 *
 * Writes to --out:
 *   inputs.json   the indexer rows, market set, prices, decimals and contract wallets the run used
 *   season0.json  per-recipient Points and Krystals, the excluded wallets, totals and the root
 *   <root>.json   the tree file; publish it under the claim client's base URL (NEXT_PUBLIC_KRYSTALS_TREE_URL,
 *                 default /krystals) as trees/<root>.json, e.g. public/krystals/trees/<root>.json, then the owner calls
 *                 setRoot(root, totalCumulative) with the values printed at the end
 *
 * Inputs (JSON):
 *   exclude    = ["0x…"] mainnet wallets that earn nothing (team, treasury, deployer)
 *   recipients = { "0xmainnetWallet": "0xbaseRecipient" } for wallets that can't receive at the same
 *                address on Base. Every wallet with contract code on mainnet needs an entry; one that
 *                maps to itself confirms the same address works on Base.
 * Options: --chain-id (distributor chain, default 8453), INDEXER_URL (default: the prod indexer).
 *
 * Fails closed: the indexer must have indexed past the cutoff, every swap token must be priced, and
 * the finished tree must audit clean.
 */
import { auditKrystalsTree, buildKrystalsTree } from "../../utils/krystals/merkle";
import { buildSeason0 } from "../../utils/krystals/season0";
import { unpricedTokens } from "../../utils/leaderboard";
import {
  DEFAULT_INDEXER,
  type Season0Inputs,
  fetchPointsInputs,
  findContractWallets,
  pricingFor,
} from "./pointsInputs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, formatUnits, getAddress, isAddress } from "viem";

const BASE_CHAIN_ID = 8453;

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const required = (name: string) => {
  const value = opt(name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
};
const readJson = <T>(path: string | undefined): T | undefined =>
  path ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
const lc = (address: string) => getAddress(address).toLowerCase();

async function fetchInputs(cutoff: number): Promise<Season0Inputs> {
  const rpcUrl = process.env.RPC_URL_1;
  if (!rpcUrl) throw new Error("RPC_URL_1 is required to check for contract wallets");
  const inputs = await fetchPointsInputs(process.env.INDEXER_URL || DEFAULT_INDEXER, cutoff);
  inputs.contractWallets = await findContractWallets(
    rpcUrl,
    inputs.swaps.map(s => s.trader),
  );
  return inputs;
}

async function main() {
  const outDir = required("out");
  const distributor = required("distributor");
  if (!isAddress(distributor)) throw new Error(`--distributor is not an address: ${distributor}`);
  const chainId = Number(opt("chain-id") ?? BASE_CHAIN_ID);

  const replay = readJson<Season0Inputs>(opt("inputs"));
  if (replay && replay.version !== 1) throw new Error(`Unsupported inputs version ${String(replay.version)}`);
  const inputs = replay ?? (await fetchInputs(Number(required("cutoff"))));
  if (!Number.isSafeInteger(inputs.cutoff) || inputs.cutoff <= 0) throw new Error(`Invalid cutoff ${inputs.cutoff}`);
  if (replay && opt("cutoff") && Number(opt("cutoff")) !== replay.cutoff) {
    throw new Error(`--cutoff ${opt("cutoff")} does not match the recorded cutoff ${replay.cutoff}`);
  }

  const pricing = pricingFor(inputs);
  const unpriced = unpricedTokens(inputs.swaps, pricing);
  if (unpriced.length > 0) throw new Error(`No decimals for swap token(s): ${unpriced.join(", ")}`);

  const exclude = new Set((readJson<string[]>(opt("exclude")) ?? []).map(lc));
  const recipients = new Map(
    Object.entries(readJson<Record<string, string>>(opt("recipients")) ?? {}).map(([from, to]) => {
      if (!isAddress(to)) throw new Error(`Recipient for ${from} is not an address: ${to}`);
      return [lc(from), getAddress(to)] as const;
    }),
  );

  const season = buildSeason0(inputs.swaps, pricing, { cutoffSec: inputs.cutoff, exclude, recipients });
  const unmapped = inputs.contractWallets.filter(
    wallet => !exclude.has(wallet) && !recipients.has(wallet) && season.accounts.some(a => a.sources.includes(wallet)),
  );
  if (unmapped.length > 0) {
    throw new Error(
      `Contract wallets with Points need a --recipients entry (map to itself if the same address works on Base):\n  ${unmapped.join("\n  ")}`,
    );
  }
  if (season.accounts.length === 0) throw new Error("No wallet has Points at the cutoff");

  const tree = buildKrystalsTree(
    { chainId, distributor: getAddress(distributor) },
    season.accounts.map(a => ({ account: a.account as Address, cumulative: a.krystals })),
  );
  const problems = auditKrystalsTree(tree);
  if (problems.length > 0) throw new Error(`Tree failed its audit:\n  ${problems.join("\n  ")}`);

  mkdirSync(outDir, { recursive: true });
  const write = (name: string, value: unknown) =>
    writeFileSync(join(outDir, name), `${JSON.stringify(value, null, 2)}\n`);
  write("inputs.json", inputs);
  write("season0.json", {
    season: 0,
    cutoff: inputs.cutoff,
    sourceChain: inputs.chain,
    indexerBlock: inputs.indexer.block,
    distributor: tree.distributor,
    chainId: tree.chainId,
    root: tree.root,
    totalCumulative: tree.totalCumulative,
    accounts: season.accounts.map(a => ({ ...a, krystals: a.krystals.toString() })),
    excluded: season.excluded,
  });
  write(`${tree.root}.json`, tree);

  console.log(`Season 0 at ${new Date(inputs.cutoff * 1000).toISOString()} (indexer block ${inputs.indexer.block})`);
  console.log(`  ${inputs.swaps.length} swaps in ${inputs.marketIds.length} markets`);
  console.log(`  ${season.accounts.length} recipients, ${season.excluded.length} excluded`);
  console.log(`  ${formatUnits(season.totalKrystals, 18)} Krystals in total`);
  console.log(`\nSafe transaction on chain ${tree.chainId}: ${tree.distributor}.setRoot(`);
  console.log(`  ${tree.root},`);
  console.log(`  ${tree.totalCumulative}\n)`);
  console.log(
    `Publish ${join(outDir, `${tree.root}.json`)} as <NEXT_PUBLIC_KRYSTALS_TREE_URL>/trees/${tree.root}.json ` +
      `(default base /krystals: packages/nextjs/public/krystals/trees/${tree.root}.json)`,
  );
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
