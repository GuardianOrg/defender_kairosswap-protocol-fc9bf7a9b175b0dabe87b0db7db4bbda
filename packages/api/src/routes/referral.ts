import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { isAddress } from "ethers";
import type { ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { db, isPoolExhausted, promisePool } from "../db";
import { verifyReferralSignature } from "../util/referralAttestation";
import { generateReferralId } from "../util/referralId";
import { slackLogger } from "../util/slackLogger";

// Explicit type: with `declaration: true` tsc otherwise needs to name @types/express-serve-static-core
// from a pnpm store path (TS2742), which depends on the install layout.
const router: express.Router = express.Router();

// A referral id is 8-char base62, case-sensitive (util/referralId) — same rule as /terms/accept.
const isReferralId = (v: unknown): v is string => typeof v === "string" && /^[0-9A-Za-z]{8}$/.test(v);

// `users` has one row per wallet (V10_00). `referral_id` (UNIQUE) and `referred_by` are
// utf8mb4_0900_bin, so these equality lookups are case-sensitive like the ids themselves;
// each is one indexed read (uq_users_referral_id / idx_users_referred_by).
const EXISTS_SQL = "SELECT 1 FROM users WHERE referral_id = ?";
const COUNT_SQL =
  "SELECT EXISTS(SELECT 1 FROM users WHERE referral_id = ?) AS known, " +
  "(SELECT COUNT(*) FROM users WHERE referred_by = ?) AS count";

/**
 * Does `referralId` belong to a real user? 200 { valid: true } when some wallet that has signed
 * the Terms owns it (users.referral_id), 404 { valid: false } otherwise; a malformed id is a
 * 400. The owning address is deliberately NOT returned — a referral code is shared freely and
 * must not de-anonymise its owner.
 *
 * Was consumed by the frontend's early-access gate (POST /api/early-access), since removed; the
 * frontend has no caller today. Recording a referral never goes through here — it is signed: the frontend stashes the code, and either the Terms
 * attestation carries it into users.referred_by on the referred wallet's first connection, or —
 * when the wallet had already signed the Terms without one — POST /referral/attach below does.
 *
 * Not rate-limited per IP: it was built for that Next.js route, server-to-server, where every
 * user shared one egress address and a per-IP cap would have been one bucket for the whole site.
 * A lookup is one indexed point read, and 62^8 ids make guessing hopeless.
 */
router.get("/referral/:referralId", (req: Request, res: Response, next: NextFunction) => {
  const { referralId } = req.params;
  if (!isReferralId(referralId)) {
    return res.status(400).json({ error: "Invalid referral id" });
  }

  db.query(EXISTS_SQL, [referralId], (err, results) => {
    if (err) {
      if (isPoolExhausted(err)) return next(err);
      slackLogger.error(err, "GET /referral/:referralId");
      console.error(err);
      return res.status(500).json({ error: "Database error" });
    }
    if (!results || results.length === 0) {
      return res.status(404).json({ valid: false });
    }
    return res.status(200).json({ valid: true });
  });
});

// The count is read by browsers directly (portfolio referral widget), one client per IP, so a
// per-IP cap is the right shape here — unlike the lookup above.
const countLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * How many wallets `referralId` has referred: 200 { count } — the number of users whose first
 * signed attestation named this code (users.referred_by) — or 404 { valid: false } when no user
 * owns the code, 400 when malformed. Informational: signing the Terms is free and off-chain, so
 * the number is Sybil-able and must not drive rewards on its own.
 */
router.get("/referral/:referralId/count", countLimiter, (req: Request, res: Response, next: NextFunction) => {
  const { referralId } = req.params;
  if (!isReferralId(referralId)) {
    return res.status(400).json({ error: "Invalid referral id" });
  }

  db.query(COUNT_SQL, [referralId, referralId], (err, results) => {
    if (err) {
      if (isPoolExhausted(err)) return next(err);
      slackLogger.error(err, "GET /referral/:referralId/count");
      console.error(err);
      return res.status(500).json({ error: "Database error" });
    }
    const row = (results as Array<{ known: number; count: number }> | undefined)?.[0];
    if (!row || !row.known) {
      return res.status(404).json({ valid: false });
    }
    return res.status(200).json({ count: Number(row.count) });
  });
});

// Read and written by browsers directly, one client per IP.
const walletLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});
const attachLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

const WALLET_SQL = "SELECT referred_by IS NOT NULL AS referred FROM users WHERE wallet_address = ?";

/**
 * Referral state of a wallet: 200 { registered, referred } — whether the wallet has signed the
 * Terms (has a `users` row) and whether it already has a referrer. The frontend asks before
 * prompting for a referral signature, so a wallet that is already attributed (or not yet a
 * user) is never asked to sign. Discloses neither the referrer nor the wallet's own code.
 */
router.get("/referral/wallet/:address", walletLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const { address } = req.params;
  if (!isAddress(address)) {
    return res.status(400).json({ error: "Invalid Ethereum address" });
  }
  try {
    const [rows] = await promisePool().query<RowDataPacket[]>(WALLET_SQL, [address]);
    const row = rows[0] as { referred: number } | undefined;
    return res.status(200).json({ registered: !!row, referred: Boolean(row?.referred) });
  } catch (err) {
    if (isPoolExhausted(err)) return next(err);
    slackLogger.error(err, "GET /referral/wallet/:address");
    console.error(err);
    return res.status(500).json({ error: "Database error" });
  }
});

const ATTACH_CHECK_SQL =
  "SELECT u.referred_by IS NOT NULL AS referred, " +
  "EXISTS(SELECT 1 FROM users r WHERE r.referral_id = ?) AS known " +
  "FROM users u WHERE u.wallet_address = ?";
// `referred_by IS NULL` in the WHERE is the never-overwrite guarantee: it holds even against a
// concurrent /terms/accept or a second attach, whichever lands first wins and the other is a no-op.
const ATTACH_SQL = "UPDATE users SET referred_by = ? WHERE wallet_address = ? AND referred_by IS NULL";

/**
 * Attach a referrer to a wallet that signed the Terms WITHOUT one — the referral code
 * arrived on a `?rid=` link only after the wallet's first
 * attestation, so POST /terms/accept had nothing to record.
 *
 * Body { address, referrer, signature }: `signature` is the wallet's EIP-712 signature over the
 * referral message (util/referralAttestation) naming `referrer`, so — exactly like the Terms
 * attestation — only the wallet's owner can attribute it; EOAs verify by recovery, contract
 * wallets by ERC-1271.
 *
 * `referred_by` is only ever filled, NEVER overwritten:
 *   200 { attached: true }   referred_by was NULL and is now `referrer`
 *   409 { attached: false }  the wallet already has a referrer (left untouched)
 *   404                      the wallet has not signed the Terms (no user row)
 *   400                      malformed input, self-referral, unknown referrer, or bad signature
 */
router.post("/referral/attach", attachLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const { address, referrer, signature } = req.body ?? {};
  if (typeof address !== "string" || !isAddress(address)) {
    return res.status(400).json({ error: "Invalid Ethereum address" });
  }
  if (!isReferralId(referrer)) {
    return res.status(400).json({ error: "Invalid referrer" });
  }
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{0,8192}$/.test(signature)) {
    return res.status(400).json({ error: "Missing or malformed signature" });
  }
  if (referrer === generateReferralId(address)) {
    return res.status(400).json({ error: "Self-referral" });
  }

  try {
    const pool = promisePool();
    // Cheap checks first, so only a request that could actually write pays for verification.
    const [rows] = await pool.query<RowDataPacket[]>(ATTACH_CHECK_SQL, [referrer, address]);
    const row = rows[0] as { referred: number; known: number } | undefined;
    if (!row) {
      return res.status(404).json({ error: "Wallet has not signed the Terms" });
    }
    if (row.referred) {
      return res.status(409).json({ attached: false });
    }
    if (!row.known) {
      return res.status(400).json({ error: "Unknown referrer" });
    }

    let valid: boolean;
    try {
      valid = await verifyReferralSignature(address, referrer, signature);
    } catch (verifyErr) {
      slackLogger.error(verifyErr, "POST /referral/attach VERIFY");
      console.error(verifyErr);
      return res.status(500).json({ error: "Verification error" });
    }
    if (!valid) {
      return res.status(400).json({ error: "Signature does not match address" });
    }

    const [result] = await pool.query<ResultSetHeader>(ATTACH_SQL, [referrer, address]);
    if (result.affectedRows === 0) {
      // Attributed between the check and the update (a racing acceptance or attach).
      return res.status(409).json({ attached: false });
    }
    return res.status(200).json({ attached: true });
  } catch (err) {
    if (isPoolExhausted(err)) return next(err);
    slackLogger.error(err, "POST /referral/attach");
    console.error(err);
    return res.status(500).json({ error: "Database error" });
  }
});

export default router;
