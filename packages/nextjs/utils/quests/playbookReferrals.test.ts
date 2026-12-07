/**
 * Run: pnpm test:quests
 */
import { PLAYBOOK_QUEST, boostFor } from "./playbookQuest";
import { type ReferralBinding, scoreReferrals, selfReferrals } from "./playbookReferrals";
import { MARKET_WHITELIST, marketPairKey } from "~~/market_whitelist";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const config = PLAYBOOK_QUEST;
const R = "0x00000000000000000000000000000000000000aa"; // referrer
const R2 = "0x00000000000000000000000000000000000000bb";
const F = (i: number) => `0x00000000000000000000000000000000000000${(0xf0 + i).toString(16)}`;

const bind = (friend: string, over: Partial<ReferralBinding> = {}): ReferralBinding => ({
  friend,
  referrer: R,
  ...over,
});
const score = (
  bindings: ReferralBinding[],
  volume: Record<string, number>,
  extra: { owner?: (w: string) => string; excluded?: Set<string> } = {},
) => scoreReferrals(config, { bindings, volume: new Map(Object.entries(volume)), ...extra });

// ── One boost, once a friend has traded $100 ──
{
  const s = score([bind(F(1)), bind(F(2)), bind(F(3))], { [F(1)]: 300, [F(2)]: 150, [F(3)]: 100 }).get(R);
  eq("three friends who traded: still one boost (2×)", [s?.friends.length, s?.friendsVolumeUsd, s?.boost], [3, 550, 2]);
  eq(
    "friends, most volume first",
    s?.friends.map(f => f.wallet),
    [F(1), F(2), F(3)],
  );
}
{
  const s = score([bind(F(1)), bind(F(2))], { [F(1)]: 5_000 }).get(R);
  eq("a friend who never traded isn't counted", [s?.friends.length, s?.friendsVolumeUsd], [1, 5_000]);
}
eq("no friend traded: no boost entry", score([bind(F(1))], {}).has(R), false);
// The one minimum: a friend counts once they've traded $100 in total during the quest.
{
  const s = score([bind(F(1)), bind(F(2)), bind(F(3))], { [F(1)]: 100, [F(2)]: 99.99, [F(3)]: 60 }).get(R);
  eq(
    "a friend counts from $100 traded; one under it doesn't, nor their volume",
    [s?.friends.map(f => f.wallet), s?.friendsVolumeUsd],
    [[F(1)], 100],
  );
  eq("no friend at $100: no boost entry", score([bind(F(1))], { [F(1)]: 99 }).has(R), false);
  // $32.12 + $33.33 + $34.55 is $100, but 99.99999999999999 in floating point: it still counts.
  eq("the float sum really is under 100", 32.12 + 33.33 + 34.55 < 100, true);
  eq(
    "$100 summed with float rounding still counts",
    score([bind(F(1))], { [F(1)]: 32.12 + 33.33 + 34.55 }).get(R)?.boost,
    2,
  );
}
eq("one friend at $100 gives the boost", score([bind(F(1))], { [F(1)]: 100 }).get(R)?.boost, 2);
eq("more volume adds nothing", score([bind(F(1))], { [F(1)]: 250_000 }).get(R)?.boost, 2);
// Every wallet that ever joined with the link counts, however long ago: no cutoff.
eq("an old referral counts like a new one", score([bind(F(1))], { [F(1)]: 5_000 }).get(R)?.boost, boostFor(config, 1));
eq(
  "each referrer is boosted by their own friends",
  [...score([bind(F(1)), bind(F(2), { referrer: R2 })], { [F(1)]: 10_000, [F(2)]: 50_000 })].map(([r, s]) => [
    r,
    s.boost,
  ]),
  [
    [R, 2],
    [R2, 2],
  ],
);

// ── Every wallet on its own: linked wallets are never combined ──
{
  const pair = (w: string) => (w === F(2) ? F(1) : w); // F(1) and F(2): one person's two wallets
  eq(
    "two linked friend wallets are two friends, each on its own volume",
    score([bind(F(1)), bind(F(2))], { [F(1)]: 60, [F(2)]: 60 }, { owner: pair }).has(R),
    false,
  );
  const both = score([bind(F(1)), bind(F(2))], { [F(1)]: 150, [F(2)]: 100 }, { owner: pair }).get(R);
  eq(
    "linked friend wallets that each traded $100 count separately",
    [both?.friends.map(f => f.wallet), both?.friendsVolumeUsd],
    [[F(1), F(2)], 250],
  );
  const referrers = score(
    [bind(F(1)), bind(F(2), { referrer: R2 })],
    { [F(1)]: 5_000, [F(2)]: 50 },
    { owner: w => (w === R2 ? R : w) },
  );
  eq(
    "a person's two referrer wallets are boosted separately, each by its own friends",
    [...referrers].map(([r, s]) => [r, s.boost]),
    [[R, 2]],
  );
  const twice = score([bind(F(1)), bind(F(1).toUpperCase().replace("0X", "0x"))], { [F(1)]: 5_000 }).get(R);
  eq("a wallet bound twice counts once", twice?.friendsVolumeUsd, 5_000);
  eq(
    "an excluded referrer has no boost",
    score([bind(F(1))], { [F(1)]: 5_000 }, { excluded: new Set([R]) }).has(R),
    false,
  );
  eq(
    "an excluded friend doesn't count",
    score([bind(F(1)), bind(F(2))], { [F(1)]: 5_000, [F(2)]: 5_000 }, { excluded: new Set([F(2)]) }).get(R)
      ?.friendsVolumeUsd,
    5_000,
  );
}

// ── Self-referrals: never a friend; one that would have boosted disqualifies ──
{
  const linkedToR = (w: string) => (w === F(1) || w === F(3) ? R : w); // F(1) and F(3) are R's own wallets
  eq(
    "a friend linked to the referrer isn't a friend",
    score([bind(F(1))], { [F(1)]: 5_000 }, { owner: linkedToR }).has(R),
    false,
  );
  eq("a wallet that referred itself isn't its own friend", score([bind(R)], { [R]: 5_000 }).has(R), false);
  const bindings = [bind(F(1)), bind(F(2)), bind(F(3)), bind(R2, { referrer: R2 })];
  const volume = new Map(Object.entries({ [F(1)]: 100, [F(2)]: 5_000, [F(3)]: 99, [R2]: 400 }));
  eq(
    "self-referrals: linked or the same wallet; wouldBoost from the friend's $100",
    selfReferrals(config, { bindings, volume, owner: linkedToR }).map(r => [
      r.referrer,
      r.friend,
      r.volumeUsd,
      r.wouldBoost,
    ]),
    [
      [R, F(1), 100, true],
      [R, F(3), 99, false],
      [R2, R2, 400, true],
    ],
  );
  eq(
    "an outside friend is not a self-referral",
    selfReferrals(config, { bindings: [bind(F(2))], volume, owner: linkedToR }),
    [],
  );
  eq(
    "the outside friend still boosts (the calc disqualifies the referrer separately)",
    score(bindings.slice(0, 3), Object.fromEntries(volume), { owner: linkedToR })
      .get(R)
      ?.friends.map(f => f.wallet),
    [F(2)],
  );
}

// ── Market pairs: a market's two sides share a key, other rates and terms don't ──
{
  const ids = MARKET_WHITELIST[1];
  eq(
    "pair keys",
    [
      marketPairKey(1, ids[0]),
      marketPairKey(1, ids[1].toUpperCase()),
      marketPairKey(1, ids[2]),
      marketPairKey(1, "0x00"),
    ],
    [ids[0].toLowerCase(), ids[0].toLowerCase(), ids[2].toLowerCase(), undefined],
  );
}

if (failures > 0) {
  console.error(`\n${failures} referral test(s) failed`);
  process.exit(1);
}
console.log("\nAll referral tests passed");
