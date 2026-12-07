import schema from "ponder:schema";
import { watchSources, wrapperWatchKind } from "../watchlist";
import { safeOn } from "./lib/safeOn";
import { slackLogger } from "./lib/slackLogger";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function addr(address: string): string {
  return address.toLowerCase();
}

function withErrorLogging<T extends (...args: any[]) => Promise<void>>(
  handlerName: string,
  fn: T,
): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (error) {
      slackLogger.error(error, handlerName);
      throw error;
    }
  }) as T;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RiskRateOracle handlers (per-chain deployments — Victory lambda target)
// ═══════════════════════════════════════════════════════════════════════════════

function registerRiskRateOracleHandlers(contractName: string, chain: string) {
  const postedName = `${contractName}:RiskPremiumPosted`;
  safeOn(postedName, withErrorLogging(postedName, async ({ event, context }: any) => {
    await context.db.insert(schema.riskPremiumPosted).values({
      id: event.id,
      chain,
      oracleAddress: addr(event.log.address),
      tenorSeconds: event.args.tenorSeconds.toString(),
      upRate: event.args.upRate.toString(),
      loRate: event.args.loRate.toString(),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  // RiskRateOracle governance events (pausability-revoke lifecycle, Paused/
  // Unpaused, stored-rates reset, and the timelocked MaxAge / MinUpdateInterval /
  // TenorBuckets setters) are consolidated into the single `oracleGovernanceEvent`
  // table behind an `eventType` discriminator (Ponder caps a schema at 100
  // tables). Arg names are identical across the legacy and V2 oracle ABIs.
  const oracleGovMappers: Record<string, (a: any) => OracleGovFields> = {
    PausabilityRevoked: () => ({}),
    RevokePausabilityQueued: (a) => ({ activationTime: a.activationTime.toString() }),
    RevokePausabilityCancelled: () => ({}),
    StoredRatesReset: () => ({}),
    Paused: () => ({}),
    Unpaused: () => ({}),
    MaxAgeChangeQueued: (a) => ({ newValue: a.newMaxAgeSec.toString(), activationTime: a.activationTime.toString() }),
    MaxAgeChangeActivated: (a) => ({ oldValue: a.oldMaxAgeSec.toString(), newValue: a.newMaxAgeSec.toString() }),
    MaxAgeChangeCancelled: (a) => ({ newValue: a.cancelledMaxAgeSec.toString() }),
    MinUpdateIntervalChangeQueued: (a) => ({
      newValue: a.newMinUpdateIntervalSec.toString(),
      activationTime: a.activationTime.toString(),
    }),
    MinUpdateIntervalChangeActivated: (a) => ({
      oldValue: a.oldMinUpdateIntervalSec.toString(),
      newValue: a.newMinUpdateIntervalSec.toString(),
    }),
    MinUpdateIntervalChangeCancelled: (a) => ({ newValue: a.cancelledMinUpdateIntervalSec.toString() }),
    TenorBucketsChangeQueued: (a) => ({
      newValue: a.newTenorBuckets.map(String).join(","),
      activationTime: a.activationTime.toString(),
    }),
    TenorBucketsUpdated: (a) => ({ newValue: a.newBuckets.map(String).join(",") }),
    TenorBucketsChangeCancelled: () => ({}),
  };
  for (const [eventType, map] of Object.entries(oracleGovMappers)) {
    registerOracleGovernanceEvent(contractName, chain, eventType, map);
  }
}

type OracleGovFields = { oldValue?: string; newValue?: string; activationTime?: string };

function registerOracleGovernanceEvent(
  contractName: string,
  chain: string,
  eventType: string,
  map: (a: any) => OracleGovFields,
): void {
  const name = `${contractName}:${eventType}`;
  safeOn(name, withErrorLogging(name, async ({ event, context }: any) => {
    const f = map(event.args);
    await context.db.insert(schema.oracleGovernanceEvent).values({
      id: event.id,
      chain,
      eventType,
      oracleAddress: addr(event.log.address),
      oldValue: f.oldValue ?? null,
      newValue: f.newValue ?? null,
      activationTime: f.activationTime ?? null,
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));
}

for (const { name, chain } of watchSources("RiskRateOracle")) registerRiskRateOracleHandlers(name, chain);
registerRiskRateOracleHandlers("RiskRateOracleHardhat", "hardhat");

// ═══════════════════════════════════════════════════════════════════════════════
// BaseUpgradableOracleWrapper handlers (Rate / Tenor / SidedPremium kinds)
//
// The former Cumulative kind (UpgradableCumulativeRateOracle) is not indexed —
// never deployed, and forbidden in front of index reference rates (audit finding).
// ═══════════════════════════════════════════════════════════════════════════════

type WrapperKind = "Rate" | "Tenor" | "SidedPremium";

function registerUpgradableWrapperHandlers(contractName: string, kind: WrapperKind, chain: string) {
  const baseRow = (event: any) => ({
    id: event.id,
    chain,
    oracleAddress: addr(event.log.address),
    kind,
    blockNumber: event.block.number.toString(),
    timestamp: Number(event.block.timestamp),
  });

  safeOn(
    `${contractName}:DownstreamQueued`,
    withErrorLogging(`${contractName}:DownstreamQueued`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperDownstreamQueued).values({
        ...baseRow(event),
        newDownstream: addr(event.args.newDownstream),
        activationTime: event.args.activationTime.toString(),
      });
    }),
  );

  safeOn(
    `${contractName}:DownstreamActivated`,
    withErrorLogging(`${contractName}:DownstreamActivated`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperDownstreamActivated).values({
        ...baseRow(event),
        oldDownstream: addr(event.args.oldDownstream),
        newDownstream: addr(event.args.newDownstream),
      });
    }),
  );

  safeOn(
    `${contractName}:DownstreamCancelled`,
    withErrorLogging(`${contractName}:DownstreamCancelled`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperDownstreamCancelled).values({
        ...baseRow(event),
        cancelledDownstream: addr(event.args.cancelledDownstream),
      });
    }),
  );

  safeOn(
    `${contractName}:EmergencyCutoffEngaged`,
    withErrorLogging(`${contractName}:EmergencyCutoffEngaged`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperEmergencyCutoffEngaged).values(baseRow(event));
    }),
  );

  safeOn(
    `${contractName}:EmergencyCutoffReleased`,
    withErrorLogging(`${contractName}:EmergencyCutoffReleased`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperEmergencyCutoffReleased).values(baseRow(event));
    }),
  );

  safeOn(
    `${contractName}:EmergencyCutoffLockedPermanent`,
    withErrorLogging(`${contractName}:EmergencyCutoffLockedPermanent`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperEmergencyCutoffLockedPermanent).values(baseRow(event));
    }),
  );

  safeOn(
    `${contractName}:RenounceUpgradabilityQueued`,
    withErrorLogging(`${contractName}:RenounceUpgradabilityQueued`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperRenounceUpgradabilityQueued).values({
        ...baseRow(event),
        activationTime: event.args.activationTime.toString(),
      });
    }),
  );

  safeOn(
    `${contractName}:UpgradabilityRenounced`,
    withErrorLogging(`${contractName}:UpgradabilityRenounced`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperUpgradabilityRenounced).values(baseRow(event));
    }),
  );

  safeOn(
    `${contractName}:RenounceUpgradabilityCancelled`,
    withErrorLogging(`${contractName}:RenounceUpgradabilityCancelled`, async ({ event, context }: any) => {
      await context.db.insert(schema.wrapperRenounceUpgradabilityCancelled).values(baseRow(event));
    }),
  );

  // Tenor wrappers only: which downstream tenors a full quote requires. Routed to
  // the consolidated oracle governance table (oracleAddress = the wrapper);
  // safeOn skips kinds whose ABI lacks the event.
  registerOracleGovernanceEvent(contractName, chain, "RequiredTenorsUpdated", (a) => ({
    newValue: a.tenors.map(String).join(","),
  }));

  // Ownable2Step events — route to the shared ownership tables, tagged with the
  // concrete wrapper contract name so queries can filter by kind.
  const ownershipContract = `Upgradable${kind}Oracle`;

  safeOn(
    `${contractName}:OwnershipTransferStarted`,
    withErrorLogging(`${contractName}:OwnershipTransferStarted`, async ({ event, context }: any) => {
      await context.db.insert(schema.ownershipTransferStarted).values({
        id: event.id,
        chain,
        contract: ownershipContract,
        contractAddress: addr(event.log.address),
        previousOwner: addr(event.args.previousOwner),
        newOwner: addr(event.args.newOwner),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );

  safeOn(
    `${contractName}:OwnershipTransferred`,
    withErrorLogging(`${contractName}:OwnershipTransferred`, async ({ event, context }: any) => {
      await context.db.insert(schema.ownershipTransferred).values({
        id: event.id,
        chain,
        contract: ownershipContract,
        contractAddress: addr(event.log.address),
        previousOwner: addr(event.args.previousOwner),
        newOwner: addr(event.args.newOwner),
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );
}

// Register for every source in ponder.config.ts: the watchlist's, plus the local chain's.
// safeOn silently skips contracts not enabled on this chain, so calling
// these unconditionally is safe regardless of which RPCs are wired.
for (const kind of ["Rate", "Tenor", "SidedPremium"] as const) {
  for (const { name, chain } of watchSources(wrapperWatchKind(kind))) registerUpgradableWrapperHandlers(name, kind, chain);
  registerUpgradableWrapperHandlers(`${wrapperWatchKind(kind)}Hardhat`, kind, "hardhat");
}
