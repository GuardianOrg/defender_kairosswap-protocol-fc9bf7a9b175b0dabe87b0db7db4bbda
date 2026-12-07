/**
 * Run: pnpm test:krystals
 */
import { type LeaderboardPricing, type LeaderboardSwap, SECONDS_PER_DAY, scorePoints } from "../leaderboard";
import { buildSeason0, pointsToKrystals, swapsAsOf } from "./season0";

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

const DAY = SECONDS_PER_DAY;
const T0 = 1_760_000_000;
const CUTOFF = T0 + 10 * DAY;
const USDC = "0xusdc";
const ALICE = "0x00000000000000000000000000000000000a11ce";
const BOB = "0x0000000000000000000000000000000000000b0b";
const TEAM = "0x0000000000000000000000000000000000007ea3";
const SAFE = "0x0000000000000000000000000000000000005afe";
const SAFE_ON_BASE = "0x000000000000000000000000000000000000ba5e";

const pricing: LeaderboardPricing = { decimals: t => ({ [USDC]: 6 })[t], usdPrice: () => 1 };

const swap = (over: Partial<LeaderboardSwap>): LeaderboardSwap => ({
  trader: ALICE,
  token: USDC,
  notionalAmount: "0",
  buyerCollateral: "1000000000", // $1,000
  entryTimestamp: T0,
  swapTerm: 30 * DAY,
  status: "open",
  closedTimestamp: null,
  ...over,
});

// ── pointsToKrystals: exact, floored to six decimals ────────────────────────────────────────────
eq("whole points", pointsToKrystals(1234), 1234n * 10n ** 18n);
eq("six decimals kept", pointsToKrystals(1.2345678), 1_234_567n * 10n ** 12n);
eq("zero", pointsToKrystals(0), 0n);
throws("negative", () => pointsToKrystals(-1), "Invalid");
throws("NaN", () => pointsToKrystals(Number.NaN), "Invalid");
throws("too large for an exact conversion", () => pointsToKrystals(1e10), "too large");

// ── swapsAsOf: the book as it stood at the cutoff ───────────────────────────────────────────────
{
  const rows = [
    swap({ entryTimestamp: CUTOFF }), // opened at the cutoff: out
    swap({ entryTimestamp: CUTOFF + DAY }), // opened after: out
    swap({ status: "expired", closedTimestamp: CUTOFF + DAY }), // closed after: back to open
    swap({ status: "earlyExit", closedTimestamp: T0 + 2 * DAY }), // closed before: as is
    swap({ status: "liquidated", closedTimestamp: CUTOFF }), // closed exactly at the cutoff: as is
    swap({ status: "expired", closedTimestamp: null }), // closed with no time: open
  ];
  const asOf = swapsAsOf(rows, CUTOFF);
  eq("only swaps opened before the cutoff", asOf.length, 4);
  eq(
    "statuses at the cutoff",
    asOf.map(s => [s.status, s.closedTimestamp]),
    [
      ["open", null],
      ["earlyExit", T0 + 2 * DAY],
      ["liquidated", CUTOFF],
      ["open", null],
    ],
  );
}

// ── buildSeason0: Points at the cutoff, matching the leaderboard formula ────────────────────────
{
  const rows = [
    // Alice: $1,000 for the 10 days to the cutoff (closed later) = 100,000 points.
    swap({ status: "expired", closedTimestamp: T0 + 30 * DAY }),
    // Alice: $500 for 2 days, then exited = 10,000 points.
    swap({ buyerCollateral: "500000000", status: "earlyExit", closedTimestamp: T0 + 2 * DAY }),
    // Alice: opened after the cutoff = nothing.
    swap({ entryTimestamp: CUTOFF + 1 }),
    // Bob: $200 for a 1d term that matured inside the window = 2,000 points.
    swap({ trader: BOB, buyerCollateral: "200000000", swapTerm: DAY }),
    // Team wallet: excluded.
    swap({ trader: TEAM, buyerCollateral: "9000000000" }),
    // A Safe on mainnet, credited to its Base recipient: $100 for 10 days = 10,000 points.
    swap({ trader: SAFE, buyerCollateral: "100000000" }),
  ];
  const s0 = buildSeason0(rows, pricing, {
    cutoffSec: CUTOFF,
    exclude: new Set([TEAM]),
    recipients: new Map([[SAFE, SAFE_ON_BASE]]),
  });
  eq(
    "accounts, most Krystals first",
    s0.accounts.map(a => [a.account, a.sources, a.points, a.krystals]),
    [
      [ALICE, [ALICE], 110_000, 110_000n * 10n ** 18n],
      [SAFE_ON_BASE, [SAFE], 10_000, 10_000n * 10n ** 18n],
      [BOB, [BOB], 2_000, 2_000n * 10n ** 18n],
    ],
  );
  eq("excluded wallets are recorded, not paid", s0.excluded, [{ trader: TEAM, points: 900_000 }]);
  eq("total is the sum of accounts", s0.totalKrystals, 122_000n * 10n ** 18n);

  // Parity: the same rows, scored by the leaderboard at the cutoff, give the same Points.
  const board = scorePoints(swapsAsOf(rows, CUTOFF), pricing, CUTOFF);
  eq(
    "Points equal the leaderboard Score at the cutoff",
    board.filter(e => e.trader !== TEAM).map(e => [e.trader, e.score]),
    [
      [ALICE, 110_000],
      [SAFE, 10_000],
      [BOB, 2_000],
    ],
  );
}

// ── Several wallets mapped to one recipient add up ──────────────────────────────────────────────
{
  const rows = [swap({ trader: ALICE }), swap({ trader: SAFE, buyerCollateral: "100000000" })];
  const s0 = buildSeason0(rows, pricing, { cutoffSec: CUTOFF, recipients: new Map([[SAFE, ALICE]]) });
  eq(
    "merged recipient",
    s0.accounts.map(a => [a.account, a.sources, a.krystals]),
    [[ALICE, [ALICE, SAFE].sort(), 110_000n * 10n ** 18n]],
  );
}

// ── Wallets with no Points are left out of the tree ─────────────────────────────────────────────
{
  const s0 = buildSeason0([swap({ entryTimestamp: CUTOFF })], pricing, { cutoffSec: CUTOFF });
  eq("no accounts", s0.accounts, []);
}

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall season 0 tests passed");
