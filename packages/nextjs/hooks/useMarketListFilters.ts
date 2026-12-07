"use client";

import { useCallback } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { MARKET_PROTOCOL_QUERY_KEY, normalizeProtocolKey } from "~~/utils/marketProtocol";

/**
 * The markets list's filters, held in the URL so every combination is a deep link:
 *   ?market=morpho   protocol (first word of the oracle description, see utils/marketProtocol)
 *   ?term=30d        swap term (d / h / m / s suffix; a bare number is seconds)
 *   ?token=usdc      collateral token — lowercased symbol, or the token address
 *   ?side=long       rate direction (long | short)
 * `?chain=` is owned by useChainUrlSync and is preserved on every write. A filter at "all" drops
 * its param. Values are read straight from the URL, so back/forward and pasted links just work.
 */
export const MARKET_FILTER_QUERY_KEYS = {
  protocol: MARKET_PROTOCOL_QUERY_KEY,
  term: "term",
  token: "token",
  side: "side",
} as const;

export type RateDirection = "all" | "long" | "short";

const TERM_UNITS: [number, string][] = [
  [86400, "d"],
  [3600, "h"],
  [60, "m"],
  [1, "s"],
];

/** Swap term (seconds) → URL value: 2592000 → "30d". */
export const termParamValue = (seconds: number): string => {
  const [size, suffix] = TERM_UNITS.find(([s]) => seconds % s === 0) ?? [1, "s"];
  return `${seconds / size}${suffix}`;
};

/** URL value → swap term in seconds, or null when absent/malformed. */
export const parseTermParam = (raw: string | null): number | null => {
  const m = raw
    ?.trim()
    .toLowerCase()
    .match(/^(\d+)([dhms]?)$/);
  if (!m) return null;
  const size = TERM_UNITS.find(([, suffix]) => suffix === (m[2] || "s"))![0];
  const seconds = Number(m[1]) * size;
  return seconds > 0 ? seconds : null;
};

export function useMarketListFilters() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const protocol = normalizeProtocolKey(searchParams.get(MARKET_FILTER_QUERY_KEYS.protocol));
  const termSeconds = parseTermParam(searchParams.get(MARKET_FILTER_QUERY_KEYS.term));
  const token = searchParams.get(MARKET_FILTER_QUERY_KEYS.token)?.trim().toLowerCase() || null;
  const sideRaw = searchParams.get(MARKET_FILTER_QUERY_KEYS.side)?.trim().toLowerCase();
  const side: RateDirection = sideRaw === "long" || sideRaw === "short" ? sideRaw : "all";

  /** Set (or with null, clear) one filter param, keeping every other param. */
  const setParam = useCallback(
    (key: string, value: string | null) => {
      // Read the live URL rather than the render's searchParams: useChainUrlSync may have rewritten
      // ?chain= since this render, and a stale snapshot would revert it.
      const params = new URLSearchParams(window.location.search);
      if (value === null) params.delete(key);
      else params.set(key, value);
      const qs = params.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [router, pathname],
  );

  return { protocol, termSeconds, token, side, setParam };
}
