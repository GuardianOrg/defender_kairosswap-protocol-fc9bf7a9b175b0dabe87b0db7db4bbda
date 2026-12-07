/**
 * Run: pnpm test:quest-prizes
 */
import { CATEGORY_ORDER } from "./competition";
import { leafHash, verifyProof } from "./krystals/merkle";
import {
  HORIZON_QUEST_PRIZES,
  PLAYBOOK_QUEST_PRIZES,
  PRIZE_LABELS,
  PRIZE_ORDER,
  buildQuestPrizes,
  isPlacedPrize,
  parseAwardsCsv,
} from "./questPrizes";
import { PLAYBOOK_CATEGORIES } from "./quests/playbookFinal";
import { PLAYBOOK_QUEST } from "./quests/playbookQuest";

let failures = 0;
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? `${x}n` : x));
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = show(got) === show(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${show(got)}, want ${show(want)}`);
};
const throws = (name: string, fn: () => unknown) => {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) failures++;
  console.log(`${threw ? "PASS" : "FAIL"} ${name}`);
};

const ALICE = "0x00000000000000000000000000000000000A11cE";
const BOB = "0x0000000000000000000000000000000000000b0b";
const CONTRACT = "0x00000000000000000000000000000000C0FFEE00";
const DEADLINE = 1_798_761_600;

const awards = parseAwardsCsv(
  ["Category,Rank,Trader,USD", `pnl,1,${ALICE},300.00`, `committed,1,${ALICE},250.00`, `raffle,,${BOB},25.00`].join(
    "\n",
  ),
);
eq("csv parsed, addresses lowercased, raffle unranked", awards[2], {
  category: "raffle",
  rank: null,
  trader: BOB.toLowerCase(),
  usd: 25,
});
throws("an unexpected header is refused", () => parseAwardsCsv("Trader,USD\n0xabc,1"));
throws("a zero award is refused", () => parseAwardsCsv(`Category,Rank,Trader,USD\npnl,1,${ALICE},0.00`));

const file = buildQuestPrizes(awards, { quest: "horizon", chainId: 1, contract: CONTRACT, claimDeadline: DEADLINE });
eq("one claim per winner, prizes summed, USDC units", file.claims[ALICE.toLowerCase()].cumulative, "550000000");
eq("bob's raffle prize", file.claims[BOB.toLowerCase()].cumulative, "25000000");
eq("total, as passed to setRoot", file.total, "575000000");
eq("each prize kept for the winner sheet", file.prizes[ALICE.toLowerCase()], [
  { category: "pnl", rank: 1, usd: 300 },
  { category: "committed", rank: 1, usd: 250 },
]);
eq(
  "alice's proof verifies against the root, under this contract and chain",
  verifyProof(
    file.root,
    leafHash({ chainId: 1, distributor: CONTRACT }, ALICE, 550_000_000n),
    file.claims[ALICE.toLowerCase()].proof,
  ),
  true,
);
eq(
  "the same leaf on another chain doesn't",
  verifyProof(
    file.root,
    leafHash({ chainId: 8453, distributor: CONTRACT }, ALICE, 550_000_000n),
    file.claims[ALICE.toLowerCase()].proof,
  ),
  false,
);

throws("an unknown category is refused", () => parseAwardsCsv(`Category,Rank,Trader,USD\nprize,1,${ALICE},1.00`));

// ── A second quest: the Playbook Quest's categories, through the same tree ──
const CAROL = "0x00000000000000000000000000000000000CA201";
const playbookAwards = parseAwardsCsv(
  [
    "Category,Rank,Trader,USD",
    `points,1,${ALICE},150.00`,
    `playbook-club,,${ALICE},18.75`,
    `streak-club,,${BOB},25.00`,
    `pnl,2,${CAROL},100.00`,
    `pnl,3,${BOB},50.00`,
  ].join("\n"),
);
eq(
  "playbook categories parse",
  playbookAwards.map(a => [a.category, a.rank]),
  [
    ["points", 1],
    ["playbook-club", null],
    ["streak-club", null],
    ["pnl", 2],
    ["pnl", 3],
  ],
);
const playbook = buildQuestPrizes(playbookAwards, {
  quest: PLAYBOOK_QUEST_PRIZES.quest,
  chainId: 1,
  contract: CONTRACT,
  claimDeadline: DEADLINE,
});
eq("playbook file is for the playbook quest", playbook.quest, "playbook");
eq("a board prize and a club share sum into one claim", playbook.claims[ALICE.toLowerCase()].cumulative, "168750000");
eq("a club and a P/L place sum too", playbook.claims[BOB.toLowerCase()].cumulative, "75000000");
eq("playbook total", playbook.total, "343750000");
eq(
  "carol's proof verifies",
  verifyProof(
    playbook.root,
    leafHash({ chainId: 1, distributor: CONTRACT }, CAROL, 100_000_000n),
    playbook.claims[CAROL.toLowerCase()].proof,
  ),
  true,
);
eq(
  "every category of both quests has a label and a place in the order",
  [...CATEGORY_ORDER, ...PLAYBOOK_CATEGORIES].every(c => Boolean(PRIZE_LABELS[c]) && PRIZE_ORDER.includes(c)),
  true,
);
eq(
  "Horizon's order is unchanged, the raffle last",
  PRIZE_ORDER.filter(c => c in { pnl: 1, committed: 1, holders: 1, loser: 1, raffle: 1 }),
  ["pnl", "committed", "holders", "loser", "raffle"],
);
eq("the playbook's order: P/L (shared with Horizon) once, then points and the clubs, the raffle last", PRIZE_ORDER, [
  "pnl",
  "committed",
  "holders",
  "loser",
  "points",
  "playbook-club",
  "streak-club",
  "raffle",
]);
eq(
  "the playbook's labels",
  PLAYBOOK_CATEGORIES.map(c => PRIZE_LABELS[c]),
  ["Points", "Top P/L", `All ${PLAYBOOK_QUEST.tasks.length} quests done`, "A 24h prediction every day"],
);
eq(
  "boards show a place; pools, clubs and draws don't",
  ["pnl", "committed", "loser", "points", "holders", "playbook-club", "streak-club", "raffle"].map(c =>
    isPlacedPrize(c as (typeof PRIZE_ORDER)[number]),
  ),
  [true, true, true, true, false, false, false, false],
);
eq("no referral or raffle prize in the playbook", PLAYBOOK_CATEGORIES.includes("raffle" as never), false);
eq(
  "the descriptors: Horizon's file and deployment as before, the Playbook Quest's own",
  [HORIZON_QUEST_PRIZES, PLAYBOOK_QUEST_PRIZES].map(d => [d.quest, d.prizesUrl, d.deploymentName]),
  [
    ["horizon", "/quests/horizon-prizes.json", "QuestPrizes"],
    ["playbook", "/quests/playbook-prizes.json", "PlaybookQuestPrizes"],
  ],
);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall quest prize tests passed");
