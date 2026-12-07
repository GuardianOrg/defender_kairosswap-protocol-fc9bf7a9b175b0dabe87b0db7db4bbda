import { isWatchedMarket } from "../../../watchlist";
import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { withErrorLogging } from "../helpers";

/** Alert on market admin changes for listed and retired markets only (watchlist.ts).
 *
 *  Current SwapCore has no protocol-wide admin control surface — protocol-level
 *  changes (ownership, fees, multisig) come from Admin.sol and are covered by the
 *  Protocol Setters rule. The LEGACY Base SwapCore still has GlobalAdminChange
 *  (protocol-wide pause), handled below; safeOn skips ABIs without it. */
export function registerAdminChanges(contractName: string, chain: string) {
  if (!RULE_FLAGS.adminChanges) return;

  safeOn(
    `${contractName}:GlobalAdminChange`,
    withErrorLogging(`stress:${contractName}:GlobalAdminChange`, async ({ event, context }: any) => {
      const { controlType, isPaused } = event.args;
      await sendStressAlert(context, {
        chain,
        eventType: "globalAdminChange",
        title: `Global Admin: ${controlType} ${isPaused ? "PAUSED" : "unpaused"} (protocol-wide)`,
        severity: isPaused ? "critical" : "warn",
        facts: [
          ["Control", controlType],
          ["Paused", String(isPaused)],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { controlType, isPaused },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:MarketAdminChange`,
    withErrorLogging(`stress:${contractName}:MarketAdminChange`, async ({ event, context }: any) => {
      const { marketId, controlType, isPaused } = event.args;
      if (!isWatchedMarket(chain, marketId)) return;
      const timestamp = Number(event.block.timestamp);
      const eventType = "marketAdminChange";
      // terminateMarket is irreversible, not a pause — phrase the alert accordingly.
      const isTerminate = controlType === "terminateMarket";
      const title = isTerminate
        ? "Market Terminated (irreversible)"
        : `Market Admin: ${controlType} ${isPaused ? "PAUSED" : "unpaused"}`;
      await sendStressAlert(context, {
        chain,
        eventType,
        title,
        severity: isTerminate || isPaused ? "critical" : "warn",
        marketId,
        facts: [
          ["Market", marketId],
          ["Control", controlType],
          ...(isTerminate ? [] : ([["Paused", String(isPaused)]] as Array<[string, string]>)),
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: { marketId, controlType, isPaused },
      });
    }),
    "detector",
  );
}
