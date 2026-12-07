import { safeOn } from "../../lib/safeOn";
import { RULE_FLAGS } from "../config";
import { sendStressAlert } from "../notify";
import { addr, withErrorLogging } from "../helpers";

/** Always alert on every protocol-level setter: Admin contract fee/multisig/ownership
 *  changes, and oracle signer/threshold/ownership changes. No threshold, no dedup. */
export function registerProtocolSetters(contractName: string, chain: string) {
  if (!RULE_FLAGS.protocolSetters) return;

  type EventBuilder = (args: any) => { title: string; facts: Array<[string, string]>; details: Record<string, unknown> };

  const setters: Record<string, { eventType: string; severity: "critical" | "warn" | "info"; build: EventBuilder }> = {
    // ─── Admin contract ────────────────────────────────────────────
    "ProtocolFeeRateChanged": {
      eventType: "protocolFeeRateChanged",
      severity: "warn",
      build: (a) => ({
        title: "Protocol Fee Rate Changed",
        facts: [["Old", a.oldRate.toString()], ["New", a.newRate.toString()]],
        details: { oldRate: a.oldRate.toString(), newRate: a.newRate.toString() },
      }),
    },
    "ProtocolFeeRateQueued": {
      eventType: "protocolFeeRateQueued",
      severity: "info",
      build: (a) => ({
        title: "Protocol Fee Rate Queued",
        facts: [["New", a.newRate.toString()], ["Activates", a.activationTime.toString()]],
        details: { newRate: a.newRate.toString(), activationTime: a.activationTime.toString() },
      }),
    },
    "ProtocolMultisigChanged": {
      eventType: "protocolMultisigChanged",
      severity: "critical",
      build: (a) => ({
        title: "Protocol Multisig Changed",
        facts: [["Old", addr(a.oldMultisig)], ["New", addr(a.newMultisig)]],
        details: { oldMultisig: addr(a.oldMultisig), newMultisig: addr(a.newMultisig) },
      }),
    },
    "CreatorFeeShareChanged": {
      eventType: "creatorFeeShareChanged",
      severity: "warn",
      build: (a) => ({
        title: "Creator Fee Share Changed",
        facts: [["Old", a.oldShare.toString()], ["New", a.newShare.toString()]],
        details: { oldShare: a.oldShare.toString(), newShare: a.newShare.toString() },
      }),
    },
    "CreatorFeeShareQueued": {
      eventType: "creatorFeeShareQueued",
      severity: "info",
      build: (a) => ({
        title: "Creator Fee Share Queued",
        facts: [["New", a.newShare.toString()], ["Activates", a.activationTime.toString()]],
        details: { newShare: a.newShare.toString(), activationTime: a.activationTime.toString() },
      }),
    },
    "MarketCreationFeeTokenChanged": {
      eventType: "marketCreationFeeTokenChanged",
      severity: "warn",
      build: (a) => ({
        title: "Market Creation Fee Token Changed",
        facts: [["Old", addr(a.oldToken)], ["New", addr(a.newToken)]],
        details: { oldToken: addr(a.oldToken), newToken: addr(a.newToken) },
      }),
    },
    "MarketCreationFeeAmountChanged": {
      eventType: "marketCreationFeeAmountChanged",
      severity: "warn",
      build: (a) => ({
        title: "Market Creation Fee Amount Changed",
        facts: [["Old", a.oldAmount.toString()], ["New", a.newAmount.toString()]],
        details: { oldAmount: a.oldAmount.toString(), newAmount: a.newAmount.toString() },
      }),
    },
    "CreatorFeeShareCancelled": {
      eventType: "creatorFeeShareCancelled",
      severity: "info",
      build: () => ({ title: "Creator Fee Share Change Cancelled", facts: [], details: {} }),
    },
    "MarketCreationFeeCancelled": {
      eventType: "marketCreationFeeCancelled",
      severity: "info",
      build: () => ({ title: "Market Creation Fee Change Cancelled", facts: [], details: {} }),
    },
    "SettlementGracePeriodQueued": {
      eventType: "settlementGracePeriodQueued",
      severity: "info",
      build: (a) => ({
        title: "Settlement Grace Period Queued",
        facts: [["New", a.newValue.toString()], ["Activates", a.activationTime.toString()]],
        details: { newValue: a.newValue.toString(), activationTime: a.activationTime.toString() },
      }),
    },
    "SettlementGracePeriodChanged": {
      eventType: "settlementGracePeriodChanged",
      severity: "warn",
      build: (a) => ({
        title: "Settlement Grace Period Changed",
        facts: [["Old", a.oldValue.toString()], ["New", a.newValue.toString()]],
        details: { oldValue: a.oldValue.toString(), newValue: a.newValue.toString() },
      }),
    },
    "OwnershipRenounceQueued": {
      eventType: "adminOwnershipRenounceQueued",
      severity: "critical",
      build: (a) => ({
        title: "Admin Ownership Renouncement Queued (countdown to permanent)",
        facts: [["Activates", a.activationTime.toString()]],
        details: { activationTime: a.activationTime.toString() },
      }),
    },
    "OwnershipRenounceCancelled": {
      eventType: "adminOwnershipRenounceCancelled",
      severity: "warn",
      build: () => ({ title: "Admin Ownership Renouncement Cancelled", facts: [], details: {} }),
    },
    "OwnershipRenounced": {
      eventType: "adminOwnershipRenounced",
      severity: "critical",
      build: () => ({ title: "Admin Ownership RENOUNCED (permanent — no owner)", facts: [], details: {} }),
    },
    "OwnershipTransferQueued": {
      eventType: "adminOwnershipTransferQueued",
      severity: "critical",
      build: (a) => ({
        title: "Admin Ownership Transfer Queued",
        facts: [["New Owner", addr(a.newOwner)], ["Activates", a.activationTime.toString()]],
        details: { newOwner: addr(a.newOwner), activationTime: a.activationTime.toString() },
      }),
    },
    "OwnershipTransferCancelled": {
      eventType: "adminOwnershipTransferCancelled",
      severity: "warn",
      build: () => ({ title: "Admin Ownership Transfer Cancelled", facts: [], details: {} }),
    },
    "OwnershipTransferStarted": {
      eventType: "ownershipTransferStarted",
      severity: "critical",
      build: (a) => ({
        title: "Ownership Transfer Started",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
    "OwnershipTransferred": {
      eventType: "ownershipTransferred",
      severity: "critical",
      build: (a) => ({
        title: "Ownership Transferred",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
  };

  for (const [eventName, cfg] of Object.entries(setters)) {
    safeOn(
      `${contractName}:${eventName}`,
      withErrorLogging(`stress:${contractName}:${eventName}`, async ({ event, context }: any) => {
        const built = cfg.build(event.args);
        const timestamp = Number(event.block.timestamp);
        const logIndex = event.log.logIndex ?? 0;
        await sendStressAlert(context, {
          chain,
          eventType: cfg.eventType,
          title: built.title,
          severity: cfg.severity,
          facts: built.facts,
          blockNumber: event.block.number,
          logIndex,
          timestamp,
          details: { ...built.details, contract: contractName },
        });
      }),
      "detector",
    );
  }
}

/** Oracle-signer and threshold setters on KairosOracle/FixedRatePricingOracle contracts.
 *  Always alert — quorum safety changes are protocol-level governance events. */
export function registerOracleSetters(contractName: string, chain: string) {
  if (!RULE_FLAGS.protocolSetters) return;

  const oracleEventType = (name: string) => `oracle:${name}`;

  type Cfg = { eventType: string; severity: "critical" | "warn" | "info"; build: (a: any) => { title: string; facts: Array<[string, string]>; details: Record<string, unknown> } };

  const sharedSetters: Record<string, Cfg> = {
    "SignerAdded": {
      eventType: oracleEventType("signerAdded"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Signer Added",
        facts: [["Signer", addr(a.signer)]],
        details: { signer: addr(a.signer) },
      }),
    },
    "SignerRemoved": {
      eventType: oracleEventType("signerRemoved"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Signer Removed",
        facts: [["Signer", addr(a.signer)]],
        details: { signer: addr(a.signer) },
      }),
    },
    "RequiredSignaturesUpdated": {
      eventType: oracleEventType("requiredSignaturesUpdated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Required Signatures Updated",
        facts: [["Old", a.oldValue.toString()], ["New", a.newValue.toString()]],
        details: { oldValue: a.oldValue.toString(), newValue: a.newValue.toString() },
      }),
    },
    "SignerChangeQueued": {
      eventType: oracleEventType("signerChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: `Oracle Signer Change Queued (${a.isAddition ? "add" : "remove"})`,
        facts: [["Signer", addr(a.signer)], ["Activates", a.activationTime.toString()]],
        details: { signer: addr(a.signer), isAddition: a.isAddition, activationTime: a.activationTime.toString() },
      }),
    },
    "SignerChangeCancelled": {
      eventType: oracleEventType("signerChangeCancelled"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Signer Change Cancelled",
        facts: [["Signer", addr(a.signer)], ["IsAddition", String(a.isAddition)]],
        details: { signer: addr(a.signer), isAddition: a.isAddition },
      }),
    },
    "ThresholdChangeQueued": {
      eventType: oracleEventType("thresholdChangeQueued"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Threshold Change Queued",
        facts: [["New Threshold", a.newThreshold.toString()], ["Activates", a.activationTime.toString()]],
        details: { newThreshold: a.newThreshold.toString(), activationTime: a.activationTime.toString() },
      }),
    },
    "ThresholdChangeCancelled": {
      eventType: oracleEventType("thresholdChangeCancelled"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Threshold Change Cancelled",
        facts: [["Cancelled Threshold", a.cancelledThreshold.toString()]],
        details: { cancelledThreshold: a.cancelledThreshold.toString() },
      }),
    },
    "OwnershipTransferStarted": {
      eventType: oracleEventType("ownershipTransferStarted"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Ownership Transfer Started",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },
    "OwnershipTransferred": {
      eventType: oracleEventType("ownershipTransferred"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Ownership Transferred",
        facts: [["Previous", addr(a.previousOwner)], ["New", addr(a.newOwner)]],
        details: { previousOwner: addr(a.previousOwner), newOwner: addr(a.newOwner) },
      }),
    },

    // ─── KairosOracle: direct setters (no timelock) ──────────────────────
    "RateBoundsUpdated": {
      eventType: oracleEventType("rateBoundsUpdated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Rate Bounds Updated",
        facts: [
          ["Old Min", a.oldMin.toString()],
          ["Old Max", a.oldMax.toString()],
          ["New Min", a.newMin.toString()],
          ["New Max", a.newMax.toString()],
        ],
        details: {
          oldMin: a.oldMin.toString(), newMin: a.newMin.toString(),
          oldMax: a.oldMax.toString(), newMax: a.newMax.toString(),
        },
      }),
    },
    "MaxRateChangeUpdated": {
      eventType: oracleEventType("maxRateChangeUpdated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Max Rate Change Updated",
        facts: [["Old", a.oldValue.toString()], ["New", a.newValue.toString()]],
        details: { oldValue: a.oldValue.toString(), newValue: a.newValue.toString() },
      }),
    },

    // ─── FixedRatePricingOracle / BaseTimelockedOracle: queue/activate ───
    "RateBoundsChangeQueued": {
      eventType: oracleEventType("rateBoundsChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Rate Bounds Change Queued",
        facts: [
          ["New Min", a.newMinRateBoundWad.toString()],
          ["New Max", a.newMaxRateBoundWad.toString()],
          ["Activates", a.activationTime.toString()],
        ],
        details: {
          newMinRateBoundWad: a.newMinRateBoundWad.toString(),
          newMaxRateBoundWad: a.newMaxRateBoundWad.toString(),
          activationTime: a.activationTime.toString(),
        },
      }),
    },
    "RateBoundsChangeActivated": {
      eventType: oracleEventType("rateBoundsChangeActivated"),
      severity: "critical",
      // `forced` was added to the current signature; older 4-arg variants
      // encode its absence faithfully (omit the fact, null in details) — a
      // fabricated `false` would be indistinguishable from a real non-forced
      // activation.
      build: (a) => ({
        title: "Oracle Rate Bounds Change Activated",
        facts: [
          ["Old Min", a.oldMinRateBoundWad.toString()],
          ["Old Max", a.oldMaxRateBoundWad.toString()],
          ["New Min", a.newMinRateBoundWad.toString()],
          ["New Max", a.newMaxRateBoundWad.toString()],
          ...(a.forced !== undefined ? ([["Forced", String(a.forced)]] as Array<[string, string]>) : []),
        ],
        details: {
          oldMinRateBoundWad: a.oldMinRateBoundWad.toString(),
          oldMaxRateBoundWad: a.oldMaxRateBoundWad.toString(),
          newMinRateBoundWad: a.newMinRateBoundWad.toString(),
          newMaxRateBoundWad: a.newMaxRateBoundWad.toString(),
          forced: a.forced === undefined ? null : Boolean(a.forced),
        },
      }),
    },
    "RateBoundsChangeCancelled": {
      eventType: oracleEventType("rateBoundsChangeCancelled"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Rate Bounds Change Cancelled",
        facts: [
          ["Cancelled Min", a.cancelledMinRateBoundWad.toString()],
          ["Cancelled Max", a.cancelledMaxRateBoundWad.toString()],
        ],
        details: {
          cancelledMinRateBoundWad: a.cancelledMinRateBoundWad.toString(),
          cancelledMaxRateBoundWad: a.cancelledMaxRateBoundWad.toString(),
        },
      }),
    },
    "MaxRateChangeChangeQueued": {
      eventType: oracleEventType("maxRateChangeChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Max Rate Adj Change Queued",
        facts: [
          ["New", a.newMaxRateChangeWad.toString()],
          ["Activates", a.activationTime.toString()],
        ],
        details: {
          newMaxRateChangeWad: a.newMaxRateChangeWad.toString(),
          activationTime: a.activationTime.toString(),
        },
      }),
    },
    "MaxRateChangeChangeActivated": {
      eventType: oracleEventType("maxRateChangeChangeActivated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Max Rate Adj Change Activated",
        facts: [["Old", a.oldMaxRateChangeWad.toString()], ["New", a.newMaxRateChangeWad.toString()]],
        details: {
          oldMaxRateChangeWad: a.oldMaxRateChangeWad.toString(),
          newMaxRateChangeWad: a.newMaxRateChangeWad.toString(),
        },
      }),
    },
    "MaxRateChangeChangeCancelled": {
      eventType: oracleEventType("maxRateChangeChangeCancelled"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Max Rate Adj Change Cancelled",
        facts: [["Cancelled", a.cancelledMaxRateChangeWad.toString()]],
        details: { cancelledMaxRateChangeWad: a.cancelledMaxRateChangeWad.toString() },
      }),
    },

    // ─── Pausable + timelocked config (MaxAge / MinUpdateInterval / TenorBuckets).
    // A paused oracle silently stalls rate updates downstream — critical.
    "Paused": {
      eventType: oracleEventType("paused"),
      severity: "critical",
      build: () => ({ title: "Oracle PAUSED (updates stalled)", facts: [], details: {} }),
    },
    "Unpaused": {
      eventType: oracleEventType("unpaused"),
      severity: "warn",
      build: () => ({ title: "Oracle Unpaused", facts: [], details: {} }),
    },
    "MaxAgeChangeQueued": {
      eventType: oracleEventType("maxAgeChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Max Age Change Queued",
        facts: [["New (sec)", a.newMaxAgeSec.toString()], ["Activates", a.activationTime.toString()]],
        details: { newMaxAgeSec: a.newMaxAgeSec.toString(), activationTime: a.activationTime.toString() },
      }),
    },
    "MaxAgeChangeActivated": {
      eventType: oracleEventType("maxAgeChangeActivated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Max Age Change Activated (staleness bound moved)",
        facts: [["Old (sec)", a.oldMaxAgeSec.toString()], ["New (sec)", a.newMaxAgeSec.toString()]],
        details: { oldMaxAgeSec: a.oldMaxAgeSec.toString(), newMaxAgeSec: a.newMaxAgeSec.toString() },
      }),
    },
    "MaxAgeChangeCancelled": {
      eventType: oracleEventType("maxAgeChangeCancelled"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Max Age Change Cancelled",
        facts: [["Cancelled (sec)", a.cancelledMaxAgeSec.toString()]],
        details: { cancelledMaxAgeSec: a.cancelledMaxAgeSec.toString() },
      }),
    },
    "MinUpdateIntervalChangeQueued": {
      eventType: oracleEventType("minUpdateIntervalChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Min Update Interval Change Queued",
        facts: [["New (sec)", a.newMinUpdateIntervalSec.toString()], ["Activates", a.activationTime.toString()]],
        details: {
          newMinUpdateIntervalSec: a.newMinUpdateIntervalSec.toString(),
          activationTime: a.activationTime.toString(),
        },
      }),
    },
    "MinUpdateIntervalChangeActivated": {
      eventType: oracleEventType("minUpdateIntervalChangeActivated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Min Update Interval Change Activated",
        facts: [["Old (sec)", a.oldMinUpdateIntervalSec.toString()], ["New (sec)", a.newMinUpdateIntervalSec.toString()]],
        details: {
          oldMinUpdateIntervalSec: a.oldMinUpdateIntervalSec.toString(),
          newMinUpdateIntervalSec: a.newMinUpdateIntervalSec.toString(),
        },
      }),
    },
    "MinUpdateIntervalChangeCancelled": {
      eventType: oracleEventType("minUpdateIntervalChangeCancelled"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Min Update Interval Change Cancelled",
        facts: [["Cancelled (sec)", a.cancelledMinUpdateIntervalSec.toString()]],
        details: { cancelledMinUpdateIntervalSec: a.cancelledMinUpdateIntervalSec.toString() },
      }),
    },
    "TenorBucketsChangeQueued": {
      eventType: oracleEventType("tenorBucketsChangeQueued"),
      severity: "warn",
      build: (a) => ({
        title: "Oracle Tenor Buckets Change Queued",
        facts: [
          ["New Buckets", a.newTenorBuckets.map(String).join(",")],
          ["Activates", a.activationTime.toString()],
        ],
        details: {
          newTenorBuckets: a.newTenorBuckets.map(String).join(","),
          activationTime: a.activationTime.toString(),
        },
      }),
    },
    "TenorBucketsUpdated": {
      eventType: oracleEventType("tenorBucketsUpdated"),
      severity: "critical",
      build: (a) => ({
        title: "Oracle Tenor Buckets Updated",
        facts: [["New Buckets", a.newBuckets.map(String).join(",")]],
        details: { newBuckets: a.newBuckets.map(String).join(",") },
      }),
    },
    "TenorBucketsChangeCancelled": {
      eventType: oracleEventType("tenorBucketsChangeCancelled"),
      severity: "warn",
      build: () => ({ title: "Oracle Tenor Buckets Change Cancelled", facts: [], details: {} }),
    },
  };

  for (const [eventName, cfg] of Object.entries(sharedSetters)) {
    safeOn(
      `${contractName}:${eventName}`,
      withErrorLogging(`stress:${contractName}:${eventName}`, async ({ event, context }: any) => {
        const built = cfg.build(event.args);
        const timestamp = Number(event.block.timestamp);
        const logIndex = event.log.logIndex ?? 0;
        await sendStressAlert(context, {
          chain,
          eventType: cfg.eventType,
          title: built.title,
          severity: cfg.severity,
          facts: [...built.facts, ["Oracle", addr(event.log.address)]],
          blockNumber: event.block.number,
          logIndex,
          timestamp,
          details: { ...built.details, contract: contractName, oracle: addr(event.log.address) },
        });
      }),
      "detector",
    );
  }
}
