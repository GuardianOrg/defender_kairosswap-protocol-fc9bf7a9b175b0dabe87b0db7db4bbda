import schema from "ponder:schema";
import { and, eq, gte, lt, sql } from "ponder";
import { safeOn } from "../../lib/safeOn";
import {
  LP_EXODUS_WINDOW_SEC,
  LP_EXODUS_WITHDRAWN_PCT_DEN,
  LP_EXODUS_WITHDRAWN_PCT_NUM,
  RULE_FLAGS,
} from "../config";
import { shouldAlert } from "../dedup";
import { sendStressAlert } from "../notify";
import { formatPct, formatTokenAmount, withErrorLogging } from "../helpers";

async function sumAmount(
  db: any,
  table: any,
  chain: string,
  marketId: string,
  range: { gteTs?: number; ltTs?: number },
): Promise<bigint> {
  const conds: any[] = [eq(table.chain, chain), eq(table.marketId, marketId)];
  if (range.gteTs !== undefined) conds.push(gte(table.timestamp, range.gteTs));
  if (range.ltTs !== undefined) conds.push(lt(table.timestamp, range.ltTs));
  const [row] = await db
    .select({
      total: sql<string>`COALESCE(SUM(CAST(${table.amount} AS NUMERIC)), 0)::text`,
    })
    .from(table)
    .where(and(...conds));
  return BigInt(row?.total ?? "0");
}

/** Fire when >= 25% of pool TVL (as of window start) is withdrawn in 1h. */
export function registerLpExodus(contractName: string, chain: string) {
  if (!RULE_FLAGS.lpExodus) return;
  safeOn(
    `${contractName}:CollateralTokenWithdrawn`,
    withErrorLogging(`stress:${contractName}:CollateralTokenWithdrawn:lpExodus`, async ({ event, context }: any) => {
      const marketId = event.args.marketId;
      const timestamp = Number(event.block.timestamp);
      const windowStart = timestamp - LP_EXODUS_WINDOW_SEC;
      const db = context.db.sql;

      const preSupplied = await sumAmount(db, schema.collateralSupplied, chain, marketId, { ltTs: windowStart });
      const preWithdrawn = await sumAmount(db, schema.collateralTokenWithdrawn, chain, marketId, { ltTs: windowStart });
      const tvlBefore = preSupplied - preWithdrawn;
      if (tvlBefore <= 0n) return;

      const windowWithdrawn = await sumAmount(db, schema.collateralTokenWithdrawn, chain, marketId, { gteTs: windowStart });
      if (
        windowWithdrawn * LP_EXODUS_WITHDRAWN_PCT_DEN <
        tvlBefore * LP_EXODUS_WITHDRAWN_PCT_NUM
      ) {
        return;
      }

      const eventType = "lpExodus";
      if (!(await shouldAlert(context, chain, eventType, marketId, LP_EXODUS_WINDOW_SEC, timestamp))) return;

      // Collateral-token decimals for human-readable amounts. The row is normally
      // present (MarketCreated is indexed before any collateral event); if it's
      // missing, `decimals` is undefined and formatTokenAmount falls back to raw.
      const tokenRow = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
      const decimals = tokenRow?.decimals;

      await sendStressAlert(context, {
        chain,
        eventType,
        title: "LP Exodus",
        severity: "critical",
        marketId,
        facts: [
          ["Market", marketId],
          ["LP Collateral Withdrawn (last 1h)", formatTokenAmount(windowWithdrawn, decimals)],
          ["Total Pool Collateral (at window start)", formatTokenAmount(tvlBefore, decimals)],
          ["Ratio", formatPct(windowWithdrawn, tvlBefore)],
          ["Threshold", `${LP_EXODUS_WITHDRAWN_PCT_NUM}%`],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: {
          marketId,
          windowSec: LP_EXODUS_WINDOW_SEC,
          windowWithdrawn: windowWithdrawn.toString(),
          tvlBefore: tvlBefore.toString(),
        },
      });
    }),
    "detector",
  );
}
