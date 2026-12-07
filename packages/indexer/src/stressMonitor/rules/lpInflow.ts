import schema from "ponder:schema";
import { and, eq, gte, lt, sql } from "ponder";
import { safeOn } from "../../lib/safeOn";
import {
  LP_INFLOW_SUPPLIED_PCT_DEN,
  LP_INFLOW_SUPPLIED_PCT_NUM,
  LP_INFLOW_WINDOW_SEC,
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
    .select({ total: sql<string>`COALESCE(SUM(CAST(${table.amount} AS NUMERIC)), 0)::text` })
    .from(table)
    .where(and(...conds));
  return BigInt(row?.total ?? "0");
}

/** Fire when >= 10% of pool collateral (as of window start) is supplied in 1h.
 *  Catches arb front-runs and sudden LP share dilution. */
export function registerLpInflow(contractName: string, chain: string) {
  if (!RULE_FLAGS.lpInflow) return;
  safeOn(
    `${contractName}:CollateralSupplied`,
    withErrorLogging(`stress:${contractName}:CollateralSupplied:lpInflow`, async ({ event, context }: any) => {
      const marketId = event.args.marketId;
      const timestamp = Number(event.block.timestamp);
      const windowStart = timestamp - LP_INFLOW_WINDOW_SEC;
      const db = context.db.sql;

      const preSupplied = await sumAmount(db, schema.collateralSupplied, chain, marketId, { ltTs: windowStart });
      const preWithdrawn = await sumAmount(db, schema.collateralTokenWithdrawn, chain, marketId, { ltTs: windowStart });
      const poolBefore = preSupplied - preWithdrawn;
      if (poolBefore <= 0n) return;

      const windowSupplied = await sumAmount(db, schema.collateralSupplied, chain, marketId, { gteTs: windowStart });
      if (
        windowSupplied * LP_INFLOW_SUPPLIED_PCT_DEN <
        poolBefore * LP_INFLOW_SUPPLIED_PCT_NUM
      ) {
        return;
      }

      const eventType = "lpInflow";
      if (!(await shouldAlert(context, chain, eventType, marketId, LP_INFLOW_WINDOW_SEC, timestamp))) return;

      // Collateral-token decimals for human-readable amounts. The row is normally
      // present (MarketCreated is indexed before any collateral event); if it's
      // missing, `decimals` is undefined and formatTokenAmount falls back to raw.
      const tokenRow = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
      const decimals = tokenRow?.decimals;

      await sendStressAlert(context, {
        chain,
        eventType,
        title: "LP Inflow",
        severity: "warn",
        marketId,
        facts: [
          ["Market", marketId],
          ["LP Collateral Supplied (last 1h)", formatTokenAmount(windowSupplied, decimals)],
          ["Total Pool Collateral (at window start)", formatTokenAmount(poolBefore, decimals)],
          ["Ratio", formatPct(windowSupplied, poolBefore)],
          ["Threshold", `${LP_INFLOW_SUPPLIED_PCT_NUM}%`],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: {
          marketId,
          windowSec: LP_INFLOW_WINDOW_SEC,
          windowSupplied: windowSupplied.toString(),
          poolBefore: poolBefore.toString(),
        },
      });
    }),
    "detector",
  );
}
