import { SECONDS_IN_YEAR, WAD } from "../constants";

/**
 * Normalise an oracle reading to WAD (Utils.normalizeToWadSigned). Oracles report 18 to 27
 * decimals; bigint division truncates toward zero, matching Solidity's signed division.
 */
export const normalizeToWad = (value: bigint, decimals: number): bigint => {
  if (!Number.isInteger(decimals) || decimals < 0) throw new RangeError(`invalid decimals: ${decimals}`);
  if (decimals > 18) return value / 10n ** BigInt(decimals - 18);
  if (decimals < 18) return value * 10n ** BigInt(18 - decimals);
  return value;
};

/**
 * WAD rate → percent as a number (5e16 → 5). Lossy (float); for display and charts only.
 * Rates are signed, so a negative result is a real reading, not an error.
 */
export const wadToPercent = (rate: bigint): number => {
  // Split so values beyond 2^53 keep 1e-12 % precision instead of rounding the whole value.
  const whole = rate / 10n ** 16n;
  const frac = rate % 10n ** 16n;
  return Number(whole) + Number(frac) / 1e16;
};

/** Percent → WAD rate ("4.25" or 4.25 → 4.25e16). Exact for decimal strings up to 16 places. */
export const percentToWad = (percent: string | number): bigint => {
  const s = typeof percent === "number" ? percent.toString() : percent.trim();
  const m = /^(-)?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new RangeError(`invalid percent: ${percent}`);
  const frac = (m[3] ?? "").padEnd(16, "0");
  if (frac.length > 16) throw new RangeError(`percent has more than 16 decimal places: ${percent}`);
  const value = BigInt(m[2] || "0") * 10n ** 16n + BigInt(frac);
  return m[1] ? -value : value;
};

/** Format a WAD rate as a percentage string, e.g. formatRate(4.25e16) → "4.25%". */
export const formatRate = (rate: bigint, fractionDigits = 2): string => `${wadToPercent(rate).toFixed(fractionDigits)}%`;

/** Simple interest over a term: amount × rate × term / year (floor). Rate WAD, term seconds. */
export const simpleInterest = (amount: bigint, rate: bigint, term: bigint): bigint =>
  (amount * rate * term) / (WAD * SECONDS_IN_YEAR);

