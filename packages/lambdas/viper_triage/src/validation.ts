/**
 * Input validation for the triage API. Ported from the local UI server
 * (`packages/viper/src/ui/server.ts`) so the hosted board enforces the same rules —
 * plus the extra caps a public endpoint needs.
 */

export type TriageStatus = "open" | "resolved" | "accepted";
export const VALID_STATUS: TriageStatus[] = ["open", "resolved", "accepted"];

/** Max request body, bytes. Checked on the raw string before JSON.parse. */
export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_COMMENT_CHARS = 4000;
export const MAX_COMMENTS_PER_ISSUE = 200;

/**
 * Accept a PR link only if it is an http(s) URL — the UI renders it as `<a href>`, so an
 * unvalidated `javascript:` value would be stored-XSS. Allowlist the scheme; drop anything
 * else. Verbatim port of the local server's guard.
 */
export function safePrLink(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().slice(0, 500);
  return /^https?:\/\//i.test(s) ? s : undefined;
}

export function isValidStatus(s: unknown): s is TriageStatus {
  return typeof s === "string" && (VALID_STATUS as string[]).includes(s);
}

/** Issue ids are deterministic `VIP-<hash>`; keep the check tight to bound the S3 keyspace. */
export function isValidIssueId(id: unknown): id is string {
  return typeof id === "string" && /^[\w-]{1,64}$/.test(id);
}

/** Normalize a comment body: trimmed, non-empty, length-capped. Returns undefined if invalid. */
export function cleanComment(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim();
  if (t.length === 0 || t.length > MAX_COMMENT_CHARS) return undefined;
  return t;
}
