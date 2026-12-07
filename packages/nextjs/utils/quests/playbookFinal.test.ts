/**
 * Run: pnpm test:quests
 */
import {
  PLAYBOOK_CATEGORIES,
  type PlaybookAward,
  type PlaybookExclusions,
  type PlaybookWalletResult,
  allocatePlaybookPrizes,
  linkedOwner,
  linkedWinners,
  placePrizes,
  pnlCheck,
  referrerCheck,
  resolvePlaybookReferrals,
} from "./playbookFinal";
import { PLAYBOOK_QUEST, boostedPoints, pnlPrizeUsd, pointsPrizeUsd, totalPotUsd } from "./playbookQuest";
import type { ReferralTrade } from "./playbookReferrals";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};
const near = (name: string, got: number, want: number, tol = 1e-6) => {
  const ok = Math.abs(got - want) <= tol;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${got}, want ${want}`);
};

const config = PLAYBOOK_QUEST;
const { clubs } = config.prizes;
const ALL_TASKS = config.tasks.length;
const w = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const wallet = (points: number, over: Partial<PlaybookWalletResult> = {}): PlaybookWalletResult => ({
  points,
  pnlUsd: 0,
  ticked: 1,
  streak: 0,
  ...over,
});
const of = (awards: PlaybookAward[], category: PlaybookAward["category"]) =>
  awards.filter(a => a.category === category).map(a => [a.trader, a.rank, a.usd]);
const run = (wallets: [string, PlaybookWalletResult][], exclusions?: PlaybookExclusions) =>
  allocatePlaybookPrizes(config, { wallets: new Map(wallets), exclusions });
const sum = (awards: PlaybookAward[]) => awards.reduce((s, a) => s + a.usd, 0);
const cents = (usd: number) => Math.floor(usd * 100 + 1e-6) / 100;

// ── The categories: points, P/L and two clubs; no referral board, no raffle ──
eq("categories", PLAYBOOK_CATEGORIES, ["points", "pnl", "playbook-club", "streak-club"]);
eq("points by place", placePrizes(config.prizes.points), [150, 100, 75, 50, 25]);
eq("P/L by place", placePrizes(config.prizes.pnl), [150, 100, 50]);

// ── Points board ──
{
  const r = run([1, 2, 3, 4, 5, 6, 7].map(i => [w(i), wallet(1_000 * (10 - i))]));
  eq(
    "top 5 by points take their places; 6th and 7th nothing",
    of(r.awards, "points"),
    [1, 2, 3, 4, 5].map(i => [w(i), i, pointsPrizeUsd(config, i)]),
  );
  eq(
    "standings rank every eligible wallet",
    r.standings.points.map(s => s.rank),
    [1, 2, 3, 4, 5, 6, 7],
  );
}
{
  // 1st and 2nd tie, then a three-way tie over places 4, 5 and 6 (only two of them pay).
  const r = run([
    [w(1), wallet(5_000)],
    [w(2), wallet(5_000)],
    [w(3), wallet(4_000)],
    [w(4), wallet(3_000)],
    [w(5), wallet(3_000)],
    [w(6), wallet(3_000)],
  ]);
  const top = (pointsPrizeUsd(config, 1) + pointsPrizeUsd(config, 2)) / 2;
  const fourth = cents((pointsPrizeUsd(config, 4) + pointsPrizeUsd(config, 5)) / 3);
  eq("a tie for 1st shares 1st and 2nd; the next wallet is 3rd", of(r.awards, "points"), [
    [w(1), 1, top],
    [w(2), 1, top],
    [w(3), 3, pointsPrizeUsd(config, 3)],
    [w(4), 4, fourth],
    [w(5), 4, fourth],
    [w(6), 4, fourth],
  ]);
  near("awards + unallocated = the whole pot", sum(r.awards) + r.unallocatedUsd, totalPotUsd(config));
}
{
  // A three-way tie for 3rd shares 75 + 50 + 25 = $150, $50 each.
  const r = run([
    [w(1), wallet(9_000)],
    [w(2), wallet(8_000)],
    [w(3), wallet(7_000)],
    [w(4), wallet(7_000)],
    [w(5), wallet(7_000)],
  ]);
  eq(
    "a three-way tie for 3rd splits places 3 to 5",
    of(r.awards, "points").slice(2),
    [3, 4, 5].map(i => [w(i), 3, 50]),
  );
}
{
  // The board ranks points with the boost: 1,000 doubled beats 1,200 unboosted.
  const r = run([
    [w(1), wallet(boostedPoints(1_200, 1))],
    [w(2), wallet(boostedPoints(1_000, 2))],
  ]);
  eq(
    "the boost decides the order",
    r.standings.points.map(s => [s.trader, s.value]),
    [
      [w(2), 2_000],
      [w(1), 1_200],
    ],
  );
}
{
  const r = run(
    [
      [w(1), wallet(9_000)],
      [w(2), wallet(8_000)],
      [w(3), wallet(7_000)],
    ],
    { all: new Set([w(1)]) },
  );
  eq("an excluded wallet drops out and passes its place down", of(r.awards, "points"), [
    [w(2), 1, pointsPrizeUsd(config, 1)],
    [w(3), 2, pointsPrizeUsd(config, 2)],
  ]);
  eq(
    "and isn't on the standings",
    r.standings.points.map(s => s.trader),
    [w(2), w(3)],
  );
}
{
  const r = run([
    [w(1), wallet(500)],
    [w(2), wallet(0, { ticked: ALL_TASKS })],
  ]);
  eq("a zero-point wallet never places, even with places left", of(r.awards, "points"), [
    [w(1), 1, pointsPrizeUsd(config, 1)],
  ]);
  eq("but a club still counts its quests", of(r.awards, "playbook-club"), [[w(2), null, clubs.playbook.usdEach]]);
}

// ── P/L board ──
{
  const r = run([
    [w(1), wallet(100, { pnlUsd: 420.5 })],
    [w(2), wallet(100, { pnlUsd: 900 })],
    [w(3), wallet(100, { pnlUsd: -50 })],
    [w(4), wallet(100, { pnlUsd: 0 })],
  ]);
  eq("the top P/L wallets win; a loss or break-even never places, even with places left", of(r.awards, "pnl"), [
    [w(2), 1, pnlPrizeUsd(config, 1)],
    [w(1), 2, pnlPrizeUsd(config, 2)],
  ]);
  eq(
    "P/L standings hold only wallets in profit",
    r.standings.pnl.map(s => [s.trader, s.value]),
    [
      [w(2), 900],
      [w(1), 420.5],
    ],
  );
}
{
  // Tied to the cent: 2nd and 3rd share $100 + $50.
  const r = run([
    [w(1), wallet(10, { pnlUsd: 1_000 })],
    [w(2), wallet(10, { pnlUsd: 250.004 })],
    [w(3), wallet(10, { pnlUsd: 249.996 })],
    [w(4), wallet(10, { pnlUsd: 100 })],
  ]);
  eq("a P/L tie (to the cent) shares its places", of(r.awards, "pnl"), [
    [w(1), 1, 150],
    [w(2), 2, 75],
    [w(3), 2, 75],
  ]);
}
{
  const r = run(
    [
      [w(1), wallet(9_000, { pnlUsd: 500 })],
      [w(2), wallet(8_000, { pnlUsd: 400 })],
    ],
    { byCategory: { pnl: new Set([w(1)]) } },
  );
  eq("a P/L exclusion passes the place down", of(r.awards, "pnl"), [[w(2), 1, pnlPrizeUsd(config, 1)]]);
  eq("and keeps the wallet's points prize", of(r.awards, "points")[0], [w(1), 1, pointsPrizeUsd(config, 1)]);
}
{
  const r = run([[w(1), wallet(9_000, { pnlUsd: 500, ticked: ALL_TASKS, streak: clubs.streak.minStreakDays })]]);
  eq(
    "one wallet can win every category",
    r.awards.map(a => [a.category, a.usd]),
    [
      ["points", pointsPrizeUsd(config, 1)],
      ["pnl", pnlPrizeUsd(config, 1)],
      ["playbook-club", clubs.playbook.usdEach],
      ["streak-club", clubs.streak.usdEach],
    ],
  );
}

// ── Clubs ──
{
  const members = (n: number, over: Partial<PlaybookWalletResult>) =>
    Array.from({ length: n }, (_, i) => [w(i + 1), wallet(100, over)] as [string, PlaybookWalletResult]);
  const r = run(members(3, { ticked: ALL_TASKS }));
  eq(
    "under the ceiling, each member gets the full amount",
    of(r.awards, "playbook-club").map(a => a[2]),
    Array(3).fill(clubs.playbook.usdEach),
  );
  const full = Math.floor(clubs.playbook.ceilingUsd / clubs.playbook.usdEach);
  eq(
    "six members still get $25 each",
    run(members(full, { ticked: ALL_TASKS }))
      .awards.filter(a => a.category === "playbook-club")
      .every(a => a.usd === clubs.playbook.usdEach),
    true,
  );
  const many = full + 1;
  const r2 = run(members(many, { ticked: ALL_TASKS, streak: clubs.streak.minStreakDays }));
  const each = cents(clubs.playbook.ceilingUsd / many);
  eq(
    `over it (${many} members), the ceiling is shared`,
    of(r2.awards, "playbook-club").map(a => a[2]),
    Array(many).fill(each),
  );
  eq(
    "never more than either ceiling",
    [
      sum(r2.awards.filter(a => a.category === "playbook-club")) <= clubs.playbook.ceilingUsd,
      sum(r2.awards.filter(a => a.category === "streak-club")) <= clubs.streak.ceilingUsd,
    ],
    [true, true],
  );
}
{
  const min = clubs.streak.minStreakDays;
  const r = run(
    [
      [w(1), wallet(100, { streak: min })],
      [w(2), wallet(100, { streak: min - 1 })],
      [w(3), wallet(100, { streak: min, ticked: ALL_TASKS - 1 })],
      [w(4), wallet(100, { streak: min })],
    ],
    { byCategory: { "streak-club": new Set([w(4)]) } },
  );
  eq("the streak club: a prediction every day, excluded members out", of(r.awards, "streak-club"), [
    [w(1), null, clubs.streak.usdEach],
    [w(3), null, clubs.streak.usdEach],
  ]);
  eq("one quest short is no playbook club", of(r.awards, "playbook-club"), []);
  eq(
    "a category exclusion keeps the wallet's other prizes",
    of(r.awards, "points")
      .map(a => a[0])
      .includes(w(4)),
    true,
  );
}

// ── The whole pot ──
{
  const wallets: [string, PlaybookWalletResult][] = Array.from({ length: 40 }, (_, i) => [
    w(i + 1),
    wallet(10_000 - (i % 7) * 1_000, {
      pnlUsd: ((i * 37) % 11) * 100 - 400,
      ticked: i % 3 === 0 ? ALL_TASKS : 2,
      streak: i % 4 === 0 ? clubs.streak.minStreakDays : 3,
    }),
  ]);
  const r = run(wallets);
  near("awards + unallocated = the whole pot", sum(r.awards) + r.unallocatedUsd, totalPotUsd(config));
  eq(
    "every award in whole cents",
    r.awards.every(a => Math.abs(a.usd * 100 - Math.round(a.usd * 100)) < 1e-6),
    true,
  );
  eq(
    "only the four categories pay",
    [...new Set(r.awards.map(a => a.category))],
    ["points", "pnl", "playbook-club", "streak-club"],
  );
  near("nobody: the whole pot is unallocated", run([]).unallocatedUsd, totalPotUsd(config));
}

// ── Winners' review ──
{
  const R = w(500);
  const [F1, F2, F3] = [w(501), w(502), w(503)];
  const SOCK = w(600);
  const MM = w(700);
  const fills = (list: [string, number][]): ReferralTrade => ({
    id: "b",
    task: "daily",
    notionalUsd: list.reduce((s, [, n]) => s + n, 0),
    openedAt: 0,
    daysHeld: 1,
    open: false,
    group: "book:x",
    side: 0,
    openingFills: list.map(([maker, notionalUsd]) => ({ maker, notionalUsd })),
  });
  const check = referrerCheck({
    standing: {
      referrer: R,
      friends: [
        { wallet: F1, volumeUsd: 8_000 },
        { wallet: F2, volumeUsd: 2_000 },
        { wallet: F3, volumeUsd: 999 },
      ],
    },
    friendTrades: new Map([
      [
        F1,
        [
          fills([
            [SOCK, 6_000],
            [MM, 2_000],
          ]),
        ],
      ],
      [
        F2,
        [
          fills([
            [F1, 1_000],
            [SOCK, 1_000],
          ]),
        ],
      ],
    ]),
    owner: a => a,
    marketMakers: new Set([MM]),
  });
  eq("review: the top outside maker and its share", [check.topMaker, check.topMakerShare], [SOCK, 7_000 / 10_000]);
  eq("review: fills between the referrer's own group", check.inGroupShare, 1_000 / 10_000);
  const linkedSock = referrerCheck({
    standing: { referrer: R, friends: [{ wallet: F1, volumeUsd: 8_000 }] },
    friendTrades: new Map([
      [
        F1,
        [
          fills([
            [SOCK, 6_000],
            [MM, 2_000],
          ]),
        ],
      ],
    ]),
    owner: a => (a === SOCK ? R : a),
    marketMakers: new Set([MM]),
  });
  eq("review: a maker linked to the referrer is inside the group", linkedSock.inGroupShare, 6_000 / 8_000);
}

// ── P/L winners' review ──
{
  const WIN = w(800);
  const ALT = w(801); // the winner's second wallet, resting the orders it took
  const MM = w(700);
  const position = (
    trader: string,
    source: "swap" | "book",
    pnlUsd: number | null,
    fills: [string, number][] = [],
  ) => ({
    trader,
    source,
    pnlUsd,
    openingFills: fills.map(([maker, notionalUsd]) => ({ maker, notionalUsd })),
  });
  const positions = [
    position(WIN, "swap", 40),
    position(WIN, "book", 300, [
      [ALT, 9_000],
      [MM, 1_000],
    ]),
    position(WIN, "book", null, [[MM, 500]]),
    position(ALT, "swap", -5),
    position(w(802), "book", 999, [[MM, 1_000]]),
  ];
  const check = pnlCheck({ trader: WIN, positions, owner: a => a, marketMakers: new Set([MM]) });
  eq(
    "P/L review: swap and Predict P/L, fills, and the outside maker behind most of them",
    [check.swapPnlUsd, check.bookPnlUsd, check.bookFillUsd, check.topMaker, check.selfMakerShare],
    [40, 300, 10_500, ALT, 0],
  );
  near("P/L review: that maker's share", check.topMakerShare, 9_000 / 10_500);
  // Linked wallets are never combined: the second wallet's P/L stays its own, but trading against it shows.
  const linked = pnlCheck({
    trader: WIN,
    positions,
    owner: a => (a === ALT ? WIN : a),
    marketMakers: new Set([MM]),
  });
  eq(
    "P/L review: a linked wallet's P/L never adds in",
    [linked.swapPnlUsd, linked.bookPnlUsd, linked.bookFillUsd],
    [40, 300, 10_500],
  );
  near("P/L review: fills against your own linked wallet show", linked.selfMakerShare, 9_000 / 10_500);
}

// ── Linked wallets: detection only, never combined ──
{
  const [A, A2, B, C] = [w(900), w(901), w(902), w(903)]; // A and A2: one person's two wallets
  const owner = linkedOwner([[A.toUpperCase().replace("0X", "0x"), A2]]);
  eq(
    "linked: a group's wallets share its first wallet; others are their own",
    [owner(A), owner(A2), owner(B)],
    [A, A, B],
  );
  let threw = false;
  try {
    linkedOwner([
      [A, A2],
      [B, A2],
    ]);
  } catch {
    threw = true;
  }
  eq("linked: a wallet in two groups is refused", threw, true);
  let threwFirst = false;
  try {
    linkedOwner([
      [A, A2],
      [A, B],
    ]);
  } catch {
    threwFirst = true;
  }
  eq("linked: a wallet first in two groups is refused too", threwFirst, true);

  // Two linked wallets rank as two wallets: 5,000 points each never become one wallet's 10,000.
  const result = run([
    [A, wallet(5_000, { ticked: ALL_TASKS })],
    [A2, wallet(5_000, { ticked: ALL_TASKS })],
    [B, wallet(9_000)],
    [C, wallet(100)],
  ]);
  eq(
    "linked wallets are scored separately",
    result.standings.points.map(s => [s.trader, s.value]),
    [
      [B, 9_000],
      [A, 5_000],
      [A2, 5_000],
      [C, 100],
    ],
  );
  eq(
    "linked winners: every award of a group with two winning wallets, for the review",
    linkedWinners(result.awards, owner).map(({ group, award }) => [group, award.trader, award.category]),
    [
      [A, A, "points"],
      [A, A2, "points"],
      [A, A, "playbook-club"],
      [A, A2, "playbook-club"],
    ],
  );
  eq(
    "linked winners: a group with one winning wallet isn't listed",
    linkedWinners(
      run([
        [A, wallet(5_000)],
        [B, wallet(1)],
      ]).awards,
      owner,
    ),
    [],
  );
}

// ── The calc's referral step: self-referrals disqualify, and never cost an uninvolved inviter its boost ──
{
  const [Q, R, R2, G, T, D, X] = [w(950), w(951), w(952), w(953), w(954), w(955), w(956)];
  const linked = linkedOwner([[R, R2]]); // R and R2: one person
  const bind = (referrer: string, friend: string) => ({ referrer, friend });
  const resolve = (
    bindings: { referrer: string; friend: string }[],
    volume: Record<string, number>,
    listed: Parameters<typeof resolvePlaybookReferrals>[1]["listed"] = {},
  ) => resolvePlaybookReferrals(config, { bindings, volume: new Map(Object.entries(volume)), owner: linked, listed });

  // Q invited R; R invited its own R2, which traded. R and R2 are out; Q keeps the boost R's trading earned it.
  const chain = resolve([bind(Q, R), bind(R, R2), bind(R, G)], { [R]: 500, [R2]: 60, [G]: 300 });
  eq("self-referral: both wallets disqualified, even under $100", [...chain.disqualified].sort(), [R, R2].sort());
  eq(
    "self-referral: both out of every prize",
    [chain.exclusions.all?.has(R), chain.exclusions.all?.has(R2)],
    [true, true],
  );
  eq("an uninvolved inviter keeps the boost from a disqualified friend", chain.boosts.get(Q)?.boost, 2);
  eq("a disqualified referrer has no boost, even from a real friend", chain.boosts.has(R), false);
  eq(
    "self-referrals.csv rows",
    chain.selfReferrals.map(r => [r.referrer, r.friend, r.wouldBoost, r.disqualifies]),
    [[R, R2, false, true]],
  );

  // A self-referred wallet that never traded during the quest is listed for the review, not disqualified.
  const dormant = resolve([bind(R, R2), bind(R, G)], { [R]: 500, [G]: 300 });
  eq(
    "a dormant self-referral is listed, not disqualified",
    [dormant.selfReferrals.map(r => r.disqualifies), dormant.disqualified.size, dormant.boosts.get(R)?.boost],
    [[false], 0, 2],
  );

  // Listed exclusions: `disqualified` still counts as an inviter's friend; `all` (team, market maker) doesn't.
  const listed = resolve(
    [bind(Q, D), bind(X, T)],
    { [D]: 200, [T]: 200 },
    { disqualified: new Set([D]), all: new Set([T]) },
  );
  eq(
    "listed: a disqualified friend still counts; a team friend doesn't",
    [listed.boosts.get(Q)?.boost, listed.boosts.has(X), listed.exclusions.all?.has(D), listed.exclusions.all?.has(T)],
    [2, false, true, true],
  );
  const run2 = allocatePlaybookPrizes(config, {
    wallets: new Map([
      [R, wallet(9_000, { pnlUsd: 50, ticked: ALL_TASKS, streak: 7 })],
      [Q, wallet(4_000)],
    ]),
    exclusions: chain.exclusions,
  });
  eq("a self-referrer wins nothing", run2.awards.filter(a => a.trader === R).length, 0);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nAll final-calc tests passed");
