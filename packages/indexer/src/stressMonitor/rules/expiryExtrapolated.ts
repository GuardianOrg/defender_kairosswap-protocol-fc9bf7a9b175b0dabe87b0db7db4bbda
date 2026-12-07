import schema from "ponder:schema";
import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { withErrorLogging } from "../helpers";

/** A swap settled past the grace period on an EXTRAPOLATED oracle index — the
 *  reference oracle is genuinely dead (the update retry failed on a guaranteed
 *  gas budget) and the market was terminated for new swaps as a side effect.
 *  Always alerts: this is a permanent market wind-down, not a transient state. */
export function registerExpiryExtrapolated(contractName: string, chain: string) {
  if (!RULE_FLAGS.expiryExtrapolated) return;
  const key = `${contractName}:ExpiryIndexExtrapolated`;
  safeOn(
    key,
    withErrorLogging(`stress:${key}`, async ({ event, context }: any) => {
      const timestamp = Number(event.block.timestamp);
      // marketId is not on the event; the swap row carries it (indexed at
      // SwapCreated). Detectors run after primary handlers, so the row exists
      // for any swap this deployment has seen open.
      const swap = await context.db.find(schema.swaps, { id: `${chain}-${event.args.swapId}` });
      const marketId = swap?.marketId ?? undefined;
      await sendStressAlert(context, {
        chain,
        eventType: "expiryExtrapolated",
        title: "Settlement on Extrapolated Index — Oracle Dead, Market Terminated",
        severity: "critical",
        marketId,
        facts: [
          ["Swap", event.args.swapId],
          ["Oracle", event.args.oracle],
          ["Last real observation", new Date(Number(event.args.lastUpdate) * 1000).toISOString()],
          ["Expiry settled for", new Date(Number(event.args.expiryTime) * 1000).toISOString()],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: {
          marketId: marketId ?? null,
          swapId: event.args.swapId,
          oracle: event.args.oracle,
          expiryTime: Number(event.args.expiryTime),
          lastUpdate: Number(event.args.lastUpdate),
        },
      });
    }),
    "detector",
  );
}
