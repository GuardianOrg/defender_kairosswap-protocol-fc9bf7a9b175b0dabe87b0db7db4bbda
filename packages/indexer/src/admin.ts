import schema from "ponder:schema";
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

// Generic value slots for adminGovernanceEvent. Each Admin event maps its args
// onto a subset; unused slots stay null.
type GovFields = {
  oldValue?: string;
  newValue?: string;
  oldAddress?: string;
  newAddress?: string;
  activationTime?: string;
};

// Register an Admin governance event handler for a given chain. All such events
// are consolidated into the single `adminGovernanceEvent` table (Ponder caps a
// schema at 100 tables), discriminated by `eventType` = the event name.
function onAdminGovernance(
  eventName: string,
  chain: string,
  map: (args: any) => GovFields,
): void {
  const eventType = eventName.split(":")[1] ?? eventName;
  safeOn(
    eventName,
    withErrorLogging(eventName, async ({ event, context }) => {
      const f = map(event.args);
      await context.db.insert(schema.adminGovernanceEvent).values({
        id: event.id,
        chain,
        eventType,
        adminAddress: addr(event.log.address),
        oldValue: f.oldValue ?? null,
        newValue: f.newValue ?? null,
        oldAddress: f.oldAddress ?? null,
        newAddress: f.newAddress ?? null,
        activationTime: f.activationTime ?? null,
        blockNumber: event.block.number.toString(),
        timestamp: Number(event.block.timestamp),
      });
    }),
  );
}

// Shared mappers — identical arg shapes across both chains.
const govMappers: Record<string, (args: any) => GovFields> = {
  ProtocolFeeRateChanged: (a) => ({ oldValue: a.oldRate.toString(), newValue: a.newRate.toString() }),
  ProtocolFeeRateQueued: (a) => ({ newValue: a.newRate.toString(), activationTime: a.activationTime.toString() }),
  ProtocolMultisigChanged: (a) => ({ oldAddress: addr(a.oldMultisig), newAddress: addr(a.newMultisig) }),
  CreatorFeeShareChanged: (a) => ({ oldValue: a.oldShare.toString(), newValue: a.newShare.toString() }),
  CreatorFeeShareQueued: (a) => ({ newValue: a.newShare.toString(), activationTime: a.activationTime.toString() }),
  MarketCreationFeeTokenChanged: (a) => ({ oldAddress: addr(a.oldToken), newAddress: addr(a.newToken) }),
  MarketCreationFeeAmountChanged: (a) => ({ oldValue: a.oldAmount.toString(), newValue: a.newAmount.toString() }),
  OwnershipTransferQueued: (a) => ({ newAddress: addr(a.newOwner), activationTime: a.activationTime.toString() }),
  OwnershipTransferCancelled: () => ({}),
  LpProfitVestSecondsChanged: (a) => ({ oldValue: a.oldValue.toString(), newValue: a.newValue.toString() }),
  LpProfitVestSecondsQueued: (a) => ({ newValue: a.newValue.toString(), activationTime: a.activationTime.toString() }),
  MarketCreationFeeQueued: (a) => ({ newAddress: addr(a.newToken), newValue: a.newAmount.toString(), activationTime: a.activationTime.toString() }),
  PokeMinSpacingSecChanged: (a) => ({ oldValue: a.oldValue.toString(), newValue: a.newValue.toString() }),
  ProtocolMultisigQueued: (a) => ({ newAddress: addr(a.newMultisig), activationTime: a.activationTime.toString() }),
  CreatorFeeShareCancelled: () => ({}),
  MarketCreationFeeCancelled: () => ({}),
  OwnershipRenounceQueued: (a) => ({ activationTime: a.activationTime.toString() }),
  OwnershipRenounceCancelled: () => ({}),
  OwnershipRenounced: () => ({}),
  SettlementGracePeriodChanged: (a) => ({ oldValue: a.oldValue.toString(), newValue: a.newValue.toString() }),
  SettlementGracePeriodQueued: (a) => ({ newValue: a.newValue.toString(), activationTime: a.activationTime.toString() }),
};

// OwnershipTransferStarted / OwnershipTransferred use the shared cross-contract
// ownership tables (tagged contract: "Admin"), so they're registered separately
// rather than via the governance consolidation.
function onAdminOwnership(chain: string, prefix: string): void {
  safeOn(`${prefix}:OwnershipTransferStarted`, withErrorLogging(`${prefix}:OwnershipTransferStarted`, async ({ event, context }) => {
    await context.db.insert(schema.ownershipTransferStarted).values({
      id: event.id,
      chain,
      contract: "Admin",
      contractAddress: addr(event.log.address),
      previousOwner: addr(event.args.previousOwner),
      newOwner: addr(event.args.newOwner),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));

  safeOn(`${prefix}:OwnershipTransferred`, withErrorLogging(`${prefix}:OwnershipTransferred`, async ({ event, context }) => {
    await context.db.insert(schema.ownershipTransferred).values({
      id: event.id,
      chain,
      contract: "Admin",
      contractAddress: addr(event.log.address),
      previousOwner: addr(event.args.previousOwner),
      newOwner: addr(event.args.newOwner),
      blockNumber: event.block.number.toString(),
      timestamp: Number(event.block.timestamp),
    });
  }));
}

// ─── Register handlers for both Admin instances ─────────────────────────────

for (const { prefix, chain } of [
  { prefix: "AdminSepolia", chain: "sepolia" },
  { prefix: "AdminBase", chain: "base" },
  { prefix: "AdminMainnet", chain: "mainnet" },
]) {
  for (const [eventType, map] of Object.entries(govMappers)) {
    onAdminGovernance(`${prefix}:${eventType}`, chain, map);
  }
  onAdminOwnership(chain, prefix);
}
