import { safeOn } from "../../lib/safeOn";
import { FUNDING_CHECKPOINT_FAILED_DEDUP_SEC, RULE_FLAGS } from "../config";
import { shouldAlert } from "../dedup";
import { sendStressAlert } from "../notify";
import { addr, withErrorLogging } from "../helpers";

type Cfg = {
  eventType: string;
  severity: "critical" | "warn" | "info";
  build: (a: any) => { title: string; facts: Array<[string, string]>; details: Record<string, unknown> };
};

/** The constructor emits ForwarderUpdated, WorkflowIdUpdated and OwnershipTransferred from zero. A zero
 *  previous value can't tell it apart (activating a pin on an unpinned feed also starts from a zero
 *  workflow ID), so skip the contract-creation transaction itself. */
const isDeployment = (event: any) => !event.transaction?.to;

/** CreFundingFeed alerts: pause, the timelocked forwarder and workflow ID, checkpoint wiring and
 *  ownership, plus failed market checkpoints. A feed is a funding book's index source, so a bad
 *  forwarder or workflow ID can feed it any rate within its bound. */
export function registerFundingFeedAlerts(contractName: string, chain: string) {
  if (!RULE_FLAGS.fundingFeeds) return;

  const eventType = (name: string) => `fundingFeed:${name}`;

  const setters: Record<string, Cfg> = {
    Paused: {
      eventType: eventType("paused"),
      severity: "critical",
      build: () => ({ title: "Funding Feed PAUSED (reports rejected)", facts: [], details: {} }),
    },
    Unpaused: {
      eventType: eventType("unpaused"),
      severity: "warn",
      build: () => ({ title: "Funding Feed Unpaused", facts: [], details: {} }),
    },
    ForwarderChangeQueued: {
      eventType: eventType("forwarderChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Funding Feed Forwarder Change Queued",
        facts: [["New Forwarder", addr(a.forwarder)], ["Activates", a.activationTime.toString()]],
        details: { forwarder: addr(a.forwarder), activationTime: a.activationTime.toString() },
      }),
    },
    ForwarderUpdated: {
      eventType: eventType("forwarderUpdated"),
      severity: "critical",
      build: (a) => ({
        title: "Funding Feed Forwarder Changed",
        facts: [["Previous", addr(a.previousForwarder)], ["New", addr(a.newForwarder)]],
        details: { previousForwarder: addr(a.previousForwarder), newForwarder: addr(a.newForwarder) },
      }),
    },
    ForwarderChangeCancelled: {
      eventType: eventType("forwarderChangeCancelled"),
      severity: "info",
      build: (a) => ({
        title: "Funding Feed Queued Forwarder Cancelled",
        facts: [["Cancelled Forwarder", addr(a.forwarder)]],
        details: { forwarder: addr(a.forwarder) },
      }),
    },
    WorkflowIdChangeQueued: {
      eventType: eventType("workflowIdChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Funding Feed Workflow ID Change Queued",
        facts: [["New Workflow ID", a.workflowId], ["Activates", a.activationTime.toString()]],
        details: { workflowId: a.workflowId, activationTime: a.activationTime.toString() },
      }),
    },
    WorkflowIdUpdated: {
      eventType: eventType("workflowIdUpdated"),
      severity: "critical",
      build: (a) => ({
        title: "Funding Feed Workflow ID Changed (previous ID still accepted until retired)",
        facts: [["Previous", a.previousWorkflowId], ["New", a.newWorkflowId]],
        details: { previousWorkflowId: a.previousWorkflowId, newWorkflowId: a.newWorkflowId },
      }),
    },
    WorkflowIdChangeCancelled: {
      eventType: eventType("workflowIdChangeCancelled"),
      severity: "info",
      build: (a) => ({
        title: "Funding Feed Queued Workflow ID Cancelled",
        facts: [["Cancelled Workflow ID", a.workflowId]],
        details: { workflowId: a.workflowId },
      }),
    },
    PreviousWorkflowIdRetired: {
      eventType: eventType("previousWorkflowIdRetired"),
      severity: "info",
      build: (a) => ({
        title: "Funding Feed Previous Workflow ID Retired",
        facts: [["Retired Workflow ID", a.workflowId]],
        details: { workflowId: a.workflowId },
      }),
    },
    CheckpointTargetSet: {
      eventType: eventType("checkpointTargetSet"),
      severity: "warn",
      build: (a) => ({
        title: "Funding Feed Checkpoint Target Set (one-shot)",
        facts: [["Target", addr(a.target)], ["Market", a.marketId]],
        details: { target: addr(a.target), marketId: a.marketId },
      }),
    },
    OwnershipTransferStarted: {
      eventType: eventType("ownershipTransferStarted"),
      severity: "critical",
      build: (a) => ({
        title: "Funding Feed Ownership Transfer Started",
        facts: [["Current", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
    OwnershipTransferred: {
      eventType: eventType("ownershipTransferred"),
      severity: "critical",
      build: (a) => ({
        title: "Funding Feed Ownership Transferred",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
  };

  for (const [eventName, cfg] of Object.entries(setters)) {
    safeOn(
      `${contractName}:${eventName}`,
      withErrorLogging(`stress:${contractName}:${eventName}`, async ({ event, context }: any) => {
        if (isDeployment(event)) return;
        const built = cfg.build(event.args);
        const feed = addr(event.log.address);
        await sendStressAlert(context, {
          chain,
          eventType: cfg.eventType,
          title: built.title,
          severity: cfg.severity,
          facts: [...built.facts, ["Feed", feed]],
          blockNumber: event.block.number,
          logIndex: event.log.logIndex ?? 0,
          timestamp: Number(event.block.timestamp),
          details: { ...built.details, contract: contractName, feed },
        });
      }),
      "detector",
    );
  }

  // The report still published; the market's index just wasn't closed at the stored rate, so it
  // accrues the gap at whatever rate its next update reads.
  safeOn(
    `${contractName}:CheckpointFailed`,
    withErrorLogging(`stress:${contractName}:CheckpointFailed`, async ({ event, context }: any) => {
      const { marketId, hour } = event.args;
      const type = eventType("checkpointFailed");
      const timestamp = Number(event.block.timestamp);
      if (!(await shouldAlert(context, chain, type, marketId, FUNDING_CHECKPOINT_FAILED_DEDUP_SEC, timestamp))) return;
      const feed = addr(event.log.address);
      await sendStressAlert(context, {
        chain,
        eventType: type,
        title: "Funding Feed Checkpoint Failed (market index not closed at the stored rate)",
        severity: "critical",
        marketId,
        facts: [
          ["Market", marketId],
          ["Hour", new Date(Number(hour) * 3600 * 1000).toISOString()],
          ["Feed", feed],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp,
        details: { contract: contractName, feed, marketId, hour: hour.toString() },
      });
    }),
    "detector",
  );
}
