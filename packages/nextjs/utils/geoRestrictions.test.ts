/**
 * Standalone regression guard for the geolocation gate logic. No test framework is configured in this
 * package, so this runs directly via tsx: `pnpm test:geo` (from packages/nextjs) or
 * `pnpm --filter @se-2/nextjs test:geo`. Exits non-zero on the first mismatch so it's CI-usable.
 *
 * Covers the compliance-critical surface: the sanctioned-jurisdiction denylist (incl. Ukraine sub-
 * regions) and the fail-closed gate derivation (loading / US / sanctioned / unknown / dev).
 */
import { evaluateGeoGate, isProxyBlocked, isRestricted } from "./geoRestrictions";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

console.log("--- isRestricted(country, region) ---");
eq("US", isRestricted("US"), false);
eq("GB", isRestricted("GB"), false);
eq("IR", isRestricted("IR"), true);
eq("CU", isRestricted("CU"), true);
eq("KP", isRestricted("KP"), true);
eq("SY", isRestricted("SY"), true);
eq("RU", isRestricted("RU"), true);
eq("BY", isRestricted("BY"), true);
eq("MM", isRestricted("MM"), true);
eq("VE", isRestricted("VE"), true);
eq("UA + Crimea", isRestricted("UA", "Crimea"), true);
eq("UA + Sevastopol City", isRestricted("UA", "Sevastopol City"), true);
eq("UA + Donetsk Oblast", isRestricted("UA", "Donetsk Oblast"), true);
eq("UA + Luhansk Oblast", isRestricted("UA", "Luhansk Oblast"), true);
eq("UA + Kyiv City (allowed)", isRestricted("UA", "Kyiv City"), false);
eq("UA + no region", isRestricted("UA", undefined), false);
eq("null country", isRestricted(null, "Crimea"), false);
// Case-insensitive: providers/future callers may return lower/mixed-case ISO codes.
eq("ir (lowercase)", isRestricted("ir"), true);
eq("Ru (mixed case)", isRestricted("Ru"), true);
eq("ua + crimea (lowercase)", isRestricted("ua", "crimea"), true);

console.log("\n--- evaluateGeoGate(location, restricted, isLoading) ---");
eq("loading", evaluateGeoGate(null, false, true), {
  status: "loading",
  blockedLabel: "Checking location…",
  isAllowed: false,
});
eq("allowed GB", evaluateGeoGate("GB", false, false), { status: "allowed", blockedLabel: null, isAllowed: true });
eq("US", evaluateGeoGate("US", false, false), {
  status: "blocked",
  blockedLabel: "🇺🇸 Not available at this time",
  isAllowed: false,
});
eq("sanctioned IR", evaluateGeoGate("IR", true, false), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
eq("Crimea (UA restricted)", evaluateGeoGate("UA", true, false), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
eq("unknown/error (null)", evaluateGeoGate(null, false, false), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
// Fail closed: provider sentinel "XX" and malformed codes are not recognized countries → blocked.
eq("sentinel XX blocked", evaluateGeoGate("XX", false, false), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
eq("malformed code blocked", evaluateGeoGate("ZZ", false, false), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
// Bypass is ignored during the loading window — can't slip through before restricted is known.
eq("bypass ignored while loading", evaluateGeoGate("US", false, true, true), {
  status: "loading",
  blockedLabel: "Checking location…",
  isAllowed: false,
});
// Explicit dev bypass allows US / unknown for local testing once resolved, but only via the flag.
eq("dev bypass (US)", evaluateGeoGate("US", false, false, true), {
  status: "allowed",
  blockedLabel: null,
  isAllowed: true,
});
eq("dev bypass (null)", evaluateGeoGate(null, false, false, true), {
  status: "allowed",
  blockedLabel: null,
  isAllowed: true,
});
// Sanctions are NOT bypassable — restricted stays blocked even with the dev flag set.
eq("dev bypass cannot unblock sanctioned country", evaluateGeoGate("RU", true, false, true), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
eq("dev bypass cannot unblock Crimea", evaluateGeoGate("UA", true, false, true), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
// Defense-in-depth: a sanctioned flag wins even alongside a country code (restricted never overlaps US).
eq("restricted beats label", evaluateGeoGate("RU", true, false), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
// Case-insensitive ISO checks (lower/mixed-case codes resolve the same as uppercase).
eq("allowed gb (lowercase)", evaluateGeoGate("gb", false, false), {
  status: "allowed",
  blockedLabel: null,
  isAllowed: true,
});
eq("us (lowercase) blocked", evaluateGeoGate("us", false, false), {
  status: "blocked",
  blockedLabel: "🇺🇸 Not available at this time",
  isAllowed: false,
});
// End-to-end regression for the case-normalization gap: a lowercase sanctioned code must stay blocked
// even with the dev bypass on — isRestricted normalizes, so evaluateGeoGate receives restricted=true.
eq("dev bypass cannot unblock lowercase sanctioned (ir)", evaluateGeoGate("ir", isRestricted("ir"), false, true), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});

console.log("\n--- isProxyBlocked(privacy, country) ---");
eq("vpn blocked", isProxyBlocked({ vpn: true }, "GB"), true);
eq("proxy blocked", isProxyBlocked({ proxy: true }, "GB"), true);
eq("tor blocked", isProxyBlocked({ tor: true }, "GB"), true);
// hosting is intentionally NOT a hard block (datacenter false positives).
eq("hosting-only allowed", isProxyBlocked({ hosting: true }, "GB"), false);
eq("clean (all false) allowed", isProxyBlocked({}, "GB"), false);
// Apple Private Relay: allowed from a normal country, blocked from UA (region-coarsening gap).
eq("relay non-UA allowed", isProxyBlocked({ relay: true }, "GB"), false);
eq("relay UA blocked", isProxyBlocked({ relay: true }, "UA"), true);
eq("relay ua (lowercase) blocked", isProxyBlocked({ relay: true }, "ua"), true);
eq("vpn from UA blocked", isProxyBlocked({ vpn: true }, "UA"), true);
// Missing signal (off-plan/quota) → fail OPEN on the proxy axis; caller alerts.
eq("missing privacy → false", isProxyBlocked(null, "GB"), false);
eq("undefined privacy → false", isProxyBlocked(undefined, "GB"), false);

console.log("\n--- evaluateGeoGate proxyBlocked (VPN / proxy / Tor) ---");
// VPN from an otherwise-allowed country → actionable VPN label.
eq("proxy from allowed GB", evaluateGeoGate("GB", false, false, false, true), {
  status: "blocked",
  blockedLabel: "VPN detected. Please disable it to continue.",
  isAllowed: false,
});
// Sanctions take label priority over the VPN message (never coach a sanctioned user to disable a VPN).
eq("proxy + sanctioned → region label", evaluateGeoGate("RU", true, false, false, true), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
// VPN takes priority over the US notice: apparent country is the exit node; disabling reveals the real one.
eq("proxy + US → VPN label", evaluateGeoGate("US", false, false, false, true), {
  status: "blocked",
  blockedLabel: "VPN detected. Please disable it to continue.",
  isAllowed: false,
});
// Dev bypass clears proxyBlocked (a dev on a corporate VPN can still test once resolved)…
eq("dev bypass clears proxy", evaluateGeoGate("GB", false, false, true, true), {
  status: "allowed",
  blockedLabel: null,
  isAllowed: true,
});
// …but never sanctions, even when also proxied.
eq("dev bypass cannot unblock sanctioned even if proxied", evaluateGeoGate("RU", true, false, true, true), {
  status: "blocked",
  blockedLabel: "Region unavailable",
  isAllowed: false,
});
// proxyBlocked defaults to false → existing 3/4-arg callers are unchanged.
eq("default proxy arg → allowed GB unchanged", evaluateGeoGate("GB", false, false), {
  status: "allowed",
  blockedLabel: null,
  isAllowed: true,
});

console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
process.exit(failures === 0 ? 0 : 1);
