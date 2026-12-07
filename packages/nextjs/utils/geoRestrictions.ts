/**
 * Pure geolocation-gating logic, shared by the server route (`app/api/geolocation/route.ts`) and the
 * client gate (`useGeoGate` in `contexts/GeolocationContext.tsx`). Kept framework-agnostic (no React,
 * no next) so the sanctions decision has a single source of truth and is unit-testable in isolation.
 */

// User-facing blocked-state labels, plus short forms for tight spots (the phone header), where the
// full sentence would push the page wider than the screen.
export const BLOCKED_LABELS = {
  region: "Region unavailable",
  vpn: "VPN detected. Please disable it to continue.",
  us: "🇺🇸 Not available at this time",
} as const;

const COMPACT_BLOCKED_LABELS: Record<string, string> = {
  [BLOCKED_LABELS.vpn]: "Disable VPN",
  [BLOCKED_LABELS.us]: "🇺🇸 Unavailable",
};

/** Short form of a `blockedLabel` for narrow layouts; unknown labels pass through unchanged. */
export const toCompactBlockedLabel = (label: string): string => COMPACT_BLOCKED_LABELS[label] ?? label;

// Sanctioned jurisdictions, evaluated server-side so the determination can't be tampered with on the
// client. NOTE: the US is intentionally NOT here — it's a separate business restriction handled by
// country code in the UI, not a sanctions block.
export const SANCTIONED_COUNTRIES = new Set([
  // OFAC comprehensively-sanctioned
  "CU", // Cuba
  "IR", // Iran
  "KP", // North Korea
  "SY", // Syria
  // Protocol-policy additions
  "RU", // Russia
  "BY", // Belarus
  "MM", // Myanmar
  "VE", // Venezuela
]);

// Comprehensively-sanctioned sub-national regions of Ukraine, matched (case-insensitively, as a
// substring) against ipinfo's `region` field — e.g. "Crimea", "Sevastopol City", "Donetsk Oblast".
export const SANCTIONED_UA_REGIONS = ["crimea", "sevastopol", "donetsk", "luhansk"];

// All officially-assigned ISO 3166-1 alpha-2 codes. The gate is fail-closed: a location must be a
// recognized country to be allowed, so provider sentinels ("XX") and malformed codes never pass.
// prettier-ignore
export const ISO_COUNTRY_CODES = new Set([
  "AD","AE","AF","AG","AI","AL","AM","AO","AQ","AR","AS","AT","AU","AW","AX","AZ",
  "BA","BB","BD","BE","BF","BG","BH","BI","BJ","BL","BM","BN","BO","BQ","BR","BS","BT","BV","BW","BY","BZ",
  "CA","CC","CD","CF","CG","CH","CI","CK","CL","CM","CN","CO","CR","CU","CV","CW","CX","CY","CZ",
  "DE","DJ","DK","DM","DO","DZ",
  "EC","EE","EG","EH","ER","ES","ET",
  "FI","FJ","FK","FM","FO","FR",
  "GA","GB","GD","GE","GF","GG","GH","GI","GL","GM","GN","GP","GQ","GR","GS","GT","GU","GW","GY",
  "HK","HM","HN","HR","HT","HU",
  "ID","IE","IL","IM","IN","IO","IQ","IR","IS","IT",
  "JE","JM","JO","JP",
  "KE","KG","KH","KI","KM","KN","KP","KR","KW","KY","KZ",
  "LA","LB","LC","LI","LK","LR","LS","LT","LU","LV","LY",
  "MA","MC","MD","ME","MF","MG","MH","MK","ML","MM","MN","MO","MP","MQ","MR","MS","MT","MU","MV","MW","MX","MY","MZ",
  "NA","NC","NE","NF","NG","NI","NL","NO","NP","NR","NU","NZ",
  "OM",
  "PA","PE","PF","PG","PH","PK","PL","PM","PN","PR","PS","PT","PW","PY",
  "QA",
  "RE","RO","RS","RU","RW",
  "SA","SB","SC","SD","SE","SG","SH","SI","SJ","SK","SL","SM","SN","SO","SR","SS","ST","SV","SX","SY","SZ",
  "TC","TD","TF","TG","TH","TJ","TK","TL","TM","TN","TO","TR","TT","TV","TW","TZ",
  "UA","UG","UM","US","UY","UZ",
  "VA","VC","VE","VG","VI","VN","VU",
  "WF","WS",
  "YE","YT",
  "ZA","ZM","ZW",
]);

/** True when the resolved location is a sanctioned jurisdiction. Pure; safe on server and client. */
export const isRestricted = (country?: string | null, region?: string | null): boolean => {
  if (!country) return false; // unknown country is handled as fail-closed by the gate
  // Normalize case: providers/future callers may return lower/mixed-case ISO codes, but the sanctions
  // set is uppercase. A case-sensitive miss would set restricted=false, which the dev bypass trusts.
  const code = country.toUpperCase();
  if (SANCTIONED_COUNTRIES.has(code)) return true;
  if (code === "UA" && region) {
    const r = region.toLowerCase();
    return SANCTIONED_UA_REGIONS.some(s => r.includes(s));
  }
  return false;
};

/** ipinfo Privacy Detection signals (the `privacy` object). All optional — fields absent off-plan. */
export interface PrivacySignals {
  vpn?: boolean;
  proxy?: boolean;
  tor?: boolean;
  relay?: boolean;
  hosting?: boolean;
  service?: string;
}

/**
 * Hard-block decision for anonymizing networks, from ipinfo's Privacy Detection signals. Blocks
 * VPN / proxy / Tor. Apple Private Relay (`relay`) is ALLOWED — it preserves the user's country, so the
 * country gate still governs — EXCEPT from Ukraine, where relay's region-coarsening defeats the
 * sub-national Crimea/Donetsk check, so it can't be safely allowed there. `hosting` is intentionally
 * NOT blocked (datacenter IPs false-positive too many legitimate corporate/edge users).
 *
 * Missing signals (`privacy` absent, e.g. off-plan/quota) → false: fail OPEN on the proxy axis. The
 * caller decides whether to alert; the sanctions/US/unknown gate still applies regardless. Pure; safe
 * on server and client.
 */
export const isProxyBlocked = (privacy: PrivacySignals | null | undefined, country?: string | null): boolean => {
  if (!privacy) return false;
  const isUA = (country ?? "").toUpperCase() === "UA";
  return Boolean(privacy.vpn || privacy.proxy || privacy.tor || (privacy.relay && isUA));
};

export type GeoGateStatus = "loading" | "blocked" | "allowed";

export interface GeoGateResult {
  status: GeoGateStatus;
  /** Disabled-button text; null when trading is allowed. */
  blockedLabel: string | null;
  isAllowed: boolean;
}

/**
 * Fail-closed trading gate. Trading is permitted ONLY once geolocation has resolved to a *recognized*,
 * non-restricted, non-US country. While the lookup is in flight it returns "loading"; sanctioned
 * jurisdictions, the US, and any unresolved/unknown/unrecognized location ("XX", malformed codes, null)
 * all fall through to "blocked".
 *
 * @param bypass Explicit dev override. Must be gated by a non-client-controlled build signal upstream
 *   (see GEO_BYPASS_ENABLED in GeolocationContext) so it can't be flipped on by a production user. It
 *   is ignored while loading and never overrides `restricted` — sanctioned jurisdictions stay blocked.
 *   It DOES clear `proxyBlocked`, so a dev on a corporate VPN can still test once resolved.
 * @param proxyBlocked Server-derived (route.ts): the IP was flagged as a VPN/proxy/Tor — or Apple
 *   Private Relay from Ukraine, where relay's region-coarsening defeats the sub-national check. Like
 *   `restricted`, the decision is made server-side and this only turns it into a label.
 */
export const evaluateGeoGate = (
  location: string | null,
  restricted: boolean,
  isLoading: boolean,
  bypass = false,
  proxyBlocked = false,
): GeoGateResult => {
  // Until the lookup resolves we don't know the location — block (showing progress) even with the dev
  // bypass set, so nobody can slip through the loading window before `restricted` is known.
  if (isLoading) return { status: "loading", blockedLabel: "Checking location…", isAllowed: false };

  // Dev bypass allows US/unknown/VPN for testing once resolved, but sanctions are absolute: a
  // restricted jurisdiction is never bypassable.
  if (bypass && !restricted) return { status: "allowed", blockedLabel: null, isAllowed: true };

  // Fail closed: allow only a recognized ISO country that isn't restricted, proxied, or the US.
  // Sentinels ("XX"), malformed codes, and null are not in the allowlist, so they block. Normalize
  // case first — the allowlist is uppercase, so a lower/mixed-case code would otherwise miss it.
  const code = location?.toUpperCase() ?? null;
  const known = code !== null && ISO_COUNTRY_CODES.has(code);
  const isAllowed = !restricted && !proxyBlocked && known && code !== "US";

  // Label priority: sanctions first (never coach a sanctioned user to "disable a VPN"), then the
  // actionable VPN message, then the US notice, then the generic unknown/unrecognized fallback.
  let blockedLabel: string | null = null;
  if (!isAllowed) {
    if (restricted) blockedLabel = BLOCKED_LABELS.region;
    else if (proxyBlocked) blockedLabel = BLOCKED_LABELS.vpn;
    else if (code === "US") blockedLabel = BLOCKED_LABELS.us;
    else blockedLabel = BLOCKED_LABELS.region;
  }

  return { status: isAllowed ? "allowed" : "blocked", blockedLabel, isAllowed };
};
