/**
 * Display helpers for the bet page. Pure (no React), so the tsx test covers them. Dates are always UTC: rounds are defined
 * in UTC (12:00 UTC lock), and a fixed zone keeps the server and client renders identical.
 */
import { BetStatus, CHECKPOINT_WINDOW, RefundReason, WAD } from "./math";

/** A WAD multiple as "1.97×", floored to hundredths so a quote never reads higher than it pays; "—" when none. */
export const formatMultiple = (wad: bigint | null | undefined): string => {
  if (wad === null || wad === undefined) return "—";
  const hundredths = (wad * 100n) / WAD;
  return `${hundredths / 100n}.${(hundredths % 100n).toString().padStart(2, "0")}×`;
};

/**
 * Token base units as "1,234.56", truncated (never rounded up) to `maxFraction` decimals so a payout never reads
 * higher than it pays. "--" while the decimals are unknown.
 */
export const formatAmount = (value: bigint | undefined, decimals: number | undefined, maxFraction = 2): string => {
  if (value === undefined || decimals === undefined) return "--";
  const keep = Math.min(maxFraction, decimals);
  const scale = 10n ** BigInt(decimals - keep);
  const truncated = value / scale; // floors toward zero; amounts here are never negative
  const whole = truncated / 10n ** BigInt(keep);
  const frac = keep > 0 ? (truncated % 10n ** BigInt(keep)).toString().padStart(keep, "0").replace(/0+$/, "") : "";
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${grouped}.${frac}` : grouped;
};

/** A signed token amount as "+12.5" / "−37.6" (truncated toward zero like formatAmount). */
export const formatSignedAmount = (value: bigint, decimals: number | undefined): string =>
  `${value < 0n ? "−" : "+"}${formatAmount(value < 0n ? -value : value, decimals)}`;

/** WAD APR as "5.123%": three decimals, so moves inside the 0.01-point tie band show. */
export const formatRate = (wad: bigint): string => `${(Number(wad) / 1e16).toFixed(3)}%`;

/** A WAD APR range as "5.100–5.260%". */
export const formatRateRange = (low: bigint, high: bigint): string =>
  `${(Number(low) / 1e16).toFixed(3)}–${(Number(high) / 1e16).toFixed(3)}%`;

/** A signed WAD APR difference in percentage points, as "+0.083 pp" / "−0.012 pp" (1 bp = 0.01 pp). */
export const formatRateDiff = (wad: bigint): string => {
  const abs = wad < 0n ? -wad : wad;
  return `${wad < 0n ? "−" : "+"}${(Number(abs) / 1e16).toFixed(3)} pp`;
};

/** "1 hour" / "3 hours". */
export const hours = (n: number): string => `${n} hour${n === 1 ? "" : "s"}`;

/** The same status words wherever a round or a stake is shown. "Result ready": the round can be settled on-chain now
 *  (the keeper, a market update or a claim does it). "Awaiting reading": its closing hourly reading was missed, so it
 *  settles at the next one. */
export const STATUS_LABEL: Record<BetStatus, string> = {
  open: "Open",
  measuring: "Measuring",
  awaiting: "Awaiting reading",
  settling: "Result ready",
  won: "Won",
  lost: "Lost",
  refund: "Refund",
  claimed: "Claimed",
};

/** Badge style per status. Losing is an outcome, not a fault: neutral, never red. */
export const STATUS_BADGE: Record<BetStatus, string> = {
  open: "badge-primary badge-outline",
  measuring: "badge-ghost",
  awaiting: "badge-ghost",
  settling: "badge-ghost",
  won: "badge-success",
  lost: "badge-ghost",
  refund: "badge-outline",
  claimed: "badge-ghost",
};

/** Why everyone is refunded, in a few words. */
export const refundText = (reason: RefundReason): string => {
  switch (reason) {
    case "curve":
      // Flagged at any checkpoint from lock to the round's closing one; the first of them covers changes since the
      // checkpoint before it (normally an hour before lock). An unreadable curve counts as a change.
      return "Aave's rate curve changed (or couldn't be read) during or just before the measured days";
    case "one-sided":
      return "nobody bet on one side";
    case "outage":
      return "the rate source gave no usable reading for 5 days after the round";
  }
};

const UTC_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

const parts = (unixSeconds: number) => {
  const p: Record<string, string> = {};
  for (const { type, value } of UTC_PARTS.formatToParts(new Date(unixSeconds * 1000))) p[type] = value;
  return p;
};

/** "Fri Oct 9" (UTC). */
export const formatUtcDay = (unixSeconds: number): string => {
  const p = parts(unixSeconds);
  return `${p.weekday} ${p.month} ${p.day}`;
};

/** The checkpoint window of `hour` as "13:00–13:20 UTC". */
export const formatReadingWindow = (hour: number): string => {
  const p = parts(hour);
  const end = parts(hour + CHECKPOINT_WINDOW);
  return `${p.hour}:${p.minute}–${end.hour}:${end.minute} UTC`;
};

/** "Oct 9, 12:00 UTC". */
export const formatUtcTime = (unixSeconds: number): string => {
  const p = parts(unixSeconds);
  return `${p.month} ${p.day}, ${p.hour}:${p.minute} UTC`;
};

/** Seconds left as "5h 12m 03s" ("12m 03s" under an hour, "0s" when done). */
export const formatCountdown = (secondsLeft: number): string => {
  if (secondsLeft <= 0) return "0s";
  const h = Math.floor(secondsLeft / 3600);
  const m = Math.floor((secondsLeft % 3600) / 60);
  const s = Math.floor(secondsLeft % 60);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}h ${String(m).padStart(2, "0")}m ${ss}s` : `${m}m ${ss}s`;
};
