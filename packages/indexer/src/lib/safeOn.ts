import { ponder } from "ponder:registry";
import config from "../../ponder.config";

const enabledContracts = new Set(Object.keys(config.contracts));

// Per-contract set of ABI event names — lets us silently skip rule registrations
// for contracts that don't emit a given event (e.g. the legacy Base SwapCore
// doesn't emit CollateralSupplied). This keeps rule files agnostic to which
// contract versions support which events.
const eventsByContract = new Map<string, Set<string>>();
for (const [name, contract] of Object.entries(config.contracts)) {
  const events = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const item of (contract as any).abi ?? []) {
    if (item?.type === "event" && typeof item.name === "string") events.add(item.name);
  }
  eventsByContract.set(name, events);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (args: any) => Promise<void>;
type Priority = "primary" | "detector";

const primaryByEvent = new Map<string, Handler[]>();
const detectorByEvent = new Map<string, Handler[]>();
const composed = new Set<string>();

function ensureComposed(eventName: string): void {
  if (composed.has(eventName)) return;
  composed.add(eventName);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (ponder.on as any)(eventName, async (args: any) => {
    // Primary handlers: errors propagate so Ponder retries the event.
    for (const fn of primaryByEvent.get(eventName) ?? []) await fn(args);
    // Detector handlers: isolate failures. A buggy detector must not skip its
    // siblings or force a retry of the primary data-insert path. Each detector
    // already wraps itself in withErrorLogging to send Slack alerts.
    for (const fn of detectorByEvent.get(eventName) ?? []) {
      try {
        await fn(args);
      } catch {
        // Swallow — already logged by the detector's withErrorLogging wrapper.
      }
    }
  });
}

/**
 * Register a Ponder event handler. Supports multiple handlers per event name by
 * composing them into a single Ponder registration (Ponder itself rejects duplicates).
 *
 * Primary handlers run before detectors within the same event, so detectors can
 * query data the primary handler just wrote (Ponder flushes the indexing cache on
 * `context.db.sql` SELECTs over relevant tables).
 *
 * Silently skips registration when:
 *  - the contract isn't present in ponder.config.ts, OR
 *  - the contract's ABI doesn't declare the event (so rules can be registered
 *    across all SwapCore-family contracts without crashing on legacy versions
 *    that don't emit the full event set).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function safeOn(eventName: string, handler: any, priority: Priority = "primary"): void {
  const [contract, event] = eventName.split(":");
  if (!contract || !event) return;
  if (!enabledContracts.has(contract)) return;
  if (!eventsByContract.get(contract)?.has(event)) return;
  const bucket = priority === "primary" ? primaryByEvent : detectorByEvent;
  const list = bucket.get(eventName) ?? [];
  list.push(handler);
  bucket.set(eventName, list);
  ensureComposed(eventName);
}
