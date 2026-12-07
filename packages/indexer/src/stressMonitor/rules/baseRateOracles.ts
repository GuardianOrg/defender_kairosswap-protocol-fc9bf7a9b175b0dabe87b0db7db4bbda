import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { addr, withErrorLogging } from "../helpers";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

type Cfg = {
  eventType: string;
  severity: "critical" | "warn" | "info";
  skip?: (a: any) => boolean;
  build: (a: any) => { title: string; facts: Array<[string, string]>; details: Record<string, unknown> };
};

/** IndexBaseRateV1 / MorphoBaseRateV1 alerts: the freshness bound and ownership. These sit behind the
 *  tenor wrappers and set a market's fixed-leg base rate. IndexClamped is not alerted: Morpho adapters
 *  emit it routinely from share-ratio rounding. */
export function registerBaseRateOracleAlerts(contractName: string, chain: string) {
  if (!RULE_FLAGS.baseRateOracles) return;

  const eventType = (name: string) => `baseRateOracle:${name}`;

  const setters: Record<string, Cfg> = {
    // Capped at deploy, so it can't switch freshness checks off; set too tight, reads go invalid.
    MaxLiveGapUpdated: {
      eventType: eventType("maxLiveGapUpdated"),
      severity: "warn",
      build: (a) => ({
        title: "Base Rate Oracle Max Live Gap Updated",
        facts: [["Old (sec)", a.oldMaxLiveGapSec.toString()], ["New (sec)", a.newMaxLiveGapSec.toString()]],
        details: { oldMaxLiveGapSec: a.oldMaxLiveGapSec.toString(), newMaxLiveGapSec: a.newMaxLiveGapSec.toString() },
      }),
    },
    OwnershipTransferStarted: {
      eventType: eventType("ownershipTransferStarted"),
      severity: "critical",
      build: (a) => ({
        title: "Base Rate Oracle Ownership Transfer Started",
        facts: [["Current", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
    OwnershipTransferred: {
      eventType: eventType("ownershipTransferred"),
      severity: "critical",
      // The constructor row. A renounce (new owner zero) still alerts.
      skip: (a) => addr(a.previousOwner) === ZERO_ADDRESS,
      build: (a) => ({
        title: "Base Rate Oracle Ownership Transferred",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
  };

  for (const [eventName, cfg] of Object.entries(setters)) {
    safeOn(
      `${contractName}:${eventName}`,
      withErrorLogging(`stress:${contractName}:${eventName}`, async ({ event, context }: any) => {
        if (cfg.skip?.(event.args)) return;
        const built = cfg.build(event.args);
        const oracle = addr(event.log.address);
        await sendStressAlert(context, {
          chain,
          eventType: cfg.eventType,
          title: built.title,
          severity: cfg.severity,
          facts: [...built.facts, ["Oracle", oracle]],
          blockNumber: event.block.number,
          logIndex: event.log.logIndex ?? 0,
          timestamp: Number(event.block.timestamp),
          details: { ...built.details, contract: contractName, oracle },
        });
      }),
      "detector",
    );
  }
}
