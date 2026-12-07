/**
 * util/referralBindings: the `before` parameter, its DATETIME form, and the row → binding mapping
 * behind GET /internal/referral-bindings and export:referral-bindings. Runs directly via tsx as
 * part of `pnpm --filter @se-2/api test`; exits non-zero on any failure.
 */
import type { Pool } from "mysql2/promise";
import {
  MAX_BEFORE_AHEAD_SECONDS,
  MIN_BEFORE,
  REFERRAL_BINDINGS_SQL,
  fetchReferralBindings,
  parseBefore,
  toReferralBinding,
  toUtcDatetime,
} from "./referralBindings";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};
const throws = (label: string, fn: () => unknown) => {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  eq(label, threw, true);
};

const NOW = 1_793_836_800; // 2026-11-05T00:00:00Z

// parseBefore
eq("before: now", parseBefore(String(NOW), NOW), NOW);
eq("before: 2024-01-01 is the floor", parseBefore(String(MIN_BEFORE), NOW), MIN_BEFORE);
eq("before: just under the floor", parseBefore(String(MIN_BEFORE - 1), NOW), null);
eq("before: now + 400 days is the ceiling", parseBefore(String(NOW + MAX_BEFORE_AHEAD_SECONDS), NOW), NOW + MAX_BEFORE_AHEAD_SECONDS);
eq("before: past the ceiling", parseBefore(String(NOW + MAX_BEFORE_AHEAD_SECONDS + 1), NOW), null);
eq("before: milliseconds are out of range", parseBefore(String(NOW * 1000), NOW), null);
eq("before: missing", parseBefore(undefined, NOW), null);
eq("before: empty", parseBefore("", NOW), null);
eq("before: exponent", parseBefore("1.8e9", NOW), null);
eq("before: decimal", parseBefore(`${NOW}.5`, NOW), null);
eq("before: negative", parseBefore(`-${NOW}`, NOW), null);
eq("before: padded", parseBefore(` ${NOW}`, NOW), null);
eq("before: repeated query param (array)", parseBefore([String(NOW), String(NOW)], NOW), null);
eq("before: a number, not a string", parseBefore(NOW, NOW), null);

// toUtcDatetime
eq("datetime: epoch", toUtcDatetime(0), "1970-01-01 00:00:00");
eq("datetime: 2024-01-01", toUtcDatetime(MIN_BEFORE), "2024-01-01 00:00:00");
eq("datetime: seconds kept", toUtcDatetime(NOW + 3_723), "2026-11-05 01:02:03");

// toReferralBinding
const CHECKSUMMED = "0x616074f143306b4CeFe272E546f73044e85C6d6d";
eq(
  "row: sign-up binding, wallets lowercased",
  toReferralBinding({
    friend: CHECKSUMMED,
    referrer: "0xABCDEFabcdef0000000000000000000000000001",
    referrer_code: "MJK7CPLn",
    signed_up_at: NOW,
  }),
  {
    friend: CHECKSUMMED.toLowerCase(),
    referrer: "0xabcdefabcdef0000000000000000000000000001",
    referrerCode: "MJK7CPLn",
    signedUpAt: NOW,
  },
);
eq(
  "row: code owned by nobody → referrer null; code kept verbatim",
  toReferralBinding({ friend: CHECKSUMMED, referrer: null, referrer_code: "mjk7cpln", signed_up_at: NOW }),
  { friend: CHECKSUMMED.toLowerCase(), referrer: null, referrerCode: "mjk7cpln", signedUpAt: NOW },
);
eq(
  "row: BIGINT column as a string",
  toReferralBinding({ friend: "0x1", referrer: "0x2", referrer_code: "AAAAAAAA", signed_up_at: String(NOW) }),
  { friend: "0x1", referrer: "0x2", referrerCode: "AAAAAAAA", signedUpAt: NOW },
);
throws("row: non-integer timestamp throws", () =>
  toReferralBinding({ friend: "0x1", referrer: null, referrer_code: "AAAAAAAA", signed_up_at: "nope" }),
);

// fetchReferralBindings: one query, `before` as a UTC DATETIME, rows mapped in order.
async function fetchCase(): Promise<void> {
  const calls: Array<{ sql: string; params: unknown }> = [];
  const pool = {
    query: async (sql: string, params: unknown) => {
      calls.push({ sql, params });
      return [
        [
          { friend: "0xAA", referrer: "0xBB", referrer_code: "AAAAAAAA", signed_up_at: 1 },
          { friend: "0xCC", referrer: null, referrer_code: "ZZZZZZZZ", signed_up_at: 2 },
        ],
        [],
      ];
    },
  } as unknown as Pick<Pool, "query">;
  const bindings = await fetchReferralBindings(pool, { before: NOW });
  eq("fetch: one query", calls.length, 1);
  eq("fetch: the shared SQL", calls[0]?.sql, REFERRAL_BINDINGS_SQL);
  eq("fetch: before bound as a UTC DATETIME", calls[0]?.params, ["2026-11-05 00:00:00"]);
  eq("fetch: rows mapped in order", bindings, [
    { friend: "0xaa", referrer: "0xbb", referrerCode: "AAAAAAAA", signedUpAt: 1 },
    { friend: "0xcc", referrer: null, referrerCode: "ZZZZZZZZ", signedUpAt: 2 },
  ]);
}

fetchCase()
  .then(() => {
    if (failures > 0) {
      console.error(`\n${failures} failure(s)`);
      process.exit(1);
    }
    console.log("\nall referral binding checks passed");
  })
  .catch(err => {
    console.error(err);
    process.exit(1);
  });
