/**
 * Term demand capture: every fixed-rate term picked on /borrow — live or "coming soon" — is posted
 * to the API's `term_preferences` upsert, so longer-term markets can be prioritised by demand.
 */
import { API_BASE } from "~~/utils/apiBase";

export const TERM_PREFERENCES_URL = `${API_BASE}/term-preferences`;

const DAY = 86_400;

/** Terms offered behind the "Longer" button; none has a live market yet. */
export const LONGER_TERMS = [
  { days: 180, label: "6 months" },
  { days: 365, label: "1 year" },
  { days: 730, label: "2 years" },
] as const;

export const termDaysOf = (seconds: number) => Math.round(seconds / DAY);

export interface TermPreferencePayload {
  address: string | null;
  chainId: number;
  asset: string;
  assetSymbol: string;
  termDays: number;
  available: boolean;
  surface: string;
}

// Keys recorded after a 2xx, so a click that failed (429/500/network) is retried on the next click
// while repeat clicks on the same term in one page load don't re-post.
const reported = new Set<string>();
const inFlight = new Set<string>();

/** Fire-and-forget POST. Never throws — telemetry must never surface in the widget. */
export const reportTermPreference = async (payload: TermPreferencePayload): Promise<void> => {
  const key = [payload.address ?? "", payload.chainId, payload.asset.toLowerCase(), payload.termDays].join(":");
  if (reported.has(key) || inFlight.has(key)) return;
  inFlight.add(key);
  try {
    const response = await fetch(TERM_PREFERENCES_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    });
    if (response.ok) reported.add(key);
  } catch {
    // Telemetry only.
  } finally {
    inFlight.delete(key);
  }
};
