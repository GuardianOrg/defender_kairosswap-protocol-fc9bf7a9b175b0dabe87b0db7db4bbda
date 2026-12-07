import express, { NextFunction, Request, Response } from "express";
import { isPoolExhausted, promisePool } from "../db";
import { requireInternalKey } from "../util/internalAuth";
import { fetchReferralBindings, parseBefore } from "../util/referralBindings";
import { slackLogger } from "../util/slackLogger";

// Server-to-server routes, every one behind requireInternalKey (Authorization: Bearer
// <INTERNAL_API_KEY>). Kept under /internal rather than /referral/... because
// GET /referral/:referralId would swallow any 8-character segment there.
const router: express.Router = express.Router();

/**
 * GET /internal/referral-bindings?before=<unix seconds> — the Playbook Quest's referral bindings
 * (util/referralBindings): 200 { before, bindings }, every user with a referrer who signed up
 * before `before`, oldest first. Read by the Next.js quest dashboard (server-side, with
 * KAIROS_API_INTERNAL_KEY); the final calc reads the same rows offline through
 * `pnpm --filter @se-2/api export:referral-bindings`.
 *
 * 400 when `before` is not an integer in [2024-01-01, now + 400 days]; 401 / 503 from the key
 * check. Returns wallet addresses, so it is never public.
 */
router.get("/internal/referral-bindings", requireInternalKey, async (req: Request, res: Response, next: NextFunction) => {
  const before = parseBefore(req.query.before, Math.floor(Date.now() / 1000));
  if (before === null) {
    return res.status(400).json({ error: "Query param 'before' must be unix seconds between 2024-01-01 and now + 400 days" });
  }
  try {
    const bindings = await fetchReferralBindings(promisePool(), { before });
    return res.status(200).json({ before, bindings });
  } catch (err) {
    if (isPoolExhausted(err)) return next(err);
    slackLogger.error(err, "GET /internal/referral-bindings");
    console.error(err);
    return res.status(500).json({ error: "Database error" });
  }
});

export default router;
