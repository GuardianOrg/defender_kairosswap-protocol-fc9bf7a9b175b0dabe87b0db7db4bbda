import schema from "ponder:schema";
import { and, eq, gte, sql } from "ponder";
import { safeOn } from "../../lib/safeOn";
import {
  CONCENTRATION_BUY_PCT_DEN,
  CONCENTRATION_BUY_PCT_NUM,
  CONCENTRATION_BUY_WINDOW_SEC,
  RULE_FLAGS,
} from "../config";
import { shouldAlert } from "../dedup";
import { sendStressAlert } from "../notify";
import { formatPct, formatTokenAmount, withErrorLogging } from "../helpers";

async function sumTextBigint(
  db: any,
  table: any,
  column: any,
  conds: any[],
): Promise<bigint> {
  const [row] = await db
    .select({ total: sql<string>`COALESCE(SUM(CAST(${column} AS NUMERIC)), 0)::text` })
    .from(table)
    .where(and(...conds));
  return BigInt(row?.total ?? "0");
}

/** Fire when >=10% of a market's LP-supplied collateral is bought in a 15min window.
 *  Catches arb/front-running against pending rate moves. */
export function registerConcentrationBuy(contractName: string, chain: string) {
  if (!RULE_FLAGS.concentrationBuy) return;
  safeOn(
    `${contractName}:SwapCreated`,
    withErrorLogging(`stress:${contractName}:SwapCreated:concentrationBuy`, async ({ event, context }: any) => {
      const marketId = event.args.marketId;
      const timestamp = Number(event.block.timestamp);
      const windowStart = timestamp - CONCENTRATION_BUY_WINDOW_SEC;
      const db = context.db.sql;

      // Denominator: total LP-supplied collateral (all-time supplied minus withdrawn) for the market.
      const supplied = await sumTextBigint(
        db,
        schema.collateralSupplied,
        schema.collateralSupplied.amount,
        [eq(schema.collateralSupplied.chain, chain), eq(schema.collateralSupplied.marketId, marketId)],
      );
      const withdrawn = await sumTextBigint(
        db,
        schema.collateralTokenWithdrawn,
        schema.collateralTokenWithdrawn.amount,
        [eq(schema.collateralTokenWithdrawn.chain, chain), eq(schema.collateralTokenWithdrawn.marketId, marketId)],
      );
      const lpCollateral = supplied - withdrawn;
      if (lpCollateral <= 0n) return;

      // Numerator: poolCollateralBacking summed over the window (from `swaps` table, populated
      // by the SwapCreated handler before this detector runs).
      const windowBacking = await sumTextBigint(
        db,
        schema.swaps,
        schema.swaps.poolCollateralBacking,
        [
          eq(schema.swaps.chain, chain),
          eq(schema.swaps.marketId, marketId),
          gte(schema.swaps.createdTimestamp, windowStart),
        ],
      );

      if (windowBacking * CONCENTRATION_BUY_PCT_DEN < lpCollateral * CONCENTRATION_BUY_PCT_NUM) return;

      const eventType = "concentrationBuy";
      if (!(await shouldAlert(context, chain, eventType, marketId, CONCENTRATION_BUY_WINDOW_SEC, timestamp))) return;

      // Collateral-token decimals for human-readable amounts. The row is normally
      // present (MarketCreated is indexed before any swap); if it's missing,
      // `decimals` is undefined and formatTokenAmount falls back to the raw value.
      const tokenRow = await context.db.find(schema.marketToken, { id: `${chain}-${marketId}` });
      const decimals = tokenRow?.decimals;

      await sendStressAlert(context, {
        chain,
        eventType,
        title: "Concentration Buy",
        severity: "warn",
        marketId,
        facts: [
          ["Market", marketId],
          ["LP Collateral Locked (last 15m)", formatTokenAmount(windowBacking, decimals)],
          ["Total Pool Collateral (current)", formatTokenAmount(lpCollateral, decimals)],
          ["Ratio", formatPct(windowBacking, lpCollateral)],
          ["Threshold", `${CONCENTRATION_BUY_PCT_NUM}%`],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: {
          marketId,
          windowSec: CONCENTRATION_BUY_WINDOW_SEC,
          windowBacking: windowBacking.toString(),
          lpCollateral: lpCollateral.toString(),
        },
      });
    }),
    "detector",
  );
}
