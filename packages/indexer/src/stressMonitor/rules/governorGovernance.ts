import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { withErrorLogging } from "../helpers";

/** SwapStoreGovernor surveillance. The governor is the most powerful principal
 *  in the protocol until upgradability is renounced — a queued implementation
 *  swap can move all store-held funds after its 3-day timelock. Queued steps
 *  alert as warn (cancellable countdown), executions and guardian changes as
 *  critical, cancellations as warn (veto/backout — still worth eyes). */
export function registerGovernorGovernance(contractName: string, chain: string) {
  if (!RULE_FLAGS.governorGovernance) return;

  const rules: Array<{ event: string; title: string; severity: "warn" | "critical"; facts: (a: any) => Array<[string, string]> }> = [
    {
      event: "ImplementationQueued",
      title: "Governor: Implementation Queued (3-day countdown to logic swap)",
      severity: "warn",
      facts: (a) => [["New implementation", a.newImplementation], ["Activates", new Date(Number(a.activationTime) * 1000).toISOString()]],
    },
    {
      event: "ImplementationActivated",
      title: "Governor: 🚨 Implementation ACTIVATED (protocol logic swapped)",
      severity: "critical",
      facts: (a) => [["Old", a.oldImplementation], ["New", a.newImplementation], ["Generation", String(a.generation)]],
    },
    {
      event: "ImplementationCancelled",
      title: "Governor: Implementation Cancelled",
      severity: "warn",
      facts: (a) => [["Cancelled implementation", a.cancelledImplementation]],
    },
    {
      event: "OwnershipTransferQueued",
      title: "Governor: Ownership Transfer Queued (7-day countdown)",
      severity: "warn",
      facts: (a) => [["New owner", a.newOwner], ["Activates", new Date(Number(a.activationTime) * 1000).toISOString()]],
    },
    { event: "OwnershipTransferCancelled", title: "Governor: Ownership Transfer Cancelled", severity: "warn", facts: () => [] },
    {
      event: "OwnershipTransferred",
      title: "Governor: 🚨 Ownership TRANSFERRED",
      severity: "critical",
      facts: (a) => [["Previous", a.previousOwner], ["New", a.newOwner]],
    },
    {
      event: "GuardianTransferred",
      title: "Governor: Guardian Key Transferred",
      severity: "critical",
      facts: (a) => [["Old guardian", a.oldGuardian], ["New guardian", a.newGuardian]],
    },
    { event: "GuardianRetired", title: "Governor: Guardian Retired", severity: "critical", facts: () => [] },
    {
      event: "RenounceUpgradabilityQueued",
      title: "Governor: Renounce Queued (3-day countdown to permanent freeze)",
      severity: "warn",
      facts: (a) => [["Activates", new Date(Number(a.activationTime) * 1000).toISOString()]],
    },
    { event: "RenounceUpgradabilityCancelled", title: "Governor: Renounce Cancelled", severity: "warn", facts: () => [] },
    {
      event: "UpgradabilityRenounced",
      title: "Governor: Upgradability RENOUNCED (implementation frozen forever)",
      severity: "critical",
      facts: () => [],
    },
  ];

  for (const rule of rules) {
    const key = `${contractName}:${rule.event}`;
    safeOn(
      key,
      withErrorLogging(`stress:${key}`, async ({ event, context }: any) => {
        await sendStressAlert(context, {
          chain,
          eventType: `governor${rule.event}`,
          title: rule.title,
          severity: rule.severity,
          facts: rule.facts(event.args),
          blockNumber: event.block.number,
          logIndex: event.log.logIndex ?? 0,
          timestamp: Number(event.block.timestamp),
          details: { governor: event.log.address },
        });
      }),
      "detector",
    );
  }
}
