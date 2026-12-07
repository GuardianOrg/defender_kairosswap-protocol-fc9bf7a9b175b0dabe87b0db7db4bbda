import { parseUnits } from "viem";
import { protocolFromDescription, venueFromDescription } from "~~/utils/marketProtocol";
import type { Side } from "~~/utils/trade/payoff";
import { formatAmount } from "~~/utils/trade/payoff";
import { SECONDS_PER_DAY } from "~~/utils/trade/rateGroups";

/**
 * Wording and formatting shared by the /get-started steps. Pure, no React: every figure is formatted from base units
 * or WAD with utils/trade/payoff's rounding helpers, so a display never rounds in the buyer's favour.
 */

export const SIDE_NAME: Readonly<Record<Side, string>> = { 0: "Up", 1: "Down" };

/** What the copy calls a rate's source when its oracle has no readable description: never a guessed protocol. */
export const UNKNOWN_RATE_OWNER = "the market";

/** Who sets a rate, as the copy names it mid-sentence: its oracle's protocol ("Aave", "Morpho"), else "the market". */
export const rateOwnerFrom = (description: string | null | undefined) =>
  protocolFromDescription(description)?.label ?? UNKNOWN_RATE_OWNER;

/**
 * A rate's full venue for labels ("Aave V3", "Morpho Blue"): the known venue its oracle names, else the protocol's own
 * name; null with no description.
 */
export const rateVenueFrom = (description: string | null | undefined) =>
  venueFromDescription(description) ?? protocolFromDescription(description)?.label ?? null;

/** A rate's owner at the start of a sentence or label: "The market's rate now". */
export const ownerAtStart = (owner: string) => owner.charAt(0).toUpperCase() + owner.slice(1);

/** A term as a count and its unit: { count: 30, unit: "days" }. Not a whole number of days falls back to hours. */
export const termParts = (termSec: number): { count: number; unit: string } => {
  if (termSec % SECONDS_PER_DAY === 0) {
    const days = termSec / SECONDS_PER_DAY;
    return { count: days, unit: days === 1 ? "day" : "days" };
  }
  const hours = Math.round(termSec / 3600);
  return { count: hours, unit: hours === 1 ? "hour" : "hours" };
};

/** "30 days", "1 day". */
export const termLabel = (termSec: number) => {
  const { count, unit } = termParts(termSec);
  return `${count} ${unit}`;
};

/** "30-day", as in "the 30-day average"; a term that is not a whole number of days reads "30 hours". */
export const termAdjective = (termSec: number) =>
  termSec % SECONDS_PER_DAY === 0 ? `${termSec / SECONDS_PER_DAY}-day` : termLabel(termSec);

const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const SHORT_DATE_TIME = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** "Nov 9": when a position opened now would end. Client-only (reads the clock). */
export const endsAboutDate = (termSec: number, nowMs = Date.now()) => SHORT_DATE.format(nowMs + termSec * 1000);

/** "Nov 9, 2:32 PM": when a position opened now would end, to the minute. */
export const endsAboutDateTime = (termSec: number, nowMs = Date.now()) =>
  SHORT_DATE_TIME.format(nowMs + termSec * 1000);

/** A unix timestamp (seconds) as "Nov 9". */
export const formatDay = (unixSec: number) => SHORT_DATE.format(unixSec * 1000);

const WEEKDAY_DATE = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "short", day: "numeric" });
const FULL_DATE = new Intl.DateTimeFormat(undefined, { month: "long", day: "numeric", year: "numeric" });

/** "Wednesday, Nov 11": the period step's big date. Client-only when `ms` comes from the clock. */
export const weekdayDate = (ms: number) => WEEKDAY_DATE.format(ms);

/** "November 11, 2026": the receipt's end date. */
export const fullDate = (ms: number) => FULL_DATE.format(ms);

// ── Dates, times and blocks for the stamp, the term table and the timeline ──
// Fixed English names in UTC, never the device's locale or zone: the same on the server and the client, and an end
// date agrees with the stamp's "UTC · TUE 13 OCT 2026".

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** A unix time (seconds) as a Date, or null when it is not a valid time. */
const toDate = (unixSec: number) => {
  const date = new Date(unixSec * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** A unix time's calendar parts in UTC; null when it is not a valid time. */
const utcDay = (unixSec: number) => {
  const date = toDate(unixSec);
  if (!date) return null;
  return { weekday: date.getUTCDay(), day: date.getUTCDate(), month: date.getUTCMonth(), year: date.getUTCFullYear() };
};

/** "Thu 12 Nov": a day as the term table, the review lead and the timeline name it, in UTC; "" when not a time. */
export const weekdayDay = (unixSec: number) => {
  const d = utcDay(unixSec);
  return d ? `${WEEKDAYS[d.weekday]} ${d.day} ${MONTHS[d.month]}` : "";
};

/** "TUE 13 OCT 2026": the stamp's date line, in UTC (the line reads "UTC · TUE 13 OCT 2026"). */
export const stampDate = (unixSec: number) => {
  const d = utcDay(unixSec);
  return d ? `${WEEKDAYS[d.weekday]} ${d.day} ${MONTHS[d.month]} ${d.year}`.toUpperCase() : "";
};

/** "14:02:09 UTC" (or "14:02 UTC" without seconds, as the quote time reads): a block's time, 24-hour, in UTC. */
export const utcClock = (unixSec: number, { seconds = true }: { seconds?: boolean } = {}) => {
  const date = toDate(Math.floor(unixSec));
  if (!date) return "";
  const hm = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
  return `${seconds ? `${hm}:${pad2(date.getUTCSeconds())}` : hm} UTC`;
};

/** Terms shorter than this name their end time as well as the day (A3). */
export const SHORT_TERM_SECONDS = 7 * SECONDS_PER_DAY;
export const isShortTerm = (termSec: number) => termSec < SHORT_TERM_SECONDS;

/** "Thu 15 Oct · 14:05 UTC": a day and its UTC time (fine print, glass key, timeline). "" when not a time. */
export const dayAndTime = (unixSec: number) => {
  const day = weekdayDay(unixSec);
  return day ? `${day} · ${utcClock(unixSec, { seconds: false })}` : "";
};

/**
 * An end in prose: "Thu 12 Nov" (7 days or more), "Thu 15 Oct at 14:05 UTC" or, with `about`, "Thu 15 Oct at about
 * 14:05 UTC" (shorter). "" when not a time.
 */
export const endsProse = (unixSec: number, termSec: number, { about = false }: { about?: boolean } = {}) => {
  const day = weekdayDay(unixSec);
  if (!day || !isShortTerm(termSec)) return day;
  return `${day} at ${about ? "about " : ""}${utcClock(unixSec, { seconds: false })}`;
};

/** An end in mono meta: "Thu 12 Nov" (7 days or more), "Thu 15 Oct · 14:05 UTC" (shorter). "" when not a time. */
export const endsMeta = (unixSec: number, termSec: number) =>
  isShortTerm(termSec) ? dayAndTime(unixSec) : weekdayDay(unixSec);

/**
 * An end as the review's summary figure (§10.4): "Fri 13 Nov" (7 days or more), "Thu 15 Oct 14:05 UTC" or, with
 * `about` (the exact time is set when it opens), "Thu 15 Oct ≈14:05 UTC" (shorter). "" when not a time.
 */
export const endsFigure = (unixSec: number, termSec: number, { about = false }: { about?: boolean } = {}) => {
  const day = weekdayDay(unixSec);
  if (!day || !isShortTerm(termSec)) return day;
  return `${day} ${about ? "≈" : ""}${utcClock(unixSec, { seconds: false })}`;
};

/** Whole days in ascending order, without repeats. */
const sortedDays = (days: number[]) => [...new Set(days)].sort((a, b) => a - b);

/** "1, 30, 60 or 90 days" · "30 or 60 days" · "30 days" · "1 day" · "" for none. */
export const termListText = (days: number[]) => {
  const list = sortedDays(days);
  if (list.length === 0) return "";
  if (list.length === 1) return termLabel(list[0] * SECONDS_PER_DAY);
  return `${list.slice(0, -1).join(", ")} or ${list[list.length - 1]} days`;
};

/** "1 to 90 days" for several terms · termLabel for one ("30 days") · "" for none. */
export const termRangeText = (days: number[]) => {
  const list = sortedDays(days);
  if (list.length === 0) return "";
  if (list.length === 1) return termLabel(list[0] * SECONDS_PER_DAY);
  return `${list[0]} to ${list[list.length - 1]} days`;
};

/**
 * A1. Liquidation and the gain cap both end a no-exit term early (SwapCore.liquidateSwap has no earlyExitAllowed
 * check). Said as outcomes, never "loss or gain limit" (review r7: that is stop-loss and take-profit language, one
 * screen after the what-if).
 */
export const NO_EARLY_EXIT_LINE =
  "You can't close it early yourself: it runs to the end unless it's all lost or hits its max gain first.";
/** A1, in the review's acknowledgement (first person). Starts with a space: it follows the sentence before it. */
export const NO_EARLY_EXIT_ACK = " I can't close it early myself.";

/**
 * The review's "Ends early" figure (§10.1 L2: "ends early" is liquidation or the gain cap, never the user's own exit).
 * In the Amount glass's own row words ("All lost", "Gains capped"); where the gain cap can't be reached (a Down market
 * whose best case is a 0% average), only all lost ends it. Never "limit" (review r7: "loss or gain limit" read as a
 * stop-loss or take-profit the user had set) and never "max loss" (§7).
 */
export const endsEarlyFigure = (gainCapReachable: boolean) =>
  gainCapReachable ? "All lost, or gains capped" : "All lost";

/**
 * The review's "Close early" figure (§10.1 L2: the user's own exit in Portfolio), from the market's own setting, fee
 * and gain cap: "No" where it can't (A1), "Only to cut a loss" where an exit pays no gain, else "Yes, for a fee" or
 * "Yes" when the fee is 0.
 */
export const closeEarlyFigure = ({
  allowed,
  feeWad,
  gainCapped,
}: {
  allowed: boolean;
  feeWad: bigint;
  gainCapped: boolean;
}) => (!allowed ? "No" : gainCapped ? "Only to cut a loss" : feeWad > 0n ? "Yes, for a fee" : "Yes");

/** A2: a market at this leverage or more is "tight" (on mainnet only the 1-day markets, at 8x). */
export const TIGHT_LEVERAGE_WAD = 4n * 10n ** 18n;
export const isTightLeverage = (leverageWad: bigint | undefined) =>
  leverageWad !== undefined && leverageWad >= TIGHT_LEVERAGE_WAD;

/** "21,034,118": a block number with thousands separators; "" for a number that is not finite. */
export const blockText = (blockNumber: bigint | number) => {
  if (typeof blockNumber === "number" && !Number.isFinite(blockNumber)) return "";
  const n = typeof blockNumber === "bigint" ? blockNumber : BigInt(Math.trunc(blockNumber));
  return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};

/** Chains whose name reads better than viem's for the live chip ("Ethereum" alone would read "LIVE ON ETHEREUM"). */
const CHAIN_DISPLAY_NAMES: Readonly<Record<number, string>> = {
  1: "Ethereum Mainnet",
  11155111: "Sepolia test network",
};

/**
 * The network as the live chip names it ("LIVE ON ETHEREUM MAINNET"): "Ethereum Mainnet" for 1, "Sepolia test
 * network" for 11155111, otherwise `fallbackName` (pass the target network's own name).
 */
export const chainDisplayName = (chainId: number, fallbackName?: string) =>
  CHAIN_DISPLAY_NAMES[chainId] ?? fallbackName ?? `chain ${chainId}`;

/** The swap tokens whose amounts read as dollars ("$100"); any other token reads "100 X". */
const USD_STABLES = new Set(["usdc", "usdt", "dai", "usds", "usde", "gho", "pyusd", "frax", "lusd", "crvusd", "rlusd"]);

/** "$" for a dollar stablecoin, else undefined (the symbol then follows the figure). */
export const currencyPrefix = (symbol: string | undefined): string | undefined =>
  symbol && USD_STABLES.has(symbol.toLowerCase()) ? "$" : undefined;

/**
 * Base units as the scene shows money: "$100.00" for a dollar stablecoin, "100.00 WETH" otherwise; rounded in `dir`
 * (utils/trade/payoff's formatAmount, so a cost never reads low and a gain never reads high). `dp` 0 drops the cents
 * ("$42,984"). A sign stays in front ("−$60.00", "+$15.49").
 */
export const money = (
  base: bigint,
  decimals: number,
  dir: "floor" | "ceil",
  symbol: string,
  { dp = 2, signed = false }: { dp?: number; signed?: boolean } = {},
) => {
  const text = formatAmount(base, decimals, dir, { dp, signed });
  const prefix = currencyPrefix(symbol);
  if (!prefix) return `${text} ${symbol}`;
  const sign = text.startsWith("+") || text.startsWith("−") ? text[0] : "";
  return `${sign}${prefix}${sign ? text.slice(1) : text}`;
};

/**
 * A typed canonical amount ("100", "99.5") as the scene shows it: "$100", "$99.50", "100 WETH". Whole amounts drop
 * the cents ("$100"); a fraction shows two places (or more, when typed).
 */
export const typedMoney = (amount: string, symbol: string) => {
  const [whole = "0", frac = ""] = amount.split(".");
  const grouped = (whole.replace(/^0+(?=\d)/, "") || "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const trimmed = frac.replace(/0+$/, "");
  const text = trimmed ? `${grouped}.${trimmed.padEnd(2, "0")}` : grouped;
  const prefix = currencyPrefix(symbol);
  return prefix ? `${prefix}${text}` : `${text} ${symbol}`;
};

/** Base units rounded up to whole cents, as `formatAmount(…, "ceil")` shows them. */
export const ceilCents = (base: bigint, decimals: number) => {
  const unit = 10n ** BigInt(Math.max(0, decimals - 2));
  return ((base + unit - 1n) / unit) * unit;
};

/** What an order takes, in its three parts (base units): the quote's, or the fill's from the receipt. */
export type OrderPartsInput = { collateral: bigint; bounty: bigint; protocolFee: bigint };

/**
 * What an order takes, part by part, as the copy shows it (final review round: "collateral plus small fees" hid a
 * protocol fee that can be 15% of a short order). The bounty and the protocol fee are costs, rounded up to the cent;
 * the collateral is the rest of the total as shown (also rounded up), so the three always add up to it. `fee` is
 * null only when there is no protocol fee at all: a fee under a cent still shows, as $0.01.
 */
export const orderParts = ({ collateral, bounty, protocolFee }: OrderPartsInput, decimals: number, symbol: string) => {
  const total = ceilCents(collateral + bounty + protocolFee, decimals);
  const bountyC = ceilCents(bounty, decimals);
  const feeC = protocolFee > 0n ? ceilCents(protocolFee, decimals) : 0n;
  const collateralC = total - bountyC - feeC;
  return {
    total: money(total, decimals, "ceil", symbol),
    collateral: money(collateralC > 0n ? collateralC : 0n, decimals, "floor", symbol),
    bounty: money(bountyC, decimals, "ceil", symbol),
    fee: protocolFee > 0n ? money(feeC, decimals, "ceil", symbol) : null,
  };
};
export type OrderParts = ReturnType<typeof orderParts>;

/**
 * The parts as one plain phrase, for a test or a string context: "$83.76 collateral, a $1.68 bounty (returned unless
 * it's liquidated) and a $14.57 protocol fee (never returned)"; without a protocol fee, "$98.05 collateral and a $1.96
 * bounty (returned unless it's liquidated)". The steps render the same words with the figures in bold (OrderSplit).
 */
export const orderPartsText = (p: OrderParts) =>
  p.fee
    ? `${p.collateral} collateral, a ${p.bounty} bounty (returned unless it's liquidated) and a ${p.fee} protocol fee (never returned)`
    : `${p.collateral} collateral and a ${p.bounty} bounty (returned unless it's liquidated)`;

/** A rate difference as "+0.90 pts" / "−0.15 pts" (0.01% grid, truncated toward zero so it never reads larger). */
export const pointsText = (deltaWad: bigint) => {
  const hundredths = deltaWad / 10n ** 14n;
  const abs = hundredths < 0n ? -hundredths : hundredths;
  const sign = hundredths < 0n ? "−" : "+";
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")} pts`;
};

/** What the sentence and the receipt call a rate: "USDC rate". */
export const rateShortName = (symbol: string) => `${symbol} rate`;

/** A typed canonical amount ("100", "99.4") in base units, or null when it is empty, zero or unparseable. */
export const amountToBase = (amount: string, decimals: number | undefined): bigint | null => {
  if (!amount || decimals === undefined || !Number.isFinite(decimals) || !(Number(amount) > 0)) return null;
  try {
    const base = parseUnits(amount, decimals);
    return base > 0n ? base : null;
  } catch {
    return null;
  }
};

/** A whole-token bound from useSwapOrder (a JS number) in base units, or null when it is not a positive amount. */
export const wholeToBase = (whole: number, decimals: number): bigint | null => {
  if (!(whole > 0) || !Number.isFinite(whole)) return null;
  try {
    return parseUnits(whole.toFixed(decimals), decimals);
  } catch {
    return null;
  }
};

/** Base units as a canonical input string ("6.12"), rounded to cents in `dir` first: what a "Use 6.12" button types. */
export const baseToInput = (base: bigint, decimals: number, dir: "floor" | "ceil") =>
  formatAmount(base, decimals, dir).replace(/,/g, "");

/** "100.00 USDC"-style amount: cents, thousands separators, rounded in `dir`. */
export const tokens = (base: bigint, decimals: number, dir: "floor" | "ceil", symbol: string) =>
  `${formatAmount(base, decimals, dir)} ${symbol}`;

const HUNDREDTH_PCT_WAD = 10n ** 14n;

/** A WAD fraction charged to the buyer (0.25e18) as "25%" or "2.5%", rounded up to 0.01% so it never reads low. */
export const fractionPct = (wad: bigint) => {
  const hundredths = Number((wad + HUNDREDTH_PCT_WAD - 1n) / HUNDREDTH_PCT_WAD);
  return `${(hundredths / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
};

/** A rate tolerance in bps (useSwapOrder's slippage strings) as rate points: "10" as "0.10 points", or "0.10" bare. */
export const bpsAsPoints = (bps: string, unit = true) => `${(Number(bps) / 100).toFixed(2)}${unit ? " points" : ""}`;

/** A spend tolerance in bps as a percent of the total: "50" as "0.5%". */
export const bpsAsPct = (bps: string) =>
  `${(Number(bps) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;

const FEE_WAD = 10n ** 18n;

/** Cents as money: "$5", "$2.01" (whole dollars drop the cents). */
const centsMoney = (cents: bigint, prefix: string) =>
  `${prefix}${formatAmount(cents, 2, "ceil", { dp: cents % 100n === 0n ? 0 : 2 })}`;

/** "a" or "an" before a spoken percentage: an 8%, an 11%, an 18%, an 80–89%; a 25%, a 1.5%. */
export const indefiniteArticle = (pct: string): "a" | "an" => (/^(8|11(?!\d)|18(?!\d))/.test(pct) ? "an" : "a");

/** How the early-exit example is worded (earlyExitExample). */
export type EarlyExitWording = {
  /** Name the fee with its share ("a 25% fee adds $5"): the sentence has not said what the fee is yet. */
  named?: boolean;
  /** The order pays a protocol fee up front (round 4, below). */
  protocolFee?: boolean;
};

/**
 * The early-exit fee worked on the loss side, where it reads the same on every market (capped or not): " (if you're
 * $20 down when you close, the fee adds $5, so you'd lose $25 in all)". The fee on a $20 loss, rounded up as every
 * cost here is, then the loss with it; "" for a token without a currency prefix. (Build r2: "closing $20 down" could
 * read as closing $20 of the position; final round: "closing costs about $25" read as a $25 fee.) `named`: "a 25% fee
 * adds $5", where the sentence has not introduced the fee (round 4: the cut-a-loss line said "the fee" first).
 *
 * The fee is a share of what is settled at that point (Utils.calculateEarlyExitSettlement's net), which leaves out a
 * protocol fee paid up front, while every gain and loss the page shows counts that fee (round 4). So where the order
 * pays one, the example is worked on what is settled, and the total says the protocol fee comes on top: " (if $20 is
 * settled against you, the fee adds $5, so you'd lose $25 plus the protocol fee in all)".
 */
export const earlyExitExample = (
  feeWad: bigint,
  symbol: string,
  { named = false, protocolFee = false }: EarlyExitWording = {},
) => {
  const prefix = currencyPrefix(symbol);
  if (!prefix || feeWad <= 0n) return "";
  const feeCents = (2000n * feeWad + FEE_WAD - 1n) / FEE_WAD;
  const share = fractionPct(feeWad);
  const fee = `${named ? `${indefiniteArticle(share)} ${share} fee` : "the fee"} adds ${centsMoney(feeCents, prefix)}`;
  const total = centsMoney(2000n + feeCents, prefix);
  return protocolFee
    ? ` (if ${prefix}20 is settled against you, ${fee}, so you'd lose ${total} plus the protocol fee in all)`
    : ` (if you're ${prefix}20 down when you close, ${fee}, so you'd lose ${total} in all)`;
};

/**
 * What closing early costs, in the one wording the term step, the review, the fine print and the success all use
 * (§4.5, §4.9, §4.11): "Closing early in Portfolio costs a fee of 25% of your gain or loss at that point (if you're
 * $20 down when you close, the fee adds $5, so you'd lose $25 in all)." Where the order pays a protocol fee, the share
 * is of what is settled at that point (round 4: the page's gains and losses count the protocol fee, the early-exit fee
 * does not): "…costs a fee of 25% of what is settled at that point (if $20 is settled against you, the fee adds $5, so
 * you'd lose $25 plus the protocol fee in all)." Where an early exit can only cut a loss, that market has its own
 * wording (earlyExitGainCappedCopy; the term step and the review say it short, earlyExitCutsLossLine).
 */
export const earlyExitFeeLine = (feeWad: bigint, symbol: string, { protocolFee = false }: EarlyExitWording = {}) =>
  feeWad > 0n
    ? `Closing early in Portfolio costs a fee of ${fractionPct(feeWad)} of ${
        protocolFee ? "what is settled" : "your gain or loss"
      } at that point${earlyExitExample(feeWad, symbol, { protocolFee })}.`
    : "Closing early in Portfolio has no fee.";

/**
 * The short form on a market whose early exit can only cut a loss (the term step and the review body), with the fee
 * named in the example, since nothing before it says what the fee is: "Closing early in Portfolio can only cut a loss
 * (if you're $20 down when you close, a 25% fee adds $5, so you'd lose $25 in all)."
 */
export const earlyExitCutsLossLine = (feeWad: bigint, symbol: string, { protocolFee = false }: EarlyExitWording = {}) =>
  `Closing early in Portfolio can only cut a loss${earlyExitExample(feeWad, symbol, { named: true, protocolFee })}.`;

/**
 * Early exit on a market that caps its gain (SwapCore.earlyExitGainCapped, or not yet known): it only cuts a loss, and
 * a losing exit still pays the expected future loss now plus the fee (Utils.calculateEarlyExitSettlement only caps a
 * buyer-favourable net).
 */
export const earlyExitGainCappedCopy = (earlyExitFeeWad: bigint) =>
  `You can close early from Portfolio, but closing early can only cut a loss: a gain is paid only if you hold to the end. Closing at a loss settles what has built up plus the market's estimate for the time left${
    earlyExitFeeWad > 0n ? `, with a fee of ${fractionPct(earlyExitFeeWad)} of that added` : ""
  }.`;
