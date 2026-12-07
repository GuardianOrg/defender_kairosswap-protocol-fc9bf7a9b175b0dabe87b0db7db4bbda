/**
 * Run: pnpm test:trade
 */
import {
  NO_EARLY_EXIT_ACK,
  NO_EARLY_EXIT_LINE,
  UNKNOWN_RATE_OWNER,
  blockText,
  chainDisplayName,
  closeEarlyFigure,
  currencyPrefix,
  dayAndTime,
  earlyExitCutsLossLine,
  earlyExitExample,
  earlyExitFeeLine,
  endsEarlyFigure,
  endsFigure,
  endsMeta,
  endsProse,
  indefiniteArticle,
  isShortTerm,
  isTightLeverage,
  money,
  orderParts,
  orderPartsText,
  ownerAtStart,
  pointsText,
  rateOwnerFrom,
  rateShortName,
  rateVenueFrom,
  stampDate,
  termLabel,
  termListText,
  termRangeText,
  typedMoney,
  utcClock,
  weekdayDay,
} from "./labels";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};
const USDC = 10n ** 6n;
const pct = (x: number) => BigInt(Math.round(x * 10_000)) * 10n ** 12n;

// ── Dollar stablecoins read as dollars, any other token keeps its symbol ──
eq("USDC is dollars", currencyPrefix("USDC"), "$");
eq("usdt lower-case is dollars", currencyPrefix("usdt"), "$");
eq("WETH is not", currencyPrefix("WETH"), undefined);
eq("no symbol", currencyPrefix(undefined), undefined);

// ── money(): payoff.ts rounding, sign in front ──
eq("cost rounds up", money(100_005_001n, 6, "ceil", "USDC"), "$100.01");
eq("gain rounds down", money(90_889_999n, 6, "floor", "USDC", { signed: true }), "+$90.88");
eq("loss keeps its sign in front", money(-60n * USDC, 6, "floor", "USDC"), "−$60.00");
eq("whole units", money(42_984_123_456n, 6, "floor", "USDC", { dp: 0 }), "$42,984");
eq("other token: symbol after", money(15n * 10n ** 17n, 18, "floor", "WETH"), "1.50 WETH");
eq("zero", money(0n, 6, "ceil", "USDC"), "$0.00");

// ── typedMoney(): the typed amount as the sentence and the big number show it ──
eq("whole", typedMoney("100", "USDC"), "$100");
eq("thousands", typedMoney("1234567", "USDC"), "$1,234,567");
eq("one decimal pads to cents", typedMoney("99.5", "USDC"), "$99.50");
eq("trailing zeros trimmed", typedMoney("100.00", "USDC"), "$100");
eq("more than cents kept as typed", typedMoney("10.375", "USDC"), "$10.375");
eq("leading zeros dropped", typedMoney("007", "USDC"), "$7");
eq("zero", typedMoney("0", "USDC"), "$0");
eq("a trailing point", typedMoney("12.", "USDC"), "$12");
eq("other token", typedMoney("2.5", "WETH"), "2.50 WETH");

// ── pointsText(): never reads larger than it is ──
eq("positive", pointsText(pct(0.9)), "+0.90 pts");
eq("negative", pointsText(pct(-0.15)), "−0.15 pts");
eq("zero", pointsText(0n), "+0.00 pts");
eq("truncates toward zero (+)", pointsText(pct(0.999)), "+0.99 pts");
eq("truncates toward zero (−)", pointsText(pct(-0.999)), "−0.99 pts");
eq("whole points", pointsText(pct(12)), "+12.00 pts");

eq("rate short name", rateShortName("USDC"), "USDC rate");
eq("term label", termLabel(30 * 86_400), "30 days");

// ── Dates and times: fixed English names, UTC, the same on any device ──
const OPENED = 1_791_900_129; // Tue 13 Oct 2026 14:02:09 UTC
const DAY = 86_400;
eq("ends in 30 days", weekdayDay(OPENED + 30 * DAY), "Thu 12 Nov");
eq("ends in 60 days", weekdayDay(OPENED + 60 * DAY), "Sat 12 Dec");
eq("ends in 90 days, next year", weekdayDay(OPENED + 90 * DAY), "Mon 11 Jan");
eq("September is Sep, never Sept", weekdayDay(1_788_220_800), "Tue 1 Sep");
eq("the UTC day, not the device's", weekdayDay(1_798_761_599), "Thu 31 Dec");
eq("one second later is the next day", weekdayDay(1_798_761_600), "Fri 1 Jan");
eq("not a time", weekdayDay(Number.NaN), "");
eq("stamp date", stampDate(OPENED), "TUE 13 OCT 2026");
eq("stamp date, single-digit day", stampDate(1_788_220_800), "TUE 1 SEP 2026");
eq("stamp date, not a time", stampDate(Number.POSITIVE_INFINITY), "");
eq("clock", utcClock(OPENED), "14:02:09 UTC");
eq("clock without seconds", utcClock(OPENED, { seconds: false }), "14:02 UTC");
eq("clock pads", utcClock(1_788_220_800 + 3_600 + 5 * 60 + 7), "01:05:07 UTC");
eq("clock at midnight", utcClock(1_798_761_600), "00:00:00 UTC");
eq("clock drops a fraction", utcClock(OPENED + 0.9), "14:02:09 UTC");
eq("clock, not a time", utcClock(Number.NaN), "");
eq("clock, out of range", utcClock(1e20), "");

// ── Block numbers ──
eq("block", blockText(21_034_118n), "21,034,118");
eq("block as a number", blockText(21_034_118), "21,034,118");
eq("small block", blockText(999n), "999");
eq("block zero", blockText(0n), "0");
eq("block past 2^53", blockText(12_345_678_901_234_567_890n), "12,345,678,901,234,567,890");
eq("block, not a number", blockText(Number.NaN), "");

// ── The live chip's network name ──
eq("mainnet", chainDisplayName(1, "Ethereum"), "Ethereum Mainnet");
eq("mainnet without a fallback", chainDisplayName(1), "Ethereum Mainnet");
eq("sepolia", chainDisplayName(11_155_111, "Sepolia"), "Sepolia test network");
eq("another chain keeps its own name", chainDisplayName(8453, "Base"), "Base");
eq("an unknown chain without a name", chainDisplayName(31_337), "chain 31337");

// ── What closing early costs: one wording for the term step, the review, the fine print and the success ──
const QUARTER = 25n * 10n ** 16n;
eq(
  "early exit: the worked loss names the fee apart from the loss",
  earlyExitExample(QUARTER, "USDC"),
  " (if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all)",
);
eq(
  "early exit: the line",
  earlyExitFeeLine(QUARTER, "USDC"),
  "Closing early in Portfolio costs a fee of 25% of your gain or loss at that point (if you're $20 down when you close, the fee adds $5, so you'd lose $25 in all).",
);
eq(
  "early exit: cents when the fee is not whole (rounded up)",
  earlyExitExample(10n ** 17n + 1n, "USDC"),
  " (if you're $20 down when you close, the fee adds $2.01, so you'd lose $22.01 in all)",
);
eq("early exit: no example without a dollar token", earlyExitExample(QUARTER, "WETH"), "");
for (const [pct, want] of [
  ["25%", "a"],
  ["1.5%", "a"],
  ["8%", "an"],
  ["8.5%", "an"],
  ["11%", "an"],
  ["18%", "an"],
  ["18.5%", "an"],
  ["80%", "an"],
  ["89%", "an"],
  ["110%", "a"],
  ["180%", "a"],
] as const) {
  eq(`article before ${pct}`, indefiniteArticle(pct), want);
}
eq("early exit: no fee", earlyExitFeeLine(0n, "USDC"), "Closing early in Portfolio has no fee.");
// Round 4: the cut-a-loss line names the fee it has not introduced, and beside a protocol fee the share is of what is
// settled (Utils.calculateEarlyExitSettlement leaves the protocol fee out; the page's gains and losses count it).
eq(
  "early exit: the cut-a-loss line names the fee",
  earlyExitCutsLossLine(QUARTER, "USDC"),
  "Closing early in Portfolio can only cut a loss (if you're $20 down when you close, a 25% fee adds $5, so you'd lose $25 in all).",
);
eq(
  "early exit: the cut-a-loss line without a fee",
  earlyExitCutsLossLine(0n, "USDC"),
  "Closing early in Portfolio can only cut a loss.",
);
eq(
  "early exit: beside a protocol fee, the share is of what is settled",
  earlyExitFeeLine(QUARTER, "USDC", { protocolFee: true }),
  "Closing early in Portfolio costs a fee of 25% of what is settled at that point (if $20 is settled against you, the fee adds $5, so you'd lose $25 plus the protocol fee in all).",
);
eq(
  "early exit: the cut-a-loss line beside a protocol fee",
  earlyExitCutsLossLine(QUARTER, "USDC", { protocolFee: true }),
  "Closing early in Portfolio can only cut a loss (if $20 is settled against you, a 25% fee adds $5, so you'd lose $25 plus the protocol fee in all).",
);
eq(
  "early exit: another token beside a protocol fee",
  earlyExitFeeLine(QUARTER, "WETH", { protocolFee: true }),
  "Closing early in Portfolio costs a fee of 25% of what is settled at that point.",
);

// ── What an order takes, part by part (final review round: never "small fees" over a protocol fee) ──
{
  // The :8548 fee mock's order: $83.76 collateral, $1.68 bounty, $14.57 protocol fee (fractions of a cent each).
  const fee = { collateral: 83_755_100n, bounty: 1_675_178n, protocolFee: 14_565_000n };
  const p = orderParts(fee, 6, "USDC");
  eq("parts: the total as every screen shows it (rounded up)", p.total, "$100.00");
  eq("parts: the fee rounded up", p.fee, "$14.57");
  eq("parts: the bounty rounded up", p.bounty, "$1.68");
  eq("parts: the collateral is the rest, so the three add up", p.collateral, "$83.75");
  eq(
    "parts: the phrase names the fee as never returned",
    orderPartsText(p),
    "$83.75 collateral, a $1.68 bounty (returned unless it's liquidated) and a $14.57 protocol fee (never returned)",
  );
  const none = orderParts({ collateral: 98_049_000n, bounty: 1_960_803n, protocolFee: 0n }, 6, "USDC");
  eq("parts: no protocol fee, no fee part", none.fee, null);
  eq(
    "parts: without a fee, collateral and bounty",
    orderPartsText(none),
    "$98.04 collateral and a $1.97 bounty (returned unless it's liquidated)",
  );
  eq("parts: a fee under a cent still shows", orderParts({ ...fee, protocolFee: 1n }, 6, "USDC").fee, "$0.01");
  eq("parts: another token keeps its symbol", orderParts(fee, 6, "WETH").fee, "14.57 WETH");
}

// ── 1-day terms (plan-get-started §9.2.2): end times in UTC, term lists, the no-exit wording, tight leverage ──
{
  const DAY = 86_400;
  const open = Date.UTC(2026, 9, 14, 14, 5) / 1000; // Wed 14 Oct 2026 14:05:00 UTC
  eq("short term: 1 day", isShortTerm(DAY), true);
  eq("short term: 7 days is not", isShortTerm(7 * DAY), false);
  eq("endsProse 30 days: the day only", endsProse(open + 30 * DAY, 30 * DAY), "Fri 13 Nov");
  eq("endsMeta 30 days: the day only", endsMeta(open + 30 * DAY, 30 * DAY), "Fri 13 Nov");
  eq("endsProse 30 days ignores about", endsProse(open + 30 * DAY, 30 * DAY, { about: true }), "Fri 13 Nov");
  eq("endsProse 1 day", endsProse(open + DAY, DAY), "Thu 15 Oct at 14:05 UTC");
  eq("endsProse 1 day, about", endsProse(open + DAY, DAY, { about: true }), "Thu 15 Oct at about 14:05 UTC");
  eq("endsMeta 1 day", endsMeta(open + DAY, DAY), "Thu 15 Oct · 14:05 UTC");
  eq("dayAndTime", dayAndTime(open + DAY), "Thu 15 Oct · 14:05 UTC");
  const late = Date.UTC(2026, 9, 14, 23, 30) / 1000;
  eq("UTC rollover", endsProse(late + DAY, DAY), "Thu 15 Oct at 23:30 UTC");
  eq("endsProse invalid", endsProse(Number.NaN, DAY), "");
  eq("endsProse invalid, long term", endsProse(Number.NaN, 30 * DAY), "");
  eq("endsMeta invalid", endsMeta(Number.NaN, DAY), "");
  eq("dayAndTime invalid", dayAndTime(Number.NaN), "");
  eq("termListText 4", termListText([1, 30, 60, 90]), "1, 30, 60 or 90 days");
  eq("termListText 2", termListText([30, 60]), "30 or 60 days");
  eq("termListText 1", termListText([30]), "30 days");
  eq("termListText 1 day", termListText([1]), "1 day");
  eq("termListText 0", termListText([]), "");
  eq("termRangeText 4", termRangeText([1, 30, 60, 90]), "1 to 90 days");
  eq("termRangeText 1", termRangeText([30]), "30 days");
  eq("termRangeText 0", termRangeText([]), "");
  eq(
    "NO_EARLY_EXIT_LINE",
    NO_EARLY_EXIT_LINE,
    "You can't close it early yourself: it runs to the end unless it's all lost or hits its max gain first.",
  );
  eq("NO_EARLY_EXIT_ACK", NO_EARLY_EXIT_ACK, " I can't close it early myself.");
  // §10.4: the review's summary figures.
  eq("endsFigure 30 days: the day only", endsFigure(open + 30 * DAY, 30 * DAY), "Fri 13 Nov");
  eq("endsFigure 30 days ignores about", endsFigure(open + 30 * DAY, 30 * DAY, { about: true }), "Fri 13 Nov");
  eq("endsFigure 1 day", endsFigure(open + DAY, DAY), "Thu 15 Oct 14:05 UTC");
  eq("endsFigure 1 day, about", endsFigure(open + DAY, DAY, { about: true }), "Thu 15 Oct ≈14:05 UTC");
  eq("endsFigure invalid", endsFigure(Number.NaN, DAY, { about: true }), "");
  eq("ends early: all lost or gains capped", endsEarlyFigure(true), "All lost, or gains capped");
  eq("ends early: the gain cap out of reach", endsEarlyFigure(false), "All lost");
  eq(
    "ends early and no early exit: never 'limit' (review r7)",
    [endsEarlyFigure(true), endsEarlyFigure(false), NO_EARLY_EXIT_LINE].some(t => /\blimits?\b/i.test(t)),
    false,
  );
  const QTR = 25n * 10n ** 16n;
  eq("close early: no early exit", closeEarlyFigure({ allowed: false, feeWad: QTR, gainCapped: false }), "No");
  eq(
    "close early: no early exit, gain-capped",
    closeEarlyFigure({ allowed: false, feeWad: 0n, gainCapped: true }),
    "No",
  );
  eq(
    "close early: gain-capped",
    closeEarlyFigure({ allowed: true, feeWad: QTR, gainCapped: true }),
    "Only to cut a loss",
  );
  eq(
    "close early: gain-capped, no fee",
    closeEarlyFigure({ allowed: true, feeWad: 0n, gainCapped: true }),
    "Only to cut a loss",
  );
  eq("close early: a fee", closeEarlyFigure({ allowed: true, feeWad: QTR, gainCapped: false }), "Yes, for a fee");
  eq("close early: no fee", closeEarlyFigure({ allowed: true, feeWad: 0n, gainCapped: false }), "Yes");
  eq("tight: 3.99x is not", isTightLeverage(399n * 10n ** 16n), false);
  eq("tight: 4x is", isTightLeverage(4n * 10n ** 18n), true);
  eq("tight: 8x is", isTightLeverage(8n * 10n ** 18n), true);
  eq("tight: undefined is not", isTightLeverage(undefined), false);
}

// The rate's owner, from the live oracles' own descriptions.
eq("owner: Aave", rateOwnerFrom("Aave V3 Ethereum USDC variable borrow index"), "Aave");
eq("owner: Morpho", rateOwnerFrom("Morpho Blue Ethereum USDC/cbBTC borrow index"), "Morpho");
eq("owner: no description names no protocol", rateOwnerFrom(null), UNKNOWN_RATE_OWNER);
eq("owner: blank description names no protocol", rateOwnerFrom("   "), UNKNOWN_RATE_OWNER);
eq("venue: Aave", rateVenueFrom("Aave V3 Ethereum USDC variable borrow index"), "Aave V3");
eq("venue: Morpho", rateVenueFrom("Morpho Blue Ethereum USDC/cbBTC borrow index"), "Morpho Blue");
eq("venue: an unknown protocol keeps its own name", rateVenueFrom("Euler Ethereum USDC borrow index"), "Euler");
eq("venue: no description names none", rateVenueFrom(null), null);
eq("owner at a sentence's start: a name is unchanged", ownerAtStart("Morpho"), "Morpho");
eq("owner at a sentence's start: the fallback capitalises", ownerAtStart(UNKNOWN_RATE_OWNER), "The market");

if (failures > 0) {
  console.error(`\n${failures} labels test(s) FAILED`);
  process.exit(1);
}
console.log("\nAll labels tests passed");
