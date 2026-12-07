/**
 * Run: pnpm test:trade
 */
import {
  MIN_DEFAULT_TERM_SECONDS,
  type RateGroup,
  defaultRateGroup,
  defaultTerm,
  findRateGroup,
  findTerm,
  groupPairsByRate,
  termDays,
} from "./rateGroups";
import { parseRateSlug } from "./urlState";
import type { MarketData } from "~~/utils/swapMarkets";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  const ok = a === b;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${a}, want ${b}`);
};

const DAY = 86_400;
const ZERO_ID = `0x${"0".repeat(64)}`;
const ORACLE_USDC = "0xAbCdEf0000000000000000000000000000000001";
const ORACLE_USDT = "0x1234560000000000000000000000000000000002";
const ORACLE_USDC_2 = "0x9876540000000000000000000000000000000003";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const USDC_BRIDGED = "0x2791bca1f2de4661ed88a30c99a7a9449aa84174";
const USDC_NATIVE_2 = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
const USDC_LOOKALIKE = "0x3c499c0000000000000000000000000000000004"; // shares USDC_NATIVE_2's first 6 hex

const SYMBOLS: Record<string, string> = { [USDC.toLowerCase()]: "USDC", [USDT.toLowerCase()]: "USDT" };
const symbolOf = (token: string) => SYMBOLS[token.toLowerCase()];

let seq = 0;
const id = () => `0x${(++seq).toString(16).padStart(64, "0")}`;

const market = (rateType: 0 | 1, correspondingMarketId: string, oracle: string, token: string, days: number) =>
  ({
    baseSwapRateOracle: "0x0000000000000000000000000000000000000009",
    referenceRateOracle: oracle,
    swapToken: token,
    leverageMultiplier: 2n * 10n ** 18n,
    swapTerm: BigInt(days * DAY),
    rateType,
    numBuckets: 30n,
    exists: true,
    correspondingMarketId,
    pool: { totalShares: 0n, totalCollateral: 0n, lockedCollateral: 0n },
    utilFeeSlopeWad: 0n,
    kinkUtilization: 0n,
    maxKinkFeeWad: 0n,
    earlyExitAllowed: true,
    earlyExitFee: 0n,
    liquidationIncentive: 2n * 10n ** 16n,
    terminated: false,
    marketOwner: "0x0000000000000000000000000000000000000008",
    bucketInterval: 86_400n,
    riskPremiumOracle: "0x0000000000000000000000000000000000000000",
    lpWhitelistEnabled: false,
    minCollateral: 1n,
  }) satisfies MarketData;

/** One createMarket call: the fixed side then the floating side, pointing at each other. */
type Listing = { markets: MarketData[]; ids: string[] };
const createPair = (l: Listing, oracle: string, token: string, days: number) => {
  const up = id();
  const down = id();
  l.markets.push(market(0, down, oracle, token, days), market(1, up, oracle, token, days));
  l.ids.push(up, down);
  return { up, down };
};

const termsOf = (g: RateGroup | undefined) => g?.terms.map(t => t.termSec / DAY);

// ── The mainnet catalogue: USDC and USDT, 1/30/60/90 days, created USDC first ──
const main: Listing = { markets: [], ids: [] };
const usdc30 = createPair(main, ORACLE_USDC, USDC, 30);
createPair(main, ORACLE_USDC, USDC, 90);
const usdc1 = createPair(main, ORACLE_USDC, USDC, 1);
createPair(main, ORACLE_USDT, USDT, 60);
createPair(main, ORACLE_USDT, USDT, 30);
createPair(main, ORACLE_USDC, USDC, 60);
const groups = groupPairsByRate(main.markets, main.ids, symbolOf);

eq("two rates", groups.length, 2);
eq("keys are lowercased oracle:token", groups[0].key, `${ORACLE_USDC.toLowerCase()}:${USDC.toLowerCase()}`);
eq(
  "order follows the oldest pair: USDC first",
  groups.map(g => g.symbol),
  ["USDC", "USDT"],
);
eq(
  "slugs",
  groups.map(g => g.slug),
  ["usdc", "usdt"],
);
eq("USDC terms ascending, 1 day included", termsOf(groups[0]), [1, 30, 60, 90]);
eq("USDT terms ascending", termsOf(groups[1]), [30, 60]);
eq("pair keeps Up as the fixed side", groups[0].terms[1].pair.longRateMarketId, usdc30.up);
eq("pair keeps Down as the floating side", groups[0].terms[1].pair.shortRateMarketId, usdc30.down);
eq("the 1-day pair is first", groups[0].terms[0].pair.longRateMarketId, usdc1.up);

// ── Lookups ──
eq("findRateGroup usdt", findRateGroup(groups, "usdt")?.symbol, "USDT");
eq("findRateGroup is case-insensitive", findRateGroup(groups, "USDC")?.symbol, "USDC");
eq("findRateGroup unknown", findRateGroup(groups, "dai"), undefined);
eq("findRateGroup undefined", findRateGroup(groups, undefined), undefined);
eq("findTerm 60", findTerm(groups[0], 60)?.termSec, 60 * DAY);
eq("findTerm 1 day", findTerm(groups[0], 1)?.termSec, DAY);
eq("findTerm missing length", findTerm(groups[1], 90), undefined);
eq("findTerm undefined", findTerm(groups[1], undefined), undefined);
eq("termDays", termDays(groups[0].terms[2]), 60);
eq("defaultRateGroup is USDC", defaultRateGroup(groups)?.slug, "usdc");
eq("defaultTerm is 30 days", defaultTerm(groups[0])?.termSec, 30 * DAY);

// ── The newest pair per term is kept (later in viewAllMarkets' creation order) ──
const recreated: Listing = { markets: [], ids: [] };
createPair(recreated, ORACLE_USDC, USDC, 30);
const newer = createPair(recreated, ORACLE_USDC, USDC, 30);
eq(
  "newest 30-day pair kept",
  groupPairsByRate(recreated.markets, recreated.ids, symbolOf)[0].terms[0].pair.longRateMarketId,
  newer.up,
);
eq("one term per length", groupPairsByRate(recreated.markets, recreated.ids, symbolOf)[0].terms.length, 1);
// Same listing with the newer pair first in the array: position, not array order of the pair, decides.
const reversedIds = [...recreated.ids.slice(2), ...recreated.ids.slice(0, 2)];
const reversedMarkets = [...recreated.markets.slice(2), ...recreated.markets.slice(0, 2)];
eq(
  "newest is by position in marketIds",
  groupPairsByRate(reversedMarkets, reversedIds, symbolOf)[0].terms[0].pair.longRateMarketId,
  recreated.ids[0],
);

// ── Pairing ignores half pairs and never needs rateType filtering ──
const halves: Listing = { markets: [], ids: [] };
createPair(halves, ORACLE_USDC, USDC, 30);
const orphanUp = id();
halves.markets.push(market(0, ZERO_ID, ORACLE_USDC, USDC, 60));
halves.ids.push(orphanUp);
const lonelyDown = id();
halves.markets.push(market(1, id(), ORACLE_USDT, USDT, 30)); // its twin is not listed (e.g. terminated)
halves.ids.push(lonelyDown);
const halfGroups = groupPairsByRate(halves.markets, halves.ids, symbolOf);
eq(
  "unpaired markets are dropped",
  halfGroups.map(g => termsOf(g)),
  [[30]],
);

// ── Only short terms: they are shown ──
const shortOnly: Listing = { markets: [], ids: [] };
createPair(shortOnly, ORACLE_USDC, USDC, 1);
createPair(shortOnly, ORACLE_USDC, USDC, 3);
const shortGroups = groupPairsByRate(shortOnly.markets, shortOnly.ids, symbolOf);
eq("short terms listed when nothing longer", termsOf(shortGroups[0]), [1, 3]);
eq("defaultTerm falls back to the shortest", defaultTerm(shortGroups[0])?.termSec, DAY);
eq("findTerm 1 when nothing longer", findTerm(shortGroups[0], 1)?.termSec, DAY);
const sevenDays: Listing = { markets: [], ids: [] };
createPair(sevenDays, ORACLE_USDC, USDC, 1);
createPair(sevenDays, ORACLE_USDC, USDC, 7);
const sevenGroup = groupPairsByRate(sevenDays.markets, sevenDays.ids, symbolOf)[0];
eq("exactly 7 days is listed", termsOf(sevenGroup), [1, 7]);
eq("defaultTerm takes exactly 7 days over 1", defaultTerm(sevenGroup)?.termSec, 7 * DAY);
eq("MIN_DEFAULT_TERM_SECONDS is 7 days", MIN_DEFAULT_TERM_SECONDS, 7 * DAY);

// ── defaultTerm without a 30-day term: the shortest of 7 days or more ──
const no30: Listing = { markets: [], ids: [] };
createPair(no30, ORACLE_USDC, USDC, 1);
createPair(no30, ORACLE_USDC, USDC, 90);
createPair(no30, ORACLE_USDC, USDC, 60);
eq(
  "defaultTerm 60 when there is no 30",
  defaultTerm(groupPairsByRate(no30.markets, no30.ids, symbolOf)[0])?.termSec,
  60 * DAY,
);

// ── Slug collisions: the oldest rate keeps the bare slug ──
const twoUsdc: Listing = { markets: [], ids: [] };
createPair(twoUsdc, ORACLE_USDC, USDC, 30);
createPair(twoUsdc, ORACLE_USDC_2, USDC, 30);
createPair(twoUsdc, ORACLE_USDT, USDT, 30);
eq(
  "a newer USDC rate takes its oracle's hex",
  groupPairsByRate(twoUsdc.markets, twoUsdc.ids, symbolOf).map(g => g.slug),
  ["usdc", "usdc-987654", "usdt"],
);
const firstSlugs = groupPairsByRate(main.markets, main.ids, symbolOf).map(g => g.slug);
const grown: Listing = { markets: [...main.markets], ids: [...main.ids] };
createPair(grown, ORACLE_USDC_2, USDC, 30);
eq(
  "listing a colliding rate leaves existing slugs alone",
  groupPairsByRate(grown.markets, grown.ids, symbolOf).map(g => g.slug),
  [...firstSlugs, "usdc-987654"],
);
const threeUsdc: Listing = { markets: [], ids: [] };
createPair(threeUsdc, ORACLE_USDC, USDC, 30);
createPair(threeUsdc, ORACLE_USDC, USDC_BRIDGED, 30);
createPair(threeUsdc, ORACLE_USDC, USDC_NATIVE_2, 30);
const usdcEverywhere = (t: string) => (symbolOf(t) === "USDT" ? "USDT" : "USDC");
eq(
  "same oracle and symbol: then the token's hex",
  groupPairsByRate(threeUsdc.markets, threeUsdc.ids, usdcEverywhere).map(g => g.slug),
  ["usdc", "usdc-abcdef", "usdc-abcdef-3c499c"],
);
const clash: Listing = { markets: [], ids: [] };
createPair(clash, ORACLE_USDC, USDC, 30);
createPair(clash, ORACLE_USDC, USDC_BRIDGED, 30);
createPair(clash, ORACLE_USDC, USDC_LOOKALIKE, 30);
createPair(clash, ORACLE_USDC, USDC_NATIVE_2, 30);
const clashSlugs = groupPairsByRate(clash.markets, clash.ids, usdcEverywhere).map(g => g.slug);
eq("hex-6 clashes still end unique", new Set(clashSlugs).size, 4);
eq("…via the full hex", clashSlugs[3], `usdc-${ORACLE_USDC.slice(2).toLowerCase()}-${USDC_NATIVE_2.slice(2)}`);
eq("full-hex slug parses as a URL slug", parseRateSlug(clashSlugs[3]), clashSlugs[3]);
eq(
  "no symbol: the token's hex",
  groupPairsByRate(main.markets, main.ids).map(g => g.slug),
  ["a0b869", "dac17f"],
);
eq("no symbol: symbol undefined", groupPairsByRate(main.markets, main.ids)[0].symbol, undefined);
eq(
  "odd symbols are folded to a URL-safe stem",
  groupPairsByRate(main.markets, main.ids, t => (symbolOf(t) === "USDC" ? "USDC.e" : "USD₮0")).map(g => g.slug),
  ["usdc-e", "usd-0"],
);
eq(
  "symbol lookup is case-insensitive on the token",
  groupPairsByRate(main.markets, main.ids, t => SYMBOLS[t.toLowerCase()])[1].slug,
  "usdt",
);

// ── Empty input ──
eq("no markets", groupPairsByRate([], []), []);
eq("defaultRateGroup of none", defaultRateGroup([]), undefined);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All rateGroups tests passed");
