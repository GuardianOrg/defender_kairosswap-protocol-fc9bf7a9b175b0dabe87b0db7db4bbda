import type { Pool, RowDataPacket } from "mysql2/promise";

/**
 * Referral bindings for the Playbook Quest's referral category: every wallet bound to a referrer
 * (users.referred_by). Shared by GET /internal/referral-bindings (routes/internal.ts), which the
 * Next.js quest dashboard reads, and the offline export for the final calc
 * (scripts/exportReferralBindings.ts), so both see the same rows.
 *
 * Every referral counts, however old (the quest has no cutoff), so this returns every binding of a
 * user who signed up before `before`, unfiltered.
 */
export interface ReferralBinding {
  /** The referred wallet, lowercased. */
  friend: string;
  /** The wallet owning `referrerCode`, lowercased; null when the code is nobody's. */
  referrer: string | null;
  /** users.referred_by verbatim (8 base62 chars, case-sensitive). */
  referrerCode: string;
  /** users.created_at (first Terms acceptance), unix seconds. */
  signedUpAt: number;
}

/** Earliest `before` accepted: 2024-01-01T00:00:00Z, before any Kairos user existed. */
export const MIN_BEFORE = 1_704_067_200;
/** How far past now `before` may reach (a quest end scheduled ahead of time). */
export const MAX_BEFORE_AHEAD_SECONDS = 400 * 86_400;

/**
 * `before` as unix seconds, or null when it is not a plain decimal integer within
 * [MIN_BEFORE, now + MAX_BEFORE_AHEAD_SECONDS]. Accepts only a string — a query value or a CLI
 * argument — so a repeated query param (an array) or "1e9" is rejected, not coerced.
 */
export function parseBefore(value: unknown, nowSeconds: number): number | null {
  if (typeof value !== "string" || !/^\d{1,12}$/.test(value)) return null;
  const before = Number(value);
  if (before < MIN_BEFORE || before > nowSeconds + MAX_BEFORE_AHEAD_SECONDS) return null;
  return before;
}

/**
 * Unix seconds as a UTC 'YYYY-MM-DD HH:MM:SS' DATETIME literal. created_at is written with
 * UTC_TIMESTAMP(), and the pool sets no timezone, so a JS Date parameter would be
 * serialised in the host's local time; a UTC string compares correctly wherever this runs.
 */
export function toUtcDatetime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 19).replace("T", " ");
}

// Unix seconds by arithmetic on the DATETIME itself: UNIX_TIMESTAMP() would read it in the
// session time zone, and mysql2 (no timezone / dateStrings set) would parse a DATETIME as
// host-local. The LEFT JOIN is one point read on uq_users_referral_id; both code columns are
// utf8mb4_0900_bin, so the match is case-sensitive like the codes.
export const REFERRAL_BINDINGS_SQL =
  "SELECT u.wallet_address AS friend, r.wallet_address AS referrer, u.referred_by AS referrer_code, " +
  "TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', u.created_at) AS signed_up_at " +
  "FROM users u LEFT JOIN users r ON r.referral_id = u.referred_by " +
  "WHERE u.referred_by IS NOT NULL AND u.created_at < ? " +
  "ORDER BY u.created_at, u.wallet_address";

/** One row of REFERRAL_BINDINGS_SQL. TIMESTAMPDIFF is a BIGINT, which mysql2 may hand back as a string. */
export interface ReferralBindingRow {
  friend: string;
  referrer: string | null;
  referrer_code: string;
  signed_up_at: number | string;
}

function unixSeconds(value: number | string, column: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`referral bindings: ${column} is not an integer (${String(value)})`);
  return n;
}

export function toReferralBinding(row: ReferralBindingRow): ReferralBinding {
  return {
    friend: row.friend.toLowerCase(),
    referrer: row.referrer === null ? null : row.referrer.toLowerCase(),
    referrerCode: row.referrer_code,
    signedUpAt: unixSeconds(row.signed_up_at, "signed_up_at"),
  };
}

/** Every binding of a user who signed up before `before` (unix seconds), oldest sign-up first. */
export async function fetchReferralBindings(
  pool: Pick<Pool, "query">,
  { before }: { before: number },
): Promise<ReferralBinding[]> {
  const [rows] = await pool.query<RowDataPacket[]>(REFERRAL_BINDINGS_SQL, [toUtcDatetime(before)]);
  return (rows as unknown as ReferralBindingRow[]).map(toReferralBinding);
}
