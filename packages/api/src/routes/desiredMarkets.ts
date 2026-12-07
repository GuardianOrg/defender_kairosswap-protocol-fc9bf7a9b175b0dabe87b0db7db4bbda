import express, { NextFunction, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { isAddress } from "ethers";
import { db, isPoolExhausted } from "../db";
import { slackLogger } from "../util/slackLogger";

// Explicit type: with `declaration: true` tsc otherwise needs to name @types/express-serve-static-core
// from a pnpm store path (TS2742), which depends on the install layout.
const router: express.Router = express.Router();

// Telemetry endpoint with no wallet signature behind it, so bound the write rate per IP. A real
// user posts a handful of rows per page load (one per unmatched position); a scraper gets 429s.
const desiredMarketLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

// Chains the frontend can be pointed at (scaffold.config.ts targetNetworks).
const KNOWN_CHAIN_IDS = new Set([1, 8453, 11155111, 31337]);

const isSlug = (v: unknown, maxLen: number): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9-]*$/.test(v) && v.length <= maxLen;
const isBoundedString = (v: unknown, maxLen: number): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.length <= maxLen;
// Base-unit amount: decimal digits only, bounded well above uint256's 78 digits.
const isAmountRaw = (v: unknown): v is string => typeof v === "string" && /^[0-9]{1,80}$/.test(v);
const isChainId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && KNOWN_CHAIN_IDS.has(v);
const isDecimals = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255;
const isUsd = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e15);

/**
 * Demand capture for markets that don't exist yet.
 *
 * The fix-rate widget scans the connected wallet for debt / yield across lending venues
 * (packages/nextjs/utils/walletPositions). A position with no matching market is posted here.
 * One row per (wallet, chain, protocol, asset, side) — repeats bump `seen_count` / `last_seen_at`
 * and refresh the amount, so the table reads as *current* demand, not a click log:
 *
 *   SELECT protocol, asset_symbol, side, COUNT(*) wallets, SUM(amount_usd) usd
 *   FROM desired_markets GROUP BY 1,2,3 ORDER BY usd DESC;
 *
 * The wallet address is self-reported (no signature — this is telemetry, and a wallet prompt
 * for telemetry is worse than a spoofable row). Treat rows as leads, not proof of holdings.
 *
 * Expected table: infra/schema/migrations/V8_00__desired_markets.sql
 */
router.post("/desired-markets", desiredMarketLimiter, (req: Request, res: Response, next: NextFunction) => {
  const body = req.body ?? {};
  const {
    address,
    chainId,
    protocol,
    protocolName,
    marketName,
    side,
    asset,
    assetSymbol,
    assetDecimals,
    amountRaw,
    amountUsd,
    source,
    surface,
  } = body;

  if (typeof address !== "string" || !isAddress(address)) {
    return res.status(400).json({ error: "Invalid address" });
  }
  if (!isChainId(chainId)) return res.status(400).json({ error: "Invalid chainId" });
  if (!isSlug(protocol, 32)) return res.status(400).json({ error: "Invalid protocol" });
  if (!isBoundedString(protocolName, 64)) return res.status(400).json({ error: "Invalid protocolName" });
  if (!isBoundedString(marketName, 128)) return res.status(400).json({ error: "Invalid marketName" });
  if (side !== "debt" && side !== "yield") return res.status(400).json({ error: "Invalid side" });
  if (typeof asset !== "string" || !isAddress(asset)) return res.status(400).json({ error: "Invalid asset" });
  if (!isBoundedString(assetSymbol, 32)) return res.status(400).json({ error: "Invalid assetSymbol" });
  if (!isDecimals(assetDecimals)) return res.status(400).json({ error: "Invalid assetDecimals" });
  if (!isAmountRaw(amountRaw)) return res.status(400).json({ error: "Invalid amountRaw" });
  if (amountUsd !== undefined && !isUsd(amountUsd)) return res.status(400).json({ error: "Invalid amountUsd" });
  if (typeof source !== "string" || !isAddress(source)) return res.status(400).json({ error: "Invalid source" });
  if (!isSlug(surface, 32)) return res.status(400).json({ error: "Invalid surface" });

  db.query(
    `INSERT INTO desired_markets
       (wallet_address, chain_id, protocol, protocol_name, market_name, side, asset_address, asset_symbol,
        asset_decimals, amount_raw, amount_usd, source_address, surface, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP(), 1)
     ON DUPLICATE KEY UPDATE
       protocol_name = VALUES(protocol_name),
       market_name = VALUES(market_name),
       asset_symbol = VALUES(asset_symbol),
       asset_decimals = VALUES(asset_decimals),
       amount_raw = VALUES(amount_raw),
       amount_usd = VALUES(amount_usd),
       source_address = VALUES(source_address),
       surface = VALUES(surface),
       last_seen_at = UTC_TIMESTAMP(),
       seen_count = seen_count + 1`,
    [
      address.toLowerCase(),
      chainId,
      protocol,
      protocolName.trim(),
      marketName.trim(),
      side,
      asset.toLowerCase(),
      assetSymbol.trim(),
      assetDecimals,
      amountRaw,
      amountUsd ?? null,
      source.toLowerCase(),
      surface,
    ],
    (err, results) => {
      if (err) {
        if (isPoolExhausted(err)) return next(err);
        slackLogger.error(err, "POST /desired-markets");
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
