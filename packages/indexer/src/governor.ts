import schema from "ponder:schema";
import { safeOn } from "./lib/safeOn";
import { slackLogger } from "./lib/slackLogger";

// ─── SwapStoreGovernor governance events ────────────────────────────────────
// The governor is the protocol's sole upgrade authority (3-day timelocked
// implementation repoint, guardian veto, one-way upgradability renounce). All
// 12 events are consolidated into `governorEvent`, discriminated by eventType,
// mirroring the adminGovernanceEvent pattern.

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

type GovFields = {
  oldAddress?: string;
  newAddress?: string;
  activationTime?: string;
  generation?: string;
};

// One mapper per governor event; unused slots stay null.
const govMappers: Record<string, (args: any) => GovFields> = {
  ImplementationQueued: (a) => ({
    newAddress: addr(a.newImplementation),
    activationTime: a.activationTime.toString(),
  }),
  ImplementationActivated: (a) => ({
    oldAddress: addr(a.oldImplementation),
    newAddress: addr(a.newImplementation),
    generation: a.generation.toString(),
  }),
  ImplementationCancelled: (a) => ({ oldAddress: addr(a.cancelledImplementation) }),
  OwnershipTransferQueued: (a) => ({
    newAddress: addr(a.newOwner),
    activationTime: a.activationTime.toString(),
  }),
  OwnershipTransferCancelled: () => ({}),
  OwnershipTransferStarted: (a) => ({ oldAddress: addr(a.previousOwner), newAddress: addr(a.newOwner) }),
  OwnershipTransferred: (a) => ({ oldAddress: addr(a.previousOwner), newAddress: addr(a.newOwner) }),
  GuardianTransferred: (a) => ({ oldAddress: addr(a.oldGuardian), newAddress: addr(a.newGuardian) }),
  GuardianRetired: () => ({}),
  RenounceUpgradabilityQueued: (a) => ({ activationTime: a.activationTime.toString() }),
  RenounceUpgradabilityCancelled: () => ({}),
  UpgradabilityRenounced: () => ({}),
};

function registerGovernorHandlers(contractName: string, chain: string) {
  for (const [eventType, map] of Object.entries(govMappers)) {
    const eventName = `${contractName}:${eventType}`;
    safeOn(
      eventName,
      withErrorLogging(eventName, async ({ event, context }: any) => {
        const f = map(event.args);
        await context.db.insert(schema.governorEvent).values({
          id: event.id,
          chain,
          eventType,
          governorAddress: addr(event.log.address),
          oldAddress: f.oldAddress ?? null,
          newAddress: f.newAddress ?? null,
          activationTime: f.activationTime ?? null,
          generation: f.generation ?? null,
          blockNumber: event.block.number.toString(),
          timestamp: Number(event.block.timestamp),
        });
      }),
    );
  }
}

registerGovernorHandlers("SwapStoreGovernorBase", "base");
registerGovernorHandlers("SwapStoreGovernorSepolia", "sepolia");
registerGovernorHandlers("SwapStoreGovernorMainnet", "mainnet");
registerGovernorHandlers("SwapStoreGovernorHardhat", "hardhat");
