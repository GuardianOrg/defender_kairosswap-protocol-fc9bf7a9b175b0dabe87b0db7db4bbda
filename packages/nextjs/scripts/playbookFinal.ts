/**
 * Playbook Quest final calc: the dashboard's and the referral route's reads and scorers (utils/quests/), run once at
 * the quest's last block against the indexer, an Ethereum RPC (swaps, loans) and a Base RPC (Predict's books),
 * then allocated by utils/quests/playbookFinal.ts. Runbook: scripts/questPlaybookFinal.md.
 *
 *   pnpm --filter @se-2/nextjs quest:playbook-final --final \
 *     --bindings bindings.json --exclude exclude.json --linked linked.json --market-makers mm.json --out ./playbook-results
 *
 * Refuses to run before the quest ends, or while the indexer is behind its end block on either chain. Refuses to
 * write awards while any trade can't be valued at the end block (its P/L is unknown); --allow-pending counts those as
 * $0 instead (an explicit call, counted in summary.json). Without --final it writes a snapshot nobody is paid from
 * (the prizes tree refuses it).
 *
 * Inputs (JSON):
 *   bindings      = `pnpm --filter @se-2/api export:referral-bindings --before <endTs> --out bindings.json`
 *   exclude       = ["0x…"] (out of every prize, and can't refer or be referred: team, market maker) or
 *                   { "all": [...], "disqualified": [...], "points": [...], "pnl": [...], "playbook-club": [...],
 *                   "streak-club": [...] }. "disqualified" is for gaming: out of every prize, but still an
 *                   uninvolved inviter's friend. The rest are per category.
 *   linked        = [["0x…", "0x…", …], …] (wallets one person controls or funds, e.g. funded from the same source).
 *                   Detection only: every wallet is still scored on its own, never combined. A self-referral (a
 *                   friend linked to its referrer) never counts toward the boost; one whose friend traded during the
 *                   quest disqualifies both wallets.
 *   market-makers = ["0x…"] (the order book market maker's wallets; checks.csv looks past them)
 * Outputs in --out: rows.csv (every wallet), referrals.csv (every boost), self-referrals.csv (every self-referral and
 *   whether it disqualified), checks.csv (the review of the points winners a boost helped), winner-checks.csv (every
 *   winner: its P/L and who its Predict trades were against), linked-winners.csv (linked wallets that win more than
 *   once between them), awards.csv, summary.json.
 * Env: NEXT_PUBLIC_PLAYBOOK_QUEST_START (the start, as the app's build; the length is PLAYBOOK_QUEST_DAYS in code), INDEXER_URL (default: the prod
 *   indexer); RPC_URL_1 / RPC_URL_8453 override the public RPCs. --end-block / --book-end-block override the last
 *   block before the end on Ethereum / Base.
 */
import { HORIZON_QUEST, awardsCsv, payoutsByTrader, unpricedBooks } from "../utils/competition";
import { indexedBlock, lastBlockBefore } from "../utils/competitionData";
import { fetchPlaybookSnapshot, readParDecimals } from "../utils/quests/playbookData";
import {
  PLAYBOOK_CATEGORIES,
  type PlaybookCategory,
  type PlaybookListedExclusions,
  type PlaybookWalletResult,
  allocatePlaybookPrizes,
  linkedOwner,
  linkedWinners,
  pnlCheck,
  referrerCheck,
  resolvePlaybookReferrals,
} from "../utils/quests/playbookFinal";
import { summarizeProgress } from "../utils/quests/playbookProgress";
import { DAY_SECONDS, PLAYBOOK_QUEST, boostedPoints } from "../utils/quests/playbookQuest";
import type { ReferralBinding } from "../utils/quests/playbookReferrals";
import { playbookSchedule } from "../utils/quests/playbookSchedule";
import { playbookPositions, playbookTrades, walletPnl, walletVolume } from "../utils/quests/playbookTrades";
import { getPublicRpcUrl, indexerChainName } from "../utils/scaffold-eth/networks";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Chain, type PublicClient, createPublicClient, getAddress, http } from "viem";
import { base, mainnet } from "viem/chains";

const DEFAULT_INDEXER = "https://idx.kairosswap.com/graphql";
const CHAINS: Record<number, Chain> = { [mainnet.id]: mainnet, [base.id]: base };

/** A binding row as `export:referral-bindings` writes it. */
interface BindingRow {
  friend: string;
  referrer: string | null;
  referrerCode: string;
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const readJson = <T>(path: string | undefined): T | undefined =>
  path ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
const lc = (a: string) => getAddress(a).toLowerCase();
const iso = (ts: number) => new Date(ts * 1000).toISOString();
const csv = (header: string, rows: readonly (readonly (string | number)[])[]) =>
  [header, ...rows.map(r => r.join(","))].join("\n");

function readExclusions(path: string | undefined): PlaybookListedExclusions {
  const raw = readJson<string[] | Partial<Record<PlaybookCategory | "all" | "disqualified", string[]>>>(path);
  if (!raw) return {};
  const set = (list: string[] | undefined) => new Set((list ?? []).map(lc));
  if (Array.isArray(raw)) return { all: set(raw) };
  // A misspelt category (or one the quest no longer has) would exclude nobody: refuse it.
  const keys = ["all", "disqualified", ...PLAYBOOK_CATEGORIES];
  const unknown = Object.keys(raw).filter(k => !keys.includes(k));
  if (unknown.length > 0) throw new Error(`exclude: unknown categories ${unknown.join(", ")} (use ${keys.join(", ")})`);
  const byCategory: Partial<Record<PlaybookCategory, Set<string>>> = {};
  for (const category of PLAYBOOK_CATEGORIES) if (raw[category]) byCategory[category] = set(raw[category]);
  return { all: set(raw.all), disqualified: set(raw.disqualified), byCategory };
}

/** `--linked` (see `linkedOwner`): addresses checked and lowercased. */
function readLinked(path: string | undefined) {
  const groups = readJson<string[][]>(path) ?? [];
  if (!Array.isArray(groups) || groups.some(g => !Array.isArray(g)))
    throw new Error('--linked: expected [["0x…", "0x…"], …], one array of wallets per person');
  return linkedOwner(groups.map(g => g.map(lc)));
}

async function main() {
  // A run that fails part-way must not leave an earlier run's awards for quest:prizes-tree to pick up.
  const outDir = opt("out");
  if (outDir) for (const f of ["awards.csv", "summary.json"]) rmSync(join(outDir, f), { force: true });
  // Wallets are never combined (Vince, 2026-11-09: "wallets are separate for prize purposes"): refuse the old flag
  // rather than let a run look like it merged.
  if (flag("merge"))
    throw new Error(
      "--merge was removed: every wallet is scored on its own. Pass wallets one person controls with --linked (detection only).",
    );
  // The hand-made inputs, read before any network work so a typo fails fast.
  const owner = readLinked(opt("linked"));
  const listed = readExclusions(opt("exclude"));
  const marketMakers = new Set((readJson<string[]>(opt("market-makers")) ?? []).map(lc));
  if (marketMakers.size === 0) console.warn("⚠ No --market-makers: checks.csv counts the market maker's fills too.");
  const config = PLAYBOOK_QUEST;
  const schedule = playbookSchedule();
  if (!schedule)
    throw new Error(
      `${config.name} has no start: set NEXT_PUBLIC_PLAYBOOK_QUEST_START (unix seconds), as the app's build`,
    );
  const { startTs, endTs } = schedule;
  // The scorer counts quest days from the config: dates of another length would score the last days wrongly.
  if (endTs - startTs !== config.durationDays * DAY_SECONDS)
    throw new Error(`The quest dates span ${(endTs - startTs) / DAY_SECONDS} days, the config ${config.durationDays}`);
  const now = Math.floor(Date.now() / 1000);
  if (now < endTs)
    throw new Error(
      `${config.name} ends ${iso(endTs)}: the final calc scores it at its last block (the dashboard shows live standings)`,
    );
  const final = flag("final");

  // The app's public RPCs (which serve past blocks) unless RPC_URL_<chain id> overrides them. Public endpoints
  // rate-limit bursts: back off and retry rather than fail the run.
  const clientFor = (chainId: number): PublicClient => {
    const url = process.env[`RPC_URL_${chainId}`] || getPublicRpcUrl(chainId);
    if (!url || !CHAINS[chainId]) throw new Error(`Set RPC_URL_${chainId}`);
    return createPublicClient({
      chain: CHAINS[chainId],
      transport: http(url, { retryCount: 8, retryDelay: 1_500 }),
    }) as PublicClient;
  };
  const client = clientFor(config.chainId);
  const bookClient = clientFor(config.orderBookChainId);
  const chain = indexerChainName({ id: config.chainId, name: "" });
  const bookChain = indexerChainName({ id: config.orderBookChainId, name: "" });

  const endBlock = opt("end-block") ? BigInt(opt("end-block")!) : await lastBlockBefore(client, endTs);
  const bookEndBlock = opt("book-end-block")
    ? BigInt(opt("book-end-block")!)
    : await lastBlockBefore(bookClient, endTs);
  console.log(
    `${config.name}: scoring [${iso(startTs)}, ${iso(endTs)}) at ${chain} ${endBlock}, ${bookChain} ${bookEndBlock}`,
  );

  // An indexer still behind the end block returns complete-looking pages that miss the last swaps and fills.
  const indexerUrl = process.env.INDEXER_URL || DEFAULT_INDEXER;
  for (const [name, block] of [
    [chain, endBlock],
    [bookChain, bookEndBlock],
  ] as const) {
    const indexed = await indexedBlock(indexerUrl, name);
    if (indexed < block)
      throw new Error(
        `Indexer is at ${name} block ${indexed}, behind the quest's end block ${block}: wait for it to catch up.`,
      );
  }

  const snapshot = await fetchPlaybookSnapshot({
    config,
    indexerUrl,
    chain,
    client,
    bookClient,
    window: schedule,
    t: endTs,
    cache: { endBlock, bookEndBlock },
  });
  const unpriced = [
    ...new Set(snapshot.swaps.map(s => s.token).filter(t => !HORIZON_QUEST.parTokens.has(t))),
    ...unpricedBooks(HORIZON_QUEST, snapshot.orderBooks.books),
  ];
  if (unpriced.length > 0) throw new Error(`Not a $1 quest token (parTokens): ${unpriced.join(", ")}`);
  const decimals = await readParDecimals(
    client,
    snapshot.swaps.map(s => s.token),
  );
  const { positions, volume } = playbookPositions(
    snapshot,
    { decimals: (token: string) => decimals.get(token), usdPrice: () => 1 },
    startTs,
    endTs,
  );
  const trades = playbookTrades(config.chainId, snapshot, positions);
  console.log(
    `${snapshot.swaps.length} swaps, ${snapshot.orderBooks.fills.length} Predict fills; ${trades.size} wallets with quest trades`,
  );

  // Every wallet on its own: its own trades, quests, streak and P/L, never summed with a linked wallet's.
  const pnl = walletPnl(positions);
  const pending = [...pnl.values()].reduce((n, w) => n + w.pending, 0);

  // Referral boosts: who referred whom (the API's export), scored as the referral route scores it.
  const bindingsPath = opt("bindings");
  if (final && !bindingsPath) throw new Error("--final needs --bindings (export:referral-bindings --before <endTs>)");
  const rows = readJson<BindingRow[]>(bindingsPath) ?? [];
  if (!Array.isArray(rows)) throw new Error("--bindings: expected the JSON array export:referral-bindings writes");
  const bindings: ReferralBinding[] = rows.flatMap(b =>
    b.referrer ? [{ friend: lc(b.friend), referrer: lc(b.referrer) }] : [],
  );
  const codes = new Map<string, Set<string>>();
  for (const b of rows)
    if (b.referrer) codes.set(lc(b.referrer), (codes.get(lc(b.referrer)) ?? new Set()).add(b.referrerCode));
  const codeOf = (referrer: string) => [...(codes.get(referrer) ?? [])].sort().join(" ");
  const volumes = walletVolume(volume);

  // Referring your own wallet to earn the boost disqualifies every wallet involved (the published rules): a
  // self-referral whose friend traded during the quest puts both wallets out of every prize. A disqualified wallet still
  // counts as an uninvolved inviter's friend (`resolvePlaybookReferrals`).
  const {
    boosts,
    selfReferrals: selfRefs,
    disqualified,
    exclusions,
  } = resolvePlaybookReferrals(config, { bindings, volume: volumes, owner, listed });
  const selfDisqualified = selfRefs.filter(r => r.disqualifies).length;
  if (selfRefs.length > 0)
    console.warn(
      `⚠ ${selfRefs.length} self-referral(s), ${selfDisqualified} disqualifying (self-referrals.csv); ${disqualified.size} wallet(s) disqualified in all.`,
    );
  console.log(`${bindings.length} referral bindings; ${boosts.size} referrers whose friends traded`);

  // Every wallet that traded: points with its boost, P/L, quests done, streak.
  const unboosted = new Map<string, number>();
  const wallets = new Map<string, PlaybookWalletResult>();
  for (const wallet of new Set([...trades.keys(), ...pnl.keys()])) {
    const p = summarizeProgress(config, trades.get(wallet) ?? [], { startTs, now: endTs });
    unboosted.set(wallet, p.points);
    wallets.set(wallet, {
      points: boostedPoints(p.points, boosts.get(wallet)?.boost ?? 1),
      pnlUsd: pnl.get(wallet)?.pnlUsd ?? 0,
      ticked: p.ticked,
      streak: p.streak,
    });
  }
  const result = allocatePlaybookPrizes(config, { wallets, exclusions });

  // ── Report ──
  const prizeOf = (category: PlaybookCategory, trader: string) =>
    result.awards.find(a => a.category === category && a.trader === trader)?.usd;
  const money = (usd: number | undefined) => (usd ? `$${usd.toFixed(2)}` : "");
  const boostOf = (wallet: string) => boosts.get(wallet)?.boost ?? 1;
  console.log("\npoints (with the referral boost)");
  for (const s of result.standings.points.slice(0, 5))
    console.log(
      `  #${s.rank} ${s.trader}  ${s.value} (${unboosted.get(s.trader)} × ${boostOf(s.trader).toFixed(3)})  ${money(prizeOf("points", s.trader))}`,
    );
  console.log("\npnl");
  for (const s of result.standings.pnl.slice(0, 3))
    console.log(`  #${s.rank} ${s.trader}  $${s.value.toFixed(2)}  ${money(prizeOf("pnl", s.trader))}`);
  for (const [name, members] of [
    ["playbook-club", result.clubs.playbook],
    ["streak-club", result.clubs.streak],
  ] as const)
    console.log(`\n${name}: ${members.length} member(s) at ${money(prizeOf(name, members[0] ?? ""))}`);
  if (result.unallocatedUsd > 0)
    console.warn(`\n⚠ $${result.unallocatedUsd.toFixed(2)} unallocated (rolls into the next quest).`);
  if (pending > 0)
    console.warn(
      `\n⚠ ${pending} trade(s) can't be valued at the end block — resolve before paying out (rows.csv, Pending).`,
    );

  /** The winners' review: each points prize winner a boost helped, and who their friends traded against. */
  const checksCsv = (): string => {
    // The boosts already hold only the friends that count, each one wallet.
    const lines = result.awards.flatMap(a => {
      const standing = a.category === "points" ? boosts.get(a.trader) : undefined;
      if (!standing) return [];
      const check = referrerCheck({
        standing,
        friendTrades: new Map(standing.friends.map(f => [f.wallet, trades.get(f.wallet) ?? []])),
        owner,
        marketMakers,
      });
      return [
        [
          a.rank ?? "",
          a.trader,
          codeOf(a.trader),
          unboosted.get(a.trader) ?? 0,
          standing.boost.toFixed(4),
          wallets.get(a.trader)?.points ?? 0,
          check.friends,
          Math.round(standing.friendsVolumeUsd),
          check.friendFillUsd.toFixed(2),
          check.topMaker ?? "",
          check.topMakerShare.toFixed(3),
          check.inGroupShare.toFixed(3),
          standing.friends.map(f => f.wallet).join(" "),
        ],
      ];
    });
    return csv(
      [
        "Points_Rank",
        "Wallet",
        "Code",
        "Points",
        "Boost",
        "Boosted_Points",
        "Friends",
        "Friends_Volume_USD",
        "Friends_Book_Fill_USD",
        "Top_Maker_Not_Market_Maker",
        "Top_Maker_Share_Of_Friend_Fills",
        "Referrer_Or_Friend_As_Maker_Share",
        "Friend_Wallets",
      ].join(","),
      lines,
    );
  };

  /**
   * Every winner's review (points, P/L and both clubs): where its P/L came from, and who its Predict trades were
   * against. Taking your own linked wallet's resting orders (trading against yourself) shows as Own_Wallets_As_Maker_Share.
   */
  const winnerChecksCsv = (): string => {
    const prizes = new Map<string, string[]>();
    for (const a of result.awards)
      prizes.set(a.trader, [...(prizes.get(a.trader) ?? []), a.rank ? `${a.category}#${a.rank}` : a.category]);
    return csv(
      [
        "Wallet",
        "Prizes",
        "PnL_USD",
        "Swap_PnL_USD",
        "Predict_PnL_USD",
        "Predict_Fill_USD",
        "Top_Maker_Not_Market_Maker",
        "Top_Maker_Share_Of_Fills",
        "Own_Wallets_As_Maker_Share",
      ].join(","),
      [...prizes].map(([trader, won]) => {
        const check = pnlCheck({ trader, positions, owner, marketMakers });
        return [
          trader,
          won.join(" "),
          (wallets.get(trader)?.pnlUsd ?? 0).toFixed(2),
          check.swapPnlUsd.toFixed(2),
          check.bookPnlUsd.toFixed(2),
          check.bookFillUsd.toFixed(2),
          check.topMaker ?? "",
          check.topMakerShare.toFixed(3),
          check.selfMakerShare.toFixed(3),
        ];
      }),
    );
  };

  const out = opt("out");
  if (out) {
    mkdirSync(out, { recursive: true });
    const pointsRank = new Map(result.standings.points.map(s => [s.trader, s.rank]));
    const pnlRank = new Map(result.standings.pnl.map(s => [s.trader, s.rank]));
    writeFileSync(
      join(out, "rows.csv"),
      csv(
        "Wallet,Points,Boost,Boosted_Points,Points_Rank,PnL_USD,PnL_Rank,Ticked,Streak,Pending",
        [...wallets]
          .sort((a, b) => b[1].points - a[1].points || (a[0] < b[0] ? -1 : 1))
          .map(([w, r]) => [
            w,
            unboosted.get(w) ?? 0,
            boostOf(w).toFixed(4),
            r.points,
            pointsRank.get(w) ?? "",
            r.pnlUsd.toFixed(2),
            pnlRank.get(w) ?? "",
            r.ticked,
            r.streak,
            pnl.get(w)?.pending ?? 0,
          ]),
      ),
    );
    writeFileSync(
      join(out, "referrals.csv"),
      csv(
        "Referrer,Code,Friends,Friends_Volume_USD,Boost",
        [...boosts.values()]
          .sort((a, b) => b.friendsVolumeUsd - a.friendsVolumeUsd || (a.referrer < b.referrer ? -1 : 1))
          .map(s => [
            s.referrer,
            codeOf(s.referrer),
            s.friends.length,
            Math.round(s.friendsVolumeUsd),
            s.boost.toFixed(4),
          ]),
      ),
    );
    writeFileSync(
      join(out, "self-referrals.csv"),
      csv(
        "Referrer,Friend,Linked_Group,Friend_Volume_USD,Would_Boost,Disqualified",
        selfRefs.map(r => [
          r.referrer,
          r.friend,
          owner(r.referrer),
          r.volumeUsd.toFixed(2),
          r.wouldBoost ? "yes" : "no",
          r.disqualifies ? "yes" : "no",
        ]),
      ),
    );
    writeFileSync(join(out, "checks.csv"), checksCsv());
    writeFileSync(join(out, "winner-checks.csv"), winnerChecksCsv());
    writeFileSync(
      join(out, "linked-winners.csv"),
      csv(
        "Linked_Group,Wallet,Category,Rank,USD",
        linkedWinners(result.awards, owner).map(({ group, award: a }) => [
          group,
          a.trader,
          a.category,
          a.rank ?? "",
          a.usd.toFixed(2),
        ]),
      ),
    );
  }

  // A trade that can't be valued counts as $0 and could change the P/L board, so a final calc never writes payout
  // files while any remain; --allow-pending is the explicit way out when one can never be valued.
  if (final && pending > 0 && !flag("allow-pending")) {
    throw new Error(
      `${pending} trade(s) pending: no awards written. Check rows.csv and the RPC, then re-run; if they can never be valued, re-run with --allow-pending to count them as $0.`,
    );
  }
  if (!out) return;
  writeFileSync(join(out, "awards.csv"), awardsCsv(result.awards));
  const payouts = Object.fromEntries([...payoutsByTrader(result.awards)].map(([k, v]) => [k, Number(v.toFixed(2))]));
  const summary = {
    quest: config.id,
    final,
    scoredTo: endTs,
    endBlock: endBlock.toString(),
    bookEndBlock: bookEndBlock.toString(),
    pending,
    unallocatedUsd: result.unallocatedUsd,
    clubs: {
      playbook: {
        members: result.clubs.playbook.length,
        usdEach: prizeOf("playbook-club", result.clubs.playbook[0] ?? "") ?? 0,
      },
      streak: {
        members: result.clubs.streak.length,
        usdEach: prizeOf("streak-club", result.clubs.streak[0] ?? "") ?? 0,
      },
    },
    payouts,
  };
  writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
  console.log(
    `\nWrote rows.csv, referrals.csv, self-referrals.csv, checks.csv, winner-checks.csv, linked-winners.csv, awards.csv, summary.json to ${out}`,
  );
}

main().catch(e => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
