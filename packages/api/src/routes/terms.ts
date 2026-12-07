import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { isAddress } from "ethers";
import type { RowDataPacket } from "mysql2/promise";
import { isPoolExhausted, promisePool } from "../db";
import { slackLogger } from "../util/slackLogger";
import { verifyAttestationSignature } from "../util/termsAttestation";
import { generateReferralId } from "../util/referralId";

const router: express.Router = express.Router();

// Terms version strings look like "2026-06-16"; keep validation permissive but bounded.
function isValidTermsVersion(str: string): boolean {
  return typeof str === "string" && /^[\w.:-]{1,32}$/.test(str);
}

// A referrer id is 8-char base62 (empty string = no referral).
function isValidReferralId(str: string): boolean {
  return /^[0-9A-Za-z]{8}$/.test(str);
}

const isDuplicate = (err: unknown): boolean => (err as { code?: string } | null)?.code === "ER_DUP_ENTRY";

/**
 * Durable, address-tied record that a user accepted the Terms of Service and
 * affirmatively certified they are not a U.S. Person / in a Restricted Territory.
 *
 * Two tables (infra/schema/migrations V10_00):
 *   users              one row per wallet, created on the FIRST acceptance: the wallet's own
 *                      `referral_id` (util/referralId — what GET /referral/:id resolves) and
 *                      `referred_by`, the referrer bound into that first signed attestation
 *                      (what GET /referral/:id/count counts). Set once, never changed.
 *   terms_acceptances  one row per (wallet, terms version): server `accepted_at`, the client's
 *                      `signed_at` (part of the signed message, stored verbatim), the verified
 *                      `signature`, and `referrer` — the referrer string this signature bound,
 *                      verbatim (NULL for the empty string), so every row is re-verifiable on
 *                      its own from its recorded fields.
 *
 * The acceptance happens in the UI before the wallet address is known, so the
 * frontend posts here once the wallet connects (see hooks/useTermsAcceptanceSync).
 * A first acceptance creates the user and the acceptance row in one transaction; a
 * later Terms version adds an acceptance row only. Re-posts of a recorded version
 * return 409.
 *
 * A row is only ever created after the wallet's EIP-712 signature over the canonical
 * attestation text verifies against the claimed address (see util/termsAttestation),
 * so a row's existence implies a genuine signed attestation. A 400 tells the client
 * its payload can never succeed — it drops its cached signature and re-signs.
 *
 * The referrer is not required to exist as a user (a link from a wallet that has not
 * signed yet must never fail this acceptance); an unknown code simply never matches a
 * referral count.
 */
router.post("/terms/accept", async (req: Request, res: Response, next: NextFunction) => {
  const { address, termsVersion, attestedNotRestricted, agreement, statement, riskAcknowledgment, signedAt, signature } =
    req.body;
  // The referrer is folded into the signed attestation, so one signature cryptographically
  // binds the referral to the address's owner (no separate unsigned /referral write). A
  // missing/null value normalizes to "" (no referral) so callers that send none still work.
  const referrer: string = req.body.referrer == null ? "" : req.body.referrer;

  if (!address || !isAddress(address)) {
    return res.status(400).json({ error: "Invalid Ethereum address" });
  }
  if (!isValidTermsVersion(termsVersion)) {
    return res.status(400).json({ error: "Invalid termsVersion" });
  }
  // The UI gates the action button on the attestation, so a genuine acceptance always
  // carries it. Reject anything else rather than record an acceptance without it.
  if (attestedNotRestricted !== true) {
    return res.status(400).json({ error: "Attestation required" });
  }

  const referralId = generateReferralId(address);

  try {
    const pool = promisePool();

    const [userRows] = await pool.query<RowDataPacket[]>("SELECT 1 FROM users WHERE wallet_address = ?", [address]);
    const userExists = userRows.length > 0;

    // Already recorded for this address + version — idempotent 409 WITHOUT re-verifying:
    // the existing row was itself created under signature verification, so re-checking
    // adds nothing, and it must not be possible for a transient verification failure
    // (e.g. an ERC-1271 RPC outage) to 400 a user whose durable acceptance exists.
    if (userExists) {
      const [accepted] = await pool.query<RowDataPacket[]>(
        "SELECT 1 FROM terms_acceptances WHERE wallet_address = ? AND terms_version = ?",
        [address, termsVersion],
      );
      if (accepted.length > 0) {
        return res.status(409).json({ recorded: true, added: false });
      }
    }

    // New record: verify the signature before writing anything. The verifier returns
    // rather than throws; an unexpected throw is a server error, not a bad signature.
    let verdict;
    try {
      verdict = await verifyAttestationSignature({
        address,
        termsVersion,
        agreement,
        statement,
        riskAcknowledgment,
        signedAt,
        referrer,
        signature,
      });
    } catch (verifyErr) {
      slackLogger.error(verifyErr, "POST /terms/accept VERIFY");
      console.error(verifyErr);
      return res.status(500).json({ error: "Verification error" });
    }
    if (!verdict.valid) {
      return res.status(400).json({ error: verdict.reason });
    }

    // The referrer was cryptographically bound into the (now verified) attestation, so
    // storing it is proven attribution, not an unauthenticated assertion. The acceptance row
    // keeps exactly what was signed (the verifier already limits it to "" or a valid id), so
    // the row stays verifiable from its own fields; only the ATTRIBUTION drops a self-referral,
    // exactly as the frontend drops it.
    const signedReferrer = referrer === "" ? null : referrer;
    const referredBy = signedReferrer && isValidReferralId(signedReferrer) && signedReferrer !== referralId ? signedReferrer : null;

    // The user row (first acceptance only) and the acceptance row land together or not at
    // all. `referred_by` is written only when the user is created: a referrer signed on a
    // later Terms version is kept on that acceptance row but never re-attributes the wallet.
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (!userExists) {
        try {
          await conn.query(
            "INSERT INTO users (wallet_address, referral_id, referred_by, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP())",
            [address, referralId, referredBy],
          );
        } catch (userErr) {
          // Two first acceptances racing (different Terms versions, or the same one — the
          // acceptance INSERT below settles that): the other request created the user a
          // moment ago, so this one proceeds exactly as if the read had seen it. InnoDB
          // rolls back only the failed statement, so the transaction is still usable.
          if (!isDuplicate(userErr)) throw userErr;
        }
      }
      await conn.query(
        "INSERT INTO terms_acceptances (wallet_address, terms_version, accepted_at, signed_at, signature, referrer) VALUES (?, ?, UTC_TIMESTAMP(), ?, ?, ?)",
        [address, termsVersion, signedAt, signature, signedReferrer],
      );
      await conn.commit();
    } catch (txErr) {
      await conn.rollback().catch(() => undefined);
      // Race on the acceptance PK: another request recorded this (address, version) first.
      if (isDuplicate(txErr)) {
        return res.status(409).json({ recorded: true, added: false });
      }
      throw txErr;
    } finally {
      conn.release();
    }

    return res.status(201).json({ recorded: true, added: true });
  } catch (err) {
    // Pool saturation — the error handler answers 503 + Retry-After.
    if (isPoolExhausted(err)) return next(err);
    slackLogger.error(err, "POST /terms/accept");
    console.error(err);
    return res.status(500).json({ error: "Database error" });
  }
});

// Read by browsers directly on every connection of an unsynced address, one client per IP.
const statusLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

// The latest Terms version is the greatest `terms_versions.version`: versions are ISO dates
// (`2026-09-07`), so string order is date order. One row, one indexed EXISTS.
const STATUS_SQL =
  "SELECT v.version, " +
  "EXISTS(SELECT 1 FROM terms_acceptances a WHERE a.wallet_address = ? AND a.terms_version = v.version) AS recorded " +
  "FROM terms_versions v ORDER BY v.version DESC LIMIT 1";

/**
 * Has `address` a recorded acceptance of the LATEST Terms version? 200 { recorded, version } —
 * `version` is the latest row of `terms_versions`, decided here and never by the caller, so a
 * client can't ask about an old version and be told "recorded". The frontend compares it with
 * its own TERMS_VERSION and treats a mismatch as not recorded (e.g. a frontend deployed ahead
 * of the version's migration). 400 on a malformed address. Never 404: "not recorded" is a
 * normal answer, not an error.
 *
 * The frontend's memory of a completed attestation is a localStorage marker, so it forgets on a
 * new browser or device — and inside a Safe App iframe, or after a multisig's last owner signed
 * in the Safe app rather than on Kairos. Without this it would re-prompt (and a multisig would
 * propose a second message). The frontend asks here first (hooks/useTermsGateEnforcement,
 * useTermsAcceptanceSync) and treats `recorded: true` exactly like its own synced marker: a row
 * only ever exists after a verified signature (see POST /terms/accept), so it proves the same thing.
 *
 * Discloses only whether an address signed the Terms — no timestamps, signature, or referrer —
 * which the address's owner learns anyway by connecting.
 */
router.get("/terms/status/:address", statusLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const { address } = req.params;
  if (!isAddress(address)) {
    return res.status(400).json({ error: "Invalid Ethereum address" });
  }
  try {
    const [rows] = await promisePool().query<RowDataPacket[]>(STATUS_SQL, [address]);
    const row = rows[0] as { version: string; recorded: number } | undefined;
    // No versions registered at all: nothing can be recorded against.
    if (!row) return res.status(200).json({ recorded: false, version: null });
    return res.status(200).json({ recorded: Boolean(row.recorded), version: row.version });
  } catch (err) {
    if (isPoolExhausted(err)) return next(err);
    slackLogger.error(err, "GET /terms/status/:address");
    console.error(err);
    return res.status(500).json({ error: "Database error" });
  }
});

export default router;
