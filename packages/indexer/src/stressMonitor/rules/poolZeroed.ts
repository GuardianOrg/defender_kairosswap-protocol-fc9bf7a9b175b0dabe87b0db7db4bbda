import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { withErrorLogging } from "../helpers";

/** Pool collateral exhausted — LPs have been wiped out for this market. Always alerts. */
export function registerPoolZeroed(contractName: string, chain: string) {
  if (!RULE_FLAGS.poolZeroed) return;
  const key = `${contractName}:PoolCollateralZeroed`;
  safeOn(
    key,
    withErrorLogging(`stress:${key}`, async ({ event, context }: any) => {
      const marketId = event.args.marketId;
      const timestamp = Number(event.block.timestamp);
      const eventType = "poolZeroed";
      await sendStressAlert(context, {
        chain,
        eventType,
        title: "Pool Collateral Zeroed",
        severity: "critical",
        marketId,
        facts: [["Market", marketId]],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: { marketId },
      });
    }),
    "detector",
  );
}
