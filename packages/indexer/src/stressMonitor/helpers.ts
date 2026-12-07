import { formatUnits } from "viem";
import { slackLogger } from "../lib/slackLogger";

const tokenAmountFmt = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function addr(address: string): string {
  return address.toLowerCase();
}

export function withErrorLogging<T extends (...args: any[]) => Promise<void>>(
  handlerName: string,
  fn: T,
): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (error) {
      slackLogger.error(error, handlerName);
      throw error;
    }
  }) as T;
}

/** Render a bigint percentage with two decimal places, e.g. "27.35%". */
export function formatPct(num: bigint, den: bigint): string {
  if (den === 0n) return "n/a";
  // Basis points (1% = 100 bps) give two decimal places of precision.
  const bps = (num * 10000n) / den;
  const whole = bps / 100n;
  const frac = bps % 100n;
  return `${whole}.${frac.toString().padStart(2, "0")}%`;
}

/**
 * Render a raw token amount (smallest units) as a human-readable decimal string
 * with thousands separators and two decimal places, e.g. 8613820879 @ 6 decimals
 * → "8,613.82". The raw integer is still kept in the alert's `details` payload
 * for machine consumers; this is purely for the Slack message.
 *
 * When `decimals` is unknown (null/undefined — e.g. no `marketToken` row) the
 * raw integer is returned with a "(raw)" marker rather than guessing a scale.
 * Guessing (e.g. defaulting to 18) would silently mis-display a 6-decimal token
 * by a factor of 1e12, which is worse than an obviously-unscaled number.
 */
export function formatTokenAmount(raw: bigint, decimals: number | null | undefined): string {
  if (decimals == null) return `${raw.toString()} (raw — token decimals unknown)`;
  return tokenAmountFmt.format(Number(formatUnits(raw, decimals)));
}
