/**
 * Horizon Quest scoreboard and final calc — the same fetch and scorer as the leaderboard tab
 * (`utils/competitionData.ts`, `utils/competition.ts`), run against the indexer, an Ethereum RPC (swaps)
 * and a Base RPC (Predict's order books).
 *
 *   # Standings now (or, once the quest has ended, at its last block), top 5 per category:
 *   pnpm --filter @se-2/nextjs competition
 *   # Snapshot of the result at the end (rows.csv, awards.csv, summary.json). Refuses to run
 *   # until the indexer has passed the quest's end block on both chains:
 *   pnpm --filter @se-2/nextjs competition --out ./horizon-snapshot
 *
 *   # Final calc, after the settlement period: fair-play merges/exclusions applied, raffle drawn,
 *   # CSV + JSON written to --out. Refuses to write awards while any
 *   # open swap or Predict trade can't be valued at the end block (or its series hasn't settled);
 *   # --allow-pending scores those as $0 instead (an explicit call). Exclude the order book market
 *   # maker's wallet, which is the counterparty on most Predict fills.
 *   pnpm --filter @se-2/nextjs competition --final \
 *     --exclude exclude.json --merge merge.json \
 *     --raffle-entries entries.json --raffle-seed-block 21234567 --out ./horizon-results
 *
 * Inputs (JSON):
 *   exclude = ["0x…"] (out of every prize) or { "all": ["0x…"], "loser": ["0x…"], … } (per category)
 *   merge   = [["0xcanonical", "0xlinked", …], …] (wallets funded from the same source)
 *   entries = ["0x…", …] — every wallet that has connected, from
 *             `pnpm --filter @se-2/api export:raffle-entrants --before <endTs> --out entries.json`
 * Env: NEXT_PUBLIC_QUEST_START / NEXT_PUBLIC_QUEST_END (the quest dates, same as the app's build),
 *      INDEXER_URL (default: the prod indexer); RPC_URL_1 / RPC_URL_8453 override the public RPCs.
 *      --end-block / --book-end-block override the last block before the end on Ethereum / Base.
 */
import deployedContracts from "../contracts/deployedContracts";
import {
  Award,
  CATEGORY_ORDER,
  CategoryId,
  CompetitionConfig,
  Exclusions,
  HORIZON_QUEST,
  NO_ORDER_BOOKS,
  awardsCsv,
  isScheduled,
  payoutsByTrader,
  rowsCsv,
  scoreCompetition,
  swapsNeedingValuation,
  unpricedBooks,
} from "../utils/competition";
import { competitionBooks } from "../utils/competitionBooks";
import {
  competitionMarketIds,
  fetchCompetitionBets,
  fetchCompetitionBookActivity,
  fetchCompetitionSwaps,
  indexedBlock,
  lastBlockBefore,
  readCompetitionBooks,
  valueOpenSwaps,
  withOpenNet,
} from "../utils/competitionData";
import { getPublicRpcUrl, indexerChainName } from "../utils/scaffold-eth/networks";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  type PublicClient,
  createPublicClient,
  encodePacked,
  erc20Abi,
  formatUnits,
  getAddress,
  http,
  keccak256,
} from "viem";
import { base, mainnet } from "viem/chains";

/** Native USDC on Ethereum — counts toward the raffle balance check. */
const MAINNET_USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
/** Chainlink ETH/USD price feed proxy on Ethereum — prices ETH for the raffle balance check. */
const CHAINLINK_ETH_USD: Address = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";
const DEFAULT_INDEXER = "https://idx.kairosswap.com/graphql";

const AGGREGATOR_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const readJson = <T>(path: string | undefined): T | undefined =>
  path ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
const lc = (a: string) => getAddress(a).toLowerCase();

function readExclusions(path: string | undefined, canon: (a: string) => string): Exclusions {
  const raw = readJson<string[] | Partial<Record<CategoryId | "all", string[]>>>(path);
  if (!raw) return {};
  const set = (list: string[] | undefined) => new Set((list ?? []).map(a => canon(lc(a))));
  if (Array.isArray(raw)) return { all: set(raw) };
  const byCategory: Partial<Record<CategoryId, Set<string>>> = {};
  for (const category of CATEGORY_ORDER) if (raw[category]) byCategory[category] = set(raw[category]);
  return { all: set(raw.all), byCategory };
}

async function balanceUsd(client: PublicClient, wallet: Address, blockNumber: bigint): Promise<number> {
  const [eth, usdc, round] = await Promise.all([
    client.getBalance({ address: wallet, blockNumber }),
    client.readContract({
      address: MAINNET_USDC,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [wallet],
      blockNumber,
    }),
    client.readContract({
      address: CHAINLINK_ETH_USD,
      abi: AGGREGATOR_ABI,
      functionName: "latestRoundData",
      blockNumber,
    }),
  ]);
  return Number(formatUnits(eth, 18)) * Number(formatUnits(round[1], 8)) + Number(formatUnits(usdc, 6));
}

/**
 * Raffle: every wallet that has connected to Kairos is entered (one ticket per wallet after
 * fair-play merges) and is eligible if it held the minimum balance at a random snapshot block inside
 * the quest. The snapshot and the draw both derive from the hash of a block announced in advance,
 * so anyone can re-run them.
 */
async function drawRaffle(
  client: PublicClient,
  config: CompetitionConfig,
  entries: readonly string[],
  seedBlock: bigint,
  startBlock: bigint,
  endBlock: bigint,
  canon: (a: string) => string,
  exclusions: Exclusions,
): Promise<{ awards: Award[]; snapshotBlock: bigint; eligible: number; tickets: number }> {
  const seed = (await client.getBlock({ blockNumber: seedBlock })).hash;
  const snapshotBlock =
    startBlock +
    (BigInt(keccak256(encodePacked(["bytes32", "string"], [seed, "snapshot"]))) % (endBlock - startBlock + 1n));
  // A merged group holds one ticket, eligible if any of its wallets meets the balance.
  const walletsByTicket = new Map<string, Address[]>();
  for (const entry of entries) {
    const ticket = canon(lc(entry));
    if (exclusions.all?.has(ticket)) continue;
    walletsByTicket.set(ticket, [...(walletsByTicket.get(ticket) ?? []), getAddress(entry)]);
  }
  const eligible: string[] = [];
  for (const [ticket, wallets] of walletsByTicket) {
    for (const wallet of wallets) {
      if ((await balanceUsd(client, wallet, snapshotBlock)) >= config.raffle.minBalanceUsd) {
        eligible.push(ticket);
        break;
      }
    }
  }
  const pool = eligible.sort();
  const total = pool.length;
  const awards: Award[] = [];
  for (let i = 0; i < config.raffle.winners && pool.length > 0; i++) {
    const pick = Number(
      BigInt(keccak256(encodePacked(["bytes32", "uint256"], [seed, BigInt(i)]))) % BigInt(pool.length),
    );
    awards.push({ category: "raffle", trader: pool.splice(pick, 1)[0], rank: i + 1, usd: config.raffle.prizeUsd });
  }
  return { awards, snapshotBlock, eligible: total, tickets: walletsByTicket.size };
}

async function main() {
  const config = HORIZON_QUEST;
  if (!isScheduled(config))
    throw new Error(
      `${config.name} has no start/end yet — set NEXT_PUBLIC_QUEST_START / NEXT_PUBLIC_QUEST_END (unix seconds)`,
    );
  // The app's public RPCs (drpc, which serve past blocks) unless RPC_URL_1 / RPC_URL_<books chain> override them.
  const rpc = process.env.RPC_URL_1 || getPublicRpcUrl(mainnet.id)!;
  // Public endpoints rate-limit bursts: back off and retry rather than fail the run.
  const transport = (url: string) => http(url, { retryCount: 8, retryDelay: 1_500 });
  const client = createPublicClient({ chain: mainnet, transport: transport(rpc) }) as PublicClient;
  const books = competitionBooks(config.orderBookChainId);
  const bookRpc = process.env[`RPC_URL_${config.orderBookChainId}`] || getPublicRpcUrl(config.orderBookChainId);
  if (books.length > 0 && !bookRpc) throw new Error(`Set RPC_URL_${config.orderBookChainId} (Predict's order books)`);
  const bookClient = bookRpc
    ? (createPublicClient({ chain: base, transport: transport(bookRpc) }) as PublicClient)
    : null;
  const final = flag("final");
  const now = Math.floor(Date.now() / 1000);
  if (final && now < config.endTs) throw new Error("--final needs the quest to have ended");

  const contracts = (deployedContracts as Record<number, Record<string, { address: Address } | undefined>>)[
    config.chainId
  ];
  const swapCore = contracts?.SwapCore?.address;
  if (!swapCore) throw new Error(`No SwapCore deployment for chain ${config.chainId}`);
  const scoredTo = Math.min(now, config.endTs);
  // After the end, open swaps are valued at the quest's last block (same rule as the leaderboard tab).
  const endBlock =
    scoredTo === config.endTs
      ? opt("end-block")
        ? BigInt(opt("end-block")!)
        : await lastBlockBefore(client, config.endTs)
      : undefined;
  // Open Predict trades are valued at the quest's last block on the books' chain.
  const bookEndBlock =
    scoredTo === config.endTs && bookClient
      ? opt("book-end-block")
        ? BigInt(opt("book-end-block")!)
        : await lastBlockBefore(bookClient, config.endTs)
      : undefined;

  console.log(
    `${config.name}: scoring [${new Date(config.startTs * 1000).toISOString()}, ${new Date(scoredTo * 1000).toISOString()})`,
  );
  const indexerUrl = process.env.INDEXER_URL || DEFAULT_INDEXER;
  // Once the quest has ended, every run scores it at its last block, a snapshot as much as the final calc: an indexer
  // still behind that block returns complete-looking pages that miss the last swaps and fills.
  if (endBlock !== undefined) {
    const indexed = await indexedBlock(indexerUrl, "mainnet");
    if (indexed < endBlock!) {
      throw new Error(
        `Indexer is at block ${indexed}, behind the quest's end block ${endBlock}: wait for it to catch up.`,
      );
    }
    if (bookEndBlock !== undefined) {
      const bookChain = indexerChainName({ id: config.orderBookChainId, name: "" });
      const indexedBooks = await indexedBlock(indexerUrl, bookChain);
      if (indexedBooks < bookEndBlock) {
        throw new Error(
          `Indexer is at ${bookChain} block ${indexedBooks}, behind the quest's end block ${bookEndBlock} there: wait for it to catch up.`,
        );
      }
    }
  }
  const swaps = await fetchCompetitionSwaps({
    indexerUrl,
    chain: "mainnet",
    marketIds: competitionMarketIds(config.chainId),
    startTs: config.startTs,
    endTs: config.endTs,
  });
  const toValue = swapsNeedingValuation(swaps, config.startTs, scoredTo);
  console.log(
    `${swaps.length} swaps in the window; valuing ${toValue.length} open${endBlock ? ` at block ${endBlock}` : ""}`,
  );
  const values = await valueOpenSwaps(client, swapCore, toValue, { blockNumber: endBlock });
  let orderBooks = NO_ORDER_BOOKS;
  if (books.length > 0) {
    const [activity, bookState] = await Promise.all([
      fetchCompetitionBookActivity({
        indexerUrl,
        books: books.map(b => b.book),
        startTs: config.startTs,
        endTs: config.endTs,
      }),
      readCompetitionBooks(bookClient!, books, { blockNumber: bookEndBlock }),
    ]);
    orderBooks = { ...activity, books: bookState };
    const unpriced = unpricedBooks(config, orderBooks.books);
    if (unpriced.length > 0)
      throw new Error(`Order book collateral is not a competition token (parTokens): ${unpriced.join(", ")}`);
    console.log(
      `${activity.fills.length} Predict fills on ${books.length} order books${bookEndBlock ? `, open trades valued at block ${bookEndBlock}` : ""}`,
    );
  }
  const bets = await fetchCompetitionBets();

  const decimals = new Map<string, number>();
  for (const token of new Set(swaps.map(s => s.token))) {
    if (!config.parTokens.has(token))
      throw new Error(`${token} is not a competition token (parTokens): add it before scoring`);
    decimals.set(
      token,
      Number(await client.readContract({ address: token as Address, abi: erc20Abi, functionName: "decimals" })),
    );
  }

  const aliases = new Map<string, string>();
  for (const group of readJson<string[][]>(opt("merge")) ?? [])
    for (const a of group.slice(1)) aliases.set(lc(a), lc(group[0]));
  const canon = (a: string) => aliases.get(a) ?? a;
  const exclusions = readExclusions(opt("exclude"), canon);

  const result = scoreCompetition(
    config,
    withOpenNet(swaps, values),
    orderBooks,
    bets,
    { decimals: t => decimals.get(t), usdPrice: () => 1 },
    { nowSec: scoredTo, aliases, exclusions },
  );

  let awards = result.awards;
  let raffleNote = "";
  const raffleEntries = readJson<(string | { address: string })[]>(opt("raffle-entries"));
  if (raffleEntries) {
    if (!final) throw new Error("--raffle-entries is drawn only with --final");
    const seedBlock = opt("raffle-seed-block");
    if (!seedBlock) throw new Error("--raffle-entries needs --raffle-seed-block (the pre-announced seed block)");
    const startBlock = (await lastBlockBefore(client, config.startTs)) + 1n;
    const raffle = await drawRaffle(
      client,
      config,
      raffleEntries.map(e => (typeof e === "string" ? e : e.address)),
      BigInt(seedBlock),
      startBlock,
      endBlock!,
      canon,
      exclusions,
    );
    awards = [...awards, ...raffle.awards];
    raffleNote = `raffle: ${raffle.eligible}/${raffle.tickets} wallets eligible at snapshot block ${raffle.snapshotBlock}`;
  }

  const pending = result.rows.reduce((n, r) => n + r.pendingValuations, 0);
  for (const category of CATEGORY_ORDER) {
    console.log(`\n${category}`);
    for (const s of result.standings[category].slice(0, 5)) {
      const prize = awards.find(a => a.category === category && a.trader === s.trader)?.usd ?? 0;
      console.log(`  #${s.rank} ${s.trader}  ${s.value.toFixed(2)}  ${prize ? `$${prize.toFixed(2)}` : ""}`);
    }
  }
  if (raffleNote) console.log(`\n${raffleNote}`);
  if (result.unallocatedUsd > 0)
    console.warn(`\n⚠ $${result.unallocatedUsd.toFixed(2)} of the holders pool is unallocated.`);
  if (pending > 0)
    console.warn(
      `\n⚠ ${pending} valuation(s) pending — resolve before paying out (settle or snapshot those swaps, finalize those order book series).`,
    );

  const out = opt("out");
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "rows.csv"), rowsCsv(result.rows));
  }
  // A pending valuation scores as $0 and could change the winners, so a final calc never writes payout
  // files while any remain; rows.csv (Pending column) shows which wallets need attention.
  // --allow-pending is the explicit way out when a historical valuation can never resolve: the pending
  // swaps then count as $0 and summary.json records how many.
  if (final && pending > 0 && !flag("allow-pending")) {
    throw new Error(
      `${pending} valuation(s) pending: no awards written. Check rows.csv and the RPC, then re-run; if they can never be valued, re-run with --allow-pending to score them as $0.`,
    );
  }
  if (out) {
    // Paid in whole cents: round each award once, drop any that round to nothing, and derive both files from the
    // rounded awards so awards.csv and the payouts in summary.json always add up the same way.
    const paid = awards.map(a => ({ ...a, usd: Math.round(a.usd * 100) / 100 })).filter(a => a.usd > 0);
    writeFileSync(join(out, "awards.csv"), awardsCsv(paid));
    const payouts = Object.fromEntries([...payoutsByTrader(paid)].map(([k, v]) => [k, Number(v.toFixed(2))]));
    const summary = {
      quest: config.id,
      final,
      scoredTo,
      endBlock: endBlock?.toString() ?? null,
      pending,
      unallocatedUsd: Number(result.unallocatedUsd.toFixed(2)),
      raffle: raffleNote || null,
      payouts,
    };
    writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
    console.log(`\nWrote rows.csv, awards.csv, summary.json to ${out}`);
  }
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
