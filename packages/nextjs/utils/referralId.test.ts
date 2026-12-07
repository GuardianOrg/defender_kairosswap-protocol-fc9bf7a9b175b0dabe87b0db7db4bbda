/**
 * Standalone regression guard for referral ids. No test framework is configured in this package,
 * so this runs directly via tsx: `pnpm test:referral` (from packages/nextjs) or
 * `pnpm --filter @se-2/nextjs test:referral`. Exits non-zero on the first mismatch so it's CI-usable.
 *
 * Two properties: the generator matches the API's port byte for byte (packages/api/src/util/
 * referralId.test.ts pins the same vector — `users.referral_id` is written there and looked up
 * with THIS output), and `extractReferralId` turns whatever a user pastes (a bare code or a
 * referral link) into the bare code without ever changing its case.
 */
import { extractReferralId, generateReferralId, isReferralId } from "./referralId";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

console.log("--- generateReferralId ---");
const WALLET = "0x616074f143306b4CeFe272E546f73044e85C6d6d";
eq("known vector", generateReferralId(WALLET), "MJK7CPLn");
eq("checksum and lowercase spellings agree", generateReferralId(WALLET.toLowerCase()), "MJK7CPLn");
eq("output is a referral id", isReferralId(generateReferralId("0x000000000000000000000000000000000000dEaD")), true);

console.log("--- extractReferralId ---");
eq("bare code", extractReferralId("MJK7CPLn"), "MJK7CPLn");
eq("bare code, surrounding whitespace", extractReferralId("  MJK7CPLn\n"), "MJK7CPLn");
eq("case preserved", extractReferralId("mjk7cpln"), "mjk7cpln");
eq("full link", extractReferralId("https://kairosswap.com?rid=MJK7CPLn"), "MJK7CPLn");
eq("link with path and trailing slash", extractReferralId("https://kairosswap.com/?rid=MJK7CPLn"), "MJK7CPLn");
eq("link with www + market path", extractReferralId("https://www.kairosswap.com/market/0xabc?rid=MJK7CPLn"), "MJK7CPLn");
eq("link, rid not first param", extractReferralId("https://kairosswap.com/?utm_source=x&rid=MJK7CPLn"), "MJK7CPLn");
eq("link, rid followed by another param", extractReferralId("https://kairosswap.com/?rid=MJK7CPLn&utm=1"), "MJK7CPLn");
eq("link, rid followed by a hash", extractReferralId("https://kairosswap.com/?rid=MJK7CPLn#markets"), "MJK7CPLn");
eq("scheme-less link", extractReferralId("kairosswap.com?rid=MJK7CPLn"), "MJK7CPLn");
eq("link split by a pasted line break", extractReferralId("https://kairosswap.com?rid=MJK7\nCPLn"), "MJK7CPLn");
eq("dashed code is not a referral id", extractReferralId("KAIROS-ABCD-EFGH"), null);
eq("7-char rid is rejected", extractReferralId("https://kairosswap.com?rid=MJK7CPL"), null);
eq("9-char rid is rejected", extractReferralId("https://kairosswap.com?rid=MJK7CPLn9"), null);
eq("rid with non-base62 char is rejected", extractReferralId("https://kairosswap.com?rid=MJK7CPL_"), null);
eq("empty", extractReferralId(""), null);
eq("garbage", extractReferralId("hello world"), null);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall referral id checks passed");
