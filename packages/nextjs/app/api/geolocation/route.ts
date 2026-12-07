import { NextRequest, NextResponse } from "next/server";
import { isProxyBlocked, isRestricted } from "~~/utils/geoRestrictions";
import { isAllowedOrigin } from "~~/utils/isAllowedOrigin";
import { createRateLimiter } from "~~/utils/rateLimiter";
import { getTrustedClientIp } from "~~/utils/trustedClientIp";

// VPN/proxy detection requires ipinfo's Privacy Detection plan (the `privacy` object on the response).
// Keep this OFF until that plan is live: while off we never read `privacy`, so we don't derive
// `proxyBlocked` from missing data or alert on a signal that is expected-absent. Flip to "true" only
// once the token actually returns `privacy`.
const VPN_DETECTION_ENABLED = process.env.VPN_DETECTION_ENABLED === "true";

// Slack webhook for the "privacy signal unexpectedly missing" alert (plan downgrade / quota blown).
// Optional — if unset, the alert is simply skipped.
const SLACK_WEBHOOK_URL = process.env.SLACK_GEO_ALERT_WEBHOOK_URL;

type GeoVerdict = { country: string | null; restricted: boolean; proxyBlocked: boolean };

// Per-instance cache of the resolved verdict, keyed by client IP. Amplify runs this route on Lambda,
// so each warm container has its own Map (partial, not shared) — that's fine; it's a cost/latency
// optimization over hitting ipinfo on every page load, not a correctness mechanism. The 15-min TTL
// balances ipinfo spend against unblock latency: disabling a VPN changes the client IP, so the new IP
// misses the cache and is re-evaluated immediately.
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX_ENTRIES = 10_000;
const geoCache = new Map<string, { verdict: GeoVerdict; expiresAt: number }>();

const cacheGet = (ip: string): GeoVerdict | null => {
  const hit = geoCache.get(ip);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    geoCache.delete(ip);
    return null;
  }
  return hit.verdict;
};

const cacheSet = (ip: string, verdict: GeoVerdict) => {
  // Bound memory against IP churn: drop expired entries when full, then hard-reset if still over
  // (cheap and rare). Without this an attacker rotating IPs could grow the Map unbounded.
  if (geoCache.size >= CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of geoCache) if (v.expiresAt <= now) geoCache.delete(k);
    if (geoCache.size >= CACHE_MAX_ENTRIES) geoCache.clear();
  }
  geoCache.set(ip, { verdict, expiresAt: Date.now() + CACHE_TTL_MS });
};

// Throttle the privacy-missing alert to at most once per hour. The cooldown is per warm instance, so
// on serverless this can mean a few/hour under concurrency — acceptable for an alarm whose whole point
// is "something systemic broke." Cache hits also suppress it, since they never re-hit ipinfo.
const ALERT_COOLDOWN_MS = 60 * 60 * 1000;
let lastPrivacyAlertAt = 0;

// Origin/Referer is forgeable by any non-browser client, so it does not stop someone burning our
// paid ipinfo quota (or using this as a free geo-lookup oracle) by rotating addresses. A legitimate
// client calls this once per page load and is then served from the 15-min cache, so 30/min per
// trusted IP is generous. Keyed on the trusted IP — keying on a spoofable one is decorative.
const rateLimiter = createRateLimiter({ windowMs: 60_000, max: 30 });

const alertPrivacyMissing = async () => {
  if (!SLACK_WEBHOOK_URL) return;
  if (Date.now() - lastPrivacyAlertAt < ALERT_COOLDOWN_MS) return;
  lastPrivacyAlertAt = Date.now();

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 3_000);
  try {
    await fetch(SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text:
          "⚠️ geolocation: VPN_DETECTION_ENABLED is on but ipinfo returned no `privacy` object. " +
          "VPN/proxy detection is failing OPEN (the sanctions/US/unknown gate still applies). " +
          "Check the ipinfo plan/quota.",
      }),
      signal: controller.signal,
    });
  } catch {
    // Best-effort — never let alerting break the geo response.
  } finally {
    clearTimeout(timeoutId);
  }
};

export async function GET(request: NextRequest) {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  if (!isAllowedOrigin(origin, referer)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Resolve the client IP from the TRUSTED x-forwarded-for position, not the leftmost (spoofable)
  // one. Two things depended on that: the address we ask ipinfo about — i.e. the address the geo
  // gate is derived from — and the cache key, which an attacker could otherwise seed with a chosen
  // verdict. `getTrustedClientIp` also guarantees the result is a syntactically valid IP literal,
  // which is what keeps the interpolation below safe (see the URL construction).
  const ip = getTrustedClientIp(request.headers);
  // Without the client's address ipinfo would locate our own server (a US region). Report unknown
  // instead: the trading gate and analytics both fail closed on an unknown country.
  if (!ip && process.env.NEXT_PUBLIC_ENV !== "localhost") {
    return NextResponse.json({ error: "Client address unavailable" }, { status: 502 });
  }

  if (rateLimiter.check(ip ?? "unknown")) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }

  const ipinfoToken = process.env.IPINFO_TOKEN;
  if (!ipinfoToken) {
    return NextResponse.json({ error: "Geolocation not configured" }, { status: 503 });
  }

  // Serve a fresh cached verdict to avoid an ipinfo call on every page load.
  if (ip) {
    const cached = cacheGet(ip);
    if (cached) return NextResponse.json(cached);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5_000);

  try {
    // `ip` is either null or a validated IP literal, so it cannot introduce path segments. We still
    // encode it: this URL carries our ipinfo API token, and an unvalidated value here could add
    // `../` segments to redirect the authenticated request to a different ipinfo endpoint, or a `#`
    // to truncate the token out of the request entirely.
    const url = ip
      ? `https://ipinfo.io/${encodeURIComponent(ip)}/json?token=${encodeURIComponent(ipinfoToken)}`
      : `https://ipinfo.io/json?token=${encodeURIComponent(ipinfoToken)}`;

    const response = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);

    if (!response.ok) {
      return NextResponse.json({ error: "Failed to fetch location" }, { status: 502 });
    }

    const data = await response.json();
    const country: string | null = data.country ?? null;

    // ipinfo's Privacy Detection bundle (`data.privacy`) is returned on the core endpoint for plans
    // that include it. When the flag is off we never read it; the proxy decision + UA-relay rule live
    // in the pure, unit-tested isProxyBlocked helper.
    let proxyBlocked = false;
    if (VPN_DETECTION_ENABLED) {
      if (!data.privacy) {
        // Expected-present signal missing → plan/quota issue. isProxyBlocked fails open; we alert
        // (throttled) so the gap is visible. The sanctions/US/unknown gate still applies.
        await alertPrivacyMissing();
      } else {
        proxyBlocked = isProxyBlocked(data.privacy, country);
      }
    }

    const verdict: GeoVerdict = { country, restricted: isRestricted(data.country, data.region), proxyBlocked };
    if (ip) cacheSet(ip, verdict);
    return NextResponse.json(verdict);
  } catch {
    clearTimeout(timeoutId);
    return NextResponse.json({ error: "Geolocation unavailable" }, { status: 502 });
  }
}
