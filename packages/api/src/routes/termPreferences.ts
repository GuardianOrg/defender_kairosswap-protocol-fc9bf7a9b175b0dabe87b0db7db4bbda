import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { isAddress } from "ethers";
import { db, isPoolExhausted } from "../db";
import { slackLogger } from "../util/slackLogger";

// Explicit type: with `declaration: true` tsc otherwise needs to name @types/express-serve-static-core
// from a pnpm store path (TS2742), which depends on the install layout.
const router: express.Router = express.Router();

// Telemetry endpoint with no wallet signature behind it, so bound the write rate per IP. A real
// user posts one row per distinct term they click; a scraper gets 429s.
const termPreferenceLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

// Chains the frontend can be pointed at (scaffold.config.ts targetNetworks).
const KNOWN_CHAIN_IDS = new Set([1, 8453, 11155111, 31337]);

const isSlug = (v: unknown, maxLen: number): v is string =>
  typeof v === "string" && /^[a-z0-9][a-z0-9-]*$/.test(v) && v.length <= maxLen;
const isBoundedString = (v: unknown, maxLen: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= maxLen;
const isChainId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && KNOWN_CHAIN_IDS.has(v);
// Up to ten years; the page offers 30 days to 2 years.
const isTermDays = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 3650;

/**
 * Term demand capture for the /borrow page.
 *
 * Posted every time a visitor picks a fixed-rate term: the live terms (`available: true`) and the
 * "Longer" terms that are not offered yet (`available: false`, answered with "coming soon").
 * Connected wallets upsert one row per (wallet, chain, asset, term) — repeats bump `seen_count` /
 * `last_seen_at`. `address` is optional: a visitor who has not connected a wallet is recorded
 * with a NULL wallet, which the unique key does not dedupe.
 *
 *   SELECT asset_symbol, term_days, available, COUNT(DISTINCT wallet_address) wallets, SUM(seen_count) picks
 *   FROM term_preferences GROUP BY 1,2,3 ORDER BY 1,2;
 *
 * The wallet address is self-reported (no signature). Treat rows as leads, not proof.
 *
 * Expected table: infra/schema/migrations/V11_00__term_preferences.sql
 */
router.post("/term-preferences", termPreferenceLimiter, (req: Request, res: Response, next: NextFunction) => {
  const body = req.body ?? {};
  const { address, chainId, asset, assetSymbol, termDays, available, surface } = body;

  if (address !== undefined && address !== null && (typeof address !== "string" || !isAddress(address))) {
    return res.status(400).json({ error: "Invalid address" });
  }
  if (!isChainId(chainId)) return res.status(400).json({ error: "Invalid chainId" });
  if (typeof asset !== "string" || !isAddress(asset)) return res.status(400).json({ error: "Invalid asset" });
  if (!isBoundedString(assetSymbol, 32)) return res.status(400).json({ error: "Invalid assetSymbol" });
  if (!isTermDays(termDays)) return res.status(400).json({ error: "Invalid termDays" });
  if (typeof available !== "boolean") return res.status(400).json({ error: "Invalid available" });
  if (!isSlug(surface, 32)) return res.status(400).json({ error: "Invalid surface" });

  db.query(
    `INSERT INTO term_preferences
       (wallet_address, chain_id, asset_address, asset_symbol, term_days, available, surface,
        first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 1)
     ON DUPLICATE KEY UPDATE
       asset_symbol = VALUES(asset_symbol),
       available = VALUES(available),
       surface = VALUES(surface),
       last_seen_at = UTC_TIMESTAMP(),
       seen_count = seen_count + 1`,
    [
      typeof address === "string" ? address.toLowerCase() : null,
      chainId,
      asset.toLowerCase(),
      assetSymbol.trim(),
      termDays,
      available ? 1 : 0,
      surface,
    ],
    (err, results) => {
      if (err) {
        if (isPoolExhausted(err)) return next(err);
        slackLogger.error(err, "POST /term-preferences");
        console.error(err);
        return res.status(500).json({ error: "Database error" });
      }
      // mysql2 reports affectedRows 1 for a fresh insert and 2 for the duplicate-key update.
      const added = results?.affectedRows === 1;
      return res.status(201).json({ recorded: true, added });
    },
  );
});

export default router;
