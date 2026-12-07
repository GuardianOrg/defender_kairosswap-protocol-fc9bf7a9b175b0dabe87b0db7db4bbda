import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { addr, withErrorLogging } from "../helpers";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/** Governance and lifecycle alerts for BaseUpgradableOracleWrapper deployments.
 *
 *  Tier mapping:
 *    🚨 critical — kill switches, ownership transfers, downstream swaps, irreversible renouncement
 *    📣 warn     — 3-day-timelock heads-up events (queued state, transfer started, cutoff released)
 *    🔕 skipped  — constructor bootstrap rows (oldDownstream/previousOwner == 0x0) where the
 *                  event is purely deployment noise, not a governance action
 *
 *  Cancellation events are alerted as `info` so they show in the channel without paging,
 *  giving operators visibility that an in-flight queued change was abandoned.
 */
export function registerWrapperGovernance(contractName: string, kind: "Rate" | "Tenor" | "SidedPremium", chain: string) {
  if (!RULE_FLAGS.wrapperGovernance) return;

  const wrapperEventType = (name: string) => `wrapper:${name}`;
  const kindLabel = `Upgradable${kind}Oracle`;

  // ─── 🚨 Critical ───────────────────────────────────────────────────────────

  safeOn(
    `${contractName}:DownstreamActivated`,
    withErrorLogging(`stress:${contractName}:DownstreamActivated`, async ({ event, context }: any) => {
      const oldDownstream = addr(event.args.oldDownstream);
      const newDownstream = addr(event.args.newDownstream);
      // Skip the constructor bootstrap row — that's deployment noise, not a governance action.
      if (oldDownstream === ZERO_ADDRESS) return;
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("downstreamActivated"),
        title: `${kindLabel}: Downstream Activated (live oracle swapped)`,
        severity: "critical",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Old", oldDownstream],
          ["New", newDownstream],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address), oldDownstream, newDownstream },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:EmergencyCutoffEngaged`,
    withErrorLogging(`stress:${contractName}:EmergencyCutoffEngaged`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("emergencyCutoffEngaged"),
        title: `${kindLabel}: 🚨 Emergency Cutoff ENGAGED`,
        severity: "critical",
        facts: [["Wrapper", addr(event.log.address)]],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address) },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:EmergencyCutoffLockedPermanent`,
    withErrorLogging(`stress:${contractName}:EmergencyCutoffLockedPermanent`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("emergencyCutoffLockedPermanent"),
        title: `${kindLabel}: Cutoff Locked Permanent (wrapper retired)`,
        severity: "critical",
        facts: [["Wrapper", addr(event.log.address)]],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address) },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:UpgradabilityRenounced`,
    withErrorLogging(`stress:${contractName}:UpgradabilityRenounced`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("upgradabilityRenounced"),
        title: `${kindLabel}: Upgradability Renounced (wrapper frozen forever)`,
        severity: "critical",
        facts: [["Wrapper", addr(event.log.address)]],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address) },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:OwnershipTransferred`,
    withErrorLogging(`stress:${contractName}:OwnershipTransferred`, async ({ event, context }: any) => {
      const previousOwner = addr(event.args.previousOwner);
      const newOwner = addr(event.args.newOwner);
      // Skip the constructor row (previousOwner == 0x0) — every deploy emits one.
      if (previousOwner === ZERO_ADDRESS) return;
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("ownershipTransferred"),
        title: `${kindLabel}: Ownership Transferred`,
        severity: "critical",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Previous", previousOwner],
          ["New", newOwner],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address), previousOwner, newOwner },
      });
    }),
    "detector",
  );

  // ─── 📣 Heads-up (warn) ────────────────────────────────────────────────────

  safeOn(
    `${contractName}:DownstreamQueued`,
    withErrorLogging(`stress:${contractName}:DownstreamQueued`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("downstreamQueued"),
        title: `${kindLabel}: Downstream Queued (3-day timelock)`,
        severity: "warn",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Candidate", addr(event.args.newDownstream)],
          ["Activates", event.args.activationTime.toString()],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: {
          kind,
          wrapper: addr(event.log.address),
          newDownstream: addr(event.args.newDownstream),
          activationTime: event.args.activationTime.toString(),
        },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:RenounceUpgradabilityQueued`,
    withErrorLogging(`stress:${contractName}:RenounceUpgradabilityQueued`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("renounceUpgradabilityQueued"),
        title: `${kindLabel}: Renouncement Queued (3-day countdown to permanent freeze)`,
        severity: "warn",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Activates", event.args.activationTime.toString()],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address), activationTime: event.args.activationTime.toString() },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:OwnershipTransferStarted`,
    withErrorLogging(`stress:${contractName}:OwnershipTransferStarted`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("ownershipTransferStarted"),
        title: `${kindLabel}: Ownership Transfer Started (awaiting acceptOwnership)`,
        severity: "warn",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Previous", addr(event.args.previousOwner)],
          ["New", addr(event.args.newOwner)],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: {
          kind,
          wrapper: addr(event.log.address),
          previousOwner: addr(event.args.previousOwner),
          newOwner: addr(event.args.newOwner),
        },
      });
    }),
    "detector",
  );

  // Tenor wrappers only (safeOn skips ABIs without it) — changes which
  // downstream tenors a full quote requires.
  safeOn(
    `${contractName}:RequiredTenorsUpdated`,
    withErrorLogging(`stress:${contractName}:RequiredTenorsUpdated`, async ({ event, context }: any) => {
      const tenors = event.args.tenors.map(String).join(",");
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("requiredTenorsUpdated"),
        title: `${kindLabel}: Required Tenors Updated`,
        severity: "warn",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Tenors (sec)", tenors],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address), tenors },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:EmergencyCutoffReleased`,
    withErrorLogging(`stress:${contractName}:EmergencyCutoffReleased`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("emergencyCutoffReleased"),
        title: `${kindLabel}: Emergency Cutoff Released`,
        severity: "warn",
        facts: [["Wrapper", addr(event.log.address)]],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address) },
      });
    }),
    "detector",
  );

  // ─── ℹ️ Cancellations (info) ───────────────────────────────────────────────

  safeOn(
    `${contractName}:DownstreamCancelled`,
    withErrorLogging(`stress:${contractName}:DownstreamCancelled`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("downstreamCancelled"),
        title: `${kindLabel}: Queued Downstream Cancelled`,
        severity: "info",
        facts: [
          ["Wrapper", addr(event.log.address)],
          ["Cancelled Candidate", addr(event.args.cancelledDownstream)],
        ],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address), cancelledDownstream: addr(event.args.cancelledDownstream) },
      });
    }),
    "detector",
  );

  safeOn(
    `${contractName}:RenounceUpgradabilityCancelled`,
    withErrorLogging(`stress:${contractName}:RenounceUpgradabilityCancelled`, async ({ event, context }: any) => {
      await sendStressAlert(context, {
        chain,
        eventType: wrapperEventType("renounceUpgradabilityCancelled"),
        title: `${kindLabel}: Queued Renouncement Cancelled`,
        severity: "info",
        facts: [["Wrapper", addr(event.log.address)]],
        blockNumber: event.block.number,
        logIndex: event.log.logIndex ?? 0,
        timestamp: Number(event.block.timestamp),
        details: { kind, wrapper: addr(event.log.address) },
      });
    }),
    "detector",
  );
}
