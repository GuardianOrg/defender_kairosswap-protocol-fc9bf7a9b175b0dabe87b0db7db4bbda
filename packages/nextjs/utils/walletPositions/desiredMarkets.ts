/**
 * Demand capture: a detected position with no matching market is posted (once per page load
 * per wallet/venue/asset/side) to the API's `desired_markets` upsert, so market creation can be
 * prioritised by what connected wallets actually hold. Pure helpers live in demand.ts.
 */
import { useEffect } from "react";
import {
  type DesiredMarketPayload,
  type PositionWithMatch,
  aggregateDesiredMarkets,
  desiredMarketKey,
  passesDustFilter,
} from "./demand";
import { API_BASE } from "~~/utils/apiBase";

export type { DesiredMarketPayload, PositionWithMatch } from "./demand";

export const DESIRED_MARKETS_URL = `${API_BASE}/desired-markets`;

/** Where the detection happened — a column in desired_markets so other surfaces can reuse the endpoint. */
export const FIX_RATE_SURFACE = "fix-rate";

// Key → whether the report that landed carried a USD figure. A priced report is final for the
// page load; an unpriced one may be upgraded once prices arrive (the server upsert refreshes
// the row). Keys are only recorded after a 2xx, so a 429/500 or a network error retries on the
// next render pass instead of silently dropping the position for the rest of the session.
const reported = new Map<string, boolean>();
const inFlight = new Set<string>();

/** Fire-and-forget POST. Never throws; the server dedupes across page loads via its unique key. */
export const reportDesiredMarket = async (payload: DesiredMarketPayload): Promise<void> => {
  const key = desiredMarketKey(payload);
  const priced = payload.amountUsd !== null;
  const prior = reported.get(key);
  if (prior === true || (prior === false && !priced) || inFlight.has(key)) return;
  inFlight.add(key);
  try {
    const response = await fetch(DESIRED_MARKETS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    // fetch resolves on 429/500 too — only a 2xx means a row was written.
    if (response.ok) reported.set(key, priced);
  } catch {
    // Telemetry only — a failed report must never surface in the widget.
  } finally {
    inFlight.delete(key);
  }
};

/**
 * Report every unmatched, non-dust position group once `ready`: the scan, the market list AND the
 * token-price fetch have settled. Before the first two, everything looks unmatched; before the
 * third, every report would go out unpriced (a later priced pass can upgrade it, but only if the
 * server accepted the first — waiting is cheaper than a second round trip).
 */
export const useReportUnmatchedPositions = (params: {
  address: string | undefined;
  entries: PositionWithMatch[];
  ready: boolean;
  priceByToken: Map<string, number>;
  surface?: string;
}) => {
  const { address, entries, ready, priceByToken, surface = FIX_RATE_SURFACE } = params;
  useEffect(() => {
    if (!ready || !address) return;
    for (const payload of aggregateDesiredMarkets(address, entries, priceByToken, surface)) {
      if (passesDustFilter(payload)) void reportDesiredMarket(payload);
    }
  }, [ready, address, entries, priceByToken, surface]);
};
