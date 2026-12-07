import { Router, Request, Response, NextFunction } from "express";
import rateLimit from "express-rate-limit";
import { db, isPoolExhausted } from "../db";
import { slackLogger } from "../util/slackLogger";

const router: Router = Router();

// Per-IP ceiling for the history endpoint, the only route that returns a large body
// (up to 10k rows) on every market-page view. Keyed on req.ip, so it relies on the
// `trust proxy` hop count in index.ts resolving the real client behind nginx/ALB.
// The store is in-process: under cluster mode each worker counts separately.
const historyLimiter = rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
});

// The history table is rewritten by a cron lambda every 5 minutes, so a response is
// good for that long at the edge; browsers get 60 s (plus a 60 s stale window) so a
// market-page re-render doesn't refetch. Applied on the 200 path only.
const HISTORY_CACHE_CONTROL = "public, max-age=60, s-maxage=300, stale-while-revalidate=60";

router.get('/historical_swap_rates', historyLimiter, (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.query.market_id) {
      return res.status(400).send("Query param 'market_id' required");
    }

    if (!req.query.beginstamp) {
      return res.status(400).send("Query param 'beginstamp' required");
    }

    const network = String(req.query.network || 'base');
    const market_id = String(req.query.market_id);
    const timeframe = String(req.query.timeframe || '5m');
    const beginstamp = String(req.query.beginstamp);
    const tenorParam = req.query.tenor !== undefined ? String(req.query.tenor) : undefined;

    // Validate beginstamp is a valid date
    if (isNaN(Date.parse(beginstamp))) {
      return res.status(400).send("Query param 'beginstamp' must be a valid timestamp");
    }

    // Validate timeframe
    const validTimeframes = ['5m', '1h', '1d', '1w', '1mo'];
    if (!validTimeframes.includes(timeframe)) {
      return res.status(400).send("Invalid timeframe. Supported values: 5m, 1h, 1d, 1w, 1mo");
    }

    // Validate network
    const validNetworks = ['mainnet', 'sepolia', 'base', 'arbitrum', 'optimism', 'polygon'];
    if (!validNetworks.includes(network)) {
      return res.status(400).send("Invalid network. Supported values: " + validNetworks.join(', '));
    }

    // Validate tenor (optional). Integer seconds; when omitted the query
    // returns rows for every tenor recorded against the market.
    let tenor: number | undefined;
    if (tenorParam !== undefined) {
      const parsed = Number(tenorParam);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return res.status(400).send("Query param 'tenor' must be a non-negative integer");
      }
      tenor = parsed;
    }

    // swap_rate is no longer stored — the frontend composes it from
    // (base_rate or reference_rate) + risk_premium_rate based on the row's
    // market_type ('buy_fix' or 'buy_var').
    const sql = `
      SELECT
        market_type,
        reference_rate,
        base_rate,
        risk_premium_rate,
        tenor,
        available_liquidity,
        lp_collateral,
        DATE_FORMAT(timestamp, '%Y-%m-%dT%H:%i:%sZ') AS timestamp,
        market_id,
        network,
        swap_core_address
      FROM swap_market_history
      WHERE network = ?
        AND market_id = ?
        AND timeframe = ?
        AND timestamp >= ?
        ${tenor !== undefined ? 'AND tenor = ?' : ''}
      ORDER BY timestamp ASC
      LIMIT 10000
    `;

    const params: (string | number)[] = [network, market_id, timeframe, beginstamp];
    if (tenor !== undefined) params.push(tenor);

    db.query(sql, params, (err, results) => {
      if (err) {
        // Saturation, not a query bug — the error handler answers 503 + Retry-After.
        if (isPoolExhausted(err)) return next(err);
        slackLogger.error(err, "GET /historical_swap_rates");
        console.error(err, 'error getting historical swap rates');
        return res.status(500).json({
          error: 'Database query failed',
          details: err.message
        });
      }

      if (!results || results.length === 0) {
        return res.status(404).json({
          error: 'No historical swap rate data found for the specified parameters',
          network,
          market_id,
          timeframe,
          beginstamp
        });
      }

      res.set("Cache-Control", HISTORY_CACHE_CONTROL);
      return res.status(200).json({
        data: results,
        network,
        market_id,
        timeframe,
        beginstamp,
        count: results.length
      });
    });

  } catch (error) {
    slackLogger.error(error, "GET /historical_swap_rates");
    return res.status(500).send('Something went wrong');
  }
});

export default router;
