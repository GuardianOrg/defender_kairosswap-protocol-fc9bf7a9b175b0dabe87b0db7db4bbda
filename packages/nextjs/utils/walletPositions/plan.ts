/**
 * Pure planning + decoding for a wallet scan: flatten every registered probe for a chain into
 * one deduplicated call list, then map multicall results back onto probes. Kept free of React
 * and wagmi so walletPositions.test.ts can exercise it directly.
 */
import { POSITION_SOURCE_ADAPTERS } from "./registry";
import type {
  DetectedPosition,
  FollowUp,
  FollowUpContext,
  PositionProbe,
  PositionSide,
  PositionSourceAdapter,
  ProbeResult,
  ReadCall,
} from "./types";
import type { Address } from "viem";

export interface PlannedProbe {
  adapter: PositionSourceAdapter;
  probe: PositionProbe;
  /** Index into ProbePlan.calls for each of the probe's own calls, in order. */
  callIndices: number[];
}

export interface ProbePlan {
  chainId: number;
  calls: ReadCall[];
  probes: PlannedProbe[];
}

const stringifyArgs = (args: readonly unknown[] | undefined): string =>
  JSON.stringify(args ?? [], (_k, v) => (typeof v === "bigint" ? `${v.toString()}n` : v));

/** Identity of a read — two probes issuing the same read share one multicall slot. */
export const readCallKey = (c: ReadCall): string =>
  `${c.address.toLowerCase()}|${c.functionName}|${stringifyArgs(c.args)}`;

/** Probes produced by on-chain discovery, keyed by adapter id. */
export type DiscoveredProbes = ReadonlyMap<string, PositionProbe[]>;

export interface DiscoveryPlan {
  chainId: number;
  calls: ReadCall[];
  entries: { adapter: PositionSourceAdapter; callIndices: number[] }[];
}

/** Every adapter's discovery reads for `chainId`, deduplicated into one call list. */
export const buildDiscoveryPlan = (
  chainId: number,
  adapters: readonly PositionSourceAdapter[] = POSITION_SOURCE_ADAPTERS,
): DiscoveryPlan => {
  const calls: ReadCall[] = [];
  const indexByKey = new Map<string, number>();
  const entries: DiscoveryPlan["entries"] = [];
  for (const adapter of adapters) {
    const discovery = adapter.discovery?.[chainId];
    if (!discovery) continue;
    const callIndices = discovery.calls.map(call => {
      const key = readCallKey(call);
      let idx = indexByKey.get(key);
      if (idx === undefined) {
        idx = calls.length;
        calls.push(call);
        indexByKey.set(key, idx);
      }
      return idx;
    });
    entries.push({ adapter, callIndices });
  }
  return { chainId, calls, entries };
};

/** Turn discovery results into per-adapter probes. A throwing `build` contributes nothing. */
export const applyDiscovery = (plan: DiscoveryPlan, results: ProbeResult[]): DiscoveredProbes => {
  const out = new Map<string, PositionProbe[]>();
  for (const { adapter, callIndices } of plan.entries) {
    const discovery = adapter.discovery?.[plan.chainId];
    if (!discovery) continue;
    try {
      out.set(adapter.id, discovery.build(callIndices.map(i => results[i])));
    } catch {
      out.set(adapter.id, []);
    }
  }
  return out;
};

/** Build the deduplicated call list for `user` on `chainId` across `adapters` (+ discovered probes). */
export const buildProbePlan = (
  chainId: number,
  user: Address,
  adapters: readonly PositionSourceAdapter[] = POSITION_SOURCE_ADAPTERS,
  discovered?: DiscoveredProbes,
): ProbePlan => {
  const calls: ReadCall[] = [];
  const indexByKey = new Map<string, number>();
  const probes: PlannedProbe[] = [];
  for (const adapter of adapters) {
    const all = [...(adapter.probes[chainId] ?? []), ...(discovered?.get(adapter.id) ?? [])];
    for (const probe of all) {
      const callIndices = probe.calls(user).map(call => {
        const key = readCallKey(call);
        let idx = indexByKey.get(key);
        if (idx === undefined) {
          idx = calls.length;
          calls.push(call);
          indexByKey.set(key, idx);
        }
        return idx;
      });
      probes.push({ adapter, probe, callIndices });
    }
  }
  return { chainId, calls, probes };
};

export interface FollowUpPlan {
  calls: ReadCall[];
  /** Keyed by index into ProbePlan.probes. */
  entries: Map<number, { followUp: FollowUp; callIndices: number[] }>;
}

/**
 * The dependent round: every probe whose first-round reads resolved and that asks for a
 * follow-up contributes its calls (deduplicated). Empty when no probe needs one.
 */
export const buildFollowUpPlan = (plan: ProbePlan, results: ProbeResult[], ctx: FollowUpContext): FollowUpPlan => {
  const calls: ReadCall[] = [];
  const indexByKey = new Map<string, number>();
  const entries: FollowUpPlan["entries"] = new Map();
  plan.probes.forEach(({ probe, callIndices }, probeIdx) => {
    if (!probe.followUp) return;
    const own = callIndices.map(i => results[i]);
    if (own.some(r => r === undefined)) return;
    let followUp: FollowUp | null;
    try {
      followUp = probe.followUp(own, ctx);
    } catch {
      followUp = null;
    }
    if (!followUp) return;
    const fuIndices = followUp.calls.map(call => {
      const key = readCallKey(call);
      let idx = indexByKey.get(key);
      if (idx === undefined) {
        idx = calls.length;
        calls.push(call);
        indexByKey.set(key, idx);
      }
      return idx;
    });
    entries.set(probeIdx, { followUp, callIndices: fuIndices });
  });
  return { calls, entries };
};

/** What a market for this position would be called, e.g. "Aave V3 USDC borrow". */
export const positionMarketName = (adapterName: string, assetSymbol: string, side: PositionSide): string =>
  `${adapterName} ${assetSymbol} ${side === "debt" ? "borrow" : "supply"}`;

const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Default option label when a probe doesn't set one. */
export const positionLabel = (probe: PositionProbe, assetSymbol: string): string => {
  if (probe.label) return probe.label;
  const base = `${assetSymbol} ${probe.side === "debt" ? "debt" : "supply"}`;
  return probe.venueContext ? `${base} (${probe.venueContext})` : base;
};

/**
 * Decode multicall results into non-zero positions. `results[i]` is the decoded value of
 * `plan.calls[i]` or undefined when that call failed / hasn't resolved. `symbolOf` supplies
 * on-chain symbols for probes that don't carry an `assetSymbol` hint (discovered reserves).
 */
export const decodePositions = (
  plan: ProbePlan,
  results: ProbeResult[],
  symbolOf: (assetLower: string) => string | undefined = () => undefined,
  followUp?: { plan: FollowUpPlan; results: ProbeResult[] },
): DetectedPosition[] => {
  const out: DetectedPosition[] = [];
  plan.probes.forEach(({ adapter, probe, callIndices }, probeIdx) => {
    const own = callIndices.map(i => results[i]);
    if (own.some(r => r === undefined)) return;
    let amount: bigint | null = null;
    // Prefer the follow-up's answer; fall back to the base decode when any of its reads failed.
    const fu = followUp?.plan.entries.get(probeIdx);
    if (fu) {
      const fuResults = fu.callIndices.map(i => followUp!.results[i]);
      if (fuResults.every(r => r !== undefined)) {
        try {
          amount = fu.followUp.decode(fuResults);
        } catch {
          amount = null;
        }
      }
    }
    if (amount === null) {
      try {
        amount = probe.decode(own);
      } catch {
        amount = null;
      }
    }
    if (amount === null || amount <= 0n) return;
    const assetLower = probe.asset.toLowerCase();
    const assetSymbol = probe.assetSymbol ?? symbolOf(assetLower) ?? shortAddress(probe.asset);
    out.push({
      id: `${adapter.id}:${plan.chainId}:${probe.key}`,
      adapterId: adapter.id,
      adapterName: adapter.name,
      venueMatch: adapter.venueMatch,
      descriptionMatch: probe.descriptionMatch,
      chainId: plan.chainId,
      side: probe.side,
      asset: probe.asset,
      assetLower,
      assetSymbol,
      source: probe.source,
      label: positionLabel(probe, assetSymbol),
      marketName: positionMarketName(adapter.name, assetSymbol, probe.side),
      amountRaw: amount,
    });
  });
  return out;
};
