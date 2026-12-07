/**
 * Regression guard for the referral id generator. No test framework is configured in this
 * package, so this runs directly via tsx: `pnpm --filter @se-2/api test`. Exits non-zero on the
 * first mismatch so it's CI-usable.
 *
 * The property under test: this server-side port produces exactly the code the frontend shows
 * the user (packages/nextjs/utils/referralId.ts — mirrored in utils/referralId.test.ts there).
 * `users.referral_id` is written from THIS function and looked up with the frontend's output,
 * so any drift between the two ports would make every referral code stop resolving.
 */
import { generateReferralId } from "./referralId";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

// Known vector (Vince's wallet, 2026-09-21).
const WALLET = "0x616074f143306b4CeFe272E546f73044e85C6d6d";
eq("known vector", generateReferralId(WALLET), "MJK7CPLn");
eq("checksum and lowercase spellings agree", generateReferralId(WALLET.toLowerCase()), generateReferralId(WALLET));
eq("always 8 chars", generateReferralId("0x0000000000000000000000000000000000000000").length, 8);
eq("base62 only", /^[0-9A-Za-z]{8}$/.test(generateReferralId("0x000000000000000000000000000000000000dEaD")), true);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall referral id checks passed");
