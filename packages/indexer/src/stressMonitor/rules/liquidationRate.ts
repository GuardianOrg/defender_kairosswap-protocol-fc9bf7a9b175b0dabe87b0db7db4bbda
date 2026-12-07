import schema from "ponder:schema";
import { and, count, eq, gte } from "ponder";
import { safeOn } from "../../lib/safeOn";
import {
  LIQUIDATION_RATE_MIN_ACTIVE,
  LIQUIDATION_RATE_PCT_DEN,
  LIQUIDATION_RATE_PCT_NUM,
  LIQUIDATION_RATE_WINDOW_SEC,
  RULE_FLAGS,
} from "../config";
import { shouldAlert } from "../dedup";
import { sendStressAlert } from "../notify";
import { formatPct, withErrorLogging } from "../helpers";

/** Fire when liquidations in the last 24h exceed 5% of the market's active swaps.
 *  Gated on a minimum active-swap count to avoid tripping on sparse markets. */
export function registerLiquidationRate(contractName: string, chain: string) {
  if (!RULE_FLAGS.liquidationRate) return;
  safeOn(
    `${contractName}:SwapLiquidated`,
    withErrorLogging(`stress:${contractName}:SwapLiquidated:liquidationRate`, async ({ event, context }: any) => {
      const marketId = event.args.marketId;
      const timestamp = Number(event.block.timestamp);
      const windowStart = timestamp - LIQUIDATION_RATE_WINDOW_SEC;
      const db = context.db.sql;

      const [liqRow] = await db
        .select({ n: count() })
        .from(schema.swapLiquidated)
        .where(and(
          eq(schema.swapLiquidated.chain, chain),
          eq(schema.swapLiquidated.marketId, marketId),
          gte(schema.swapLiquidated.timestamp, windowStart),
        ));
      const liqCount = BigInt(liqRow?.n ?? 0);

      const [activeRow] = await db
        .select({ n: count() })
        .from(schema.swaps)
        .where(and(
          eq(schema.swaps.chain, chain),
          eq(schema.swaps.marketId, marketId),
          eq(schema.swaps.status, "open"),
        ));
      const activeCount = BigInt(activeRow?.n ?? 0);

      // `activeCount` is swaps still open — add liqCount since liquidation already flipped status
      const baseline = activeCount + liqCount;
      if (baseline < LIQUIDATION_RATE_MIN_ACTIVE) return;
      if (liqCount * LIQUIDATION_RATE_PCT_DEN < baseline * LIQUIDATION_RATE_PCT_NUM) return;

      const eventType = "liquidationRate";
      if (!(await shouldAlert(context, chain, eventType, marketId, LIQUIDATION_RATE_WINDOW_SEC, timestamp))) return;

      await sendStressAlert(context, {
        chain,
        eventType,
        title: "Liquidation Rate Spike",
        severity: "critical",
        marketId,
        facts: [
          ["Market", marketId],
          ["Liquidations (24h)", liqCount.toString()],
          ["Swap Baseline", baseline.toString()],
          ["Rate", formatPct(liqCount, baseline)],
          ["Threshold", `${LIQUIDATION_RATE_PCT_NUM}%`],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: {
          marketId,
          liqCount: liqCount.toString(),
          baseline: baseline.toString(),
          windowSec: LIQUIDATION_RATE_WINDOW_SEC,
        },
      });
    }),
    "detector",
  );
}
