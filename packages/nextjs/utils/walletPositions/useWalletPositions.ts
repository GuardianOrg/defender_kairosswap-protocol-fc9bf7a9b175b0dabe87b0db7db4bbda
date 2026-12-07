import { useMemo } from "react";
import { applyDiscovery, buildDiscoveryPlan, buildFollowUpPlan, buildProbePlan, decodePositions } from "./plan";
import type { DetectedPosition } from "./types";
import { type Abi, type Address, erc20Abi } from "viem";
import { useReadContracts } from "wagmi";

/** A detected position plus the on-chain decimals of its asset (needed to render the amount). */
export interface WalletPosition extends DetectedPosition {
  assetDecimals: number;
}

// Positions move with every block, but a 30 s window matches the Aave prefill this replaces and
// keeps a scan to one multicall per half-minute per wallet.
const POSITION_STALE_MS = 30_000;

const toContracts = (
  calls: { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] }[],
  chainId: number,
) => calls.map(c => ({ address: c.address, abi: c.abi, functionName: c.functionName, args: c.args, chainId }));

/**
 * Scan the connected wallet for debt / yield positions across every registered venue on
 * `chainId`: an optional user-independent discovery round (reserve tables that live on-chain,
 * cached for the session), one multicall for the probes, and one for symbol/decimals of the
 * assets found. Every read is allowFailure, so an unsupported venue or a bad address costs
 * nothing but a missed detection.
 */
export const useWalletPositions = (params: { chainId: number; user: Address | undefined; enabled?: boolean }) => {
  const { chainId, user, enabled = true } = params;

  // Round 0 — discovery. Static per chain, so it is cached indefinitely and shared across wallets.
  const discoveryPlan = useMemo(() => buildDiscoveryPlan(chainId), [chainId]);
  const discoveryEnabled = enabled && !!user && discoveryPlan.calls.length > 0;
  const { data: discoveryRead, isLoading: discoveryLoading } = useReadContracts({
    contracts: useMemo(() => toContracts(discoveryPlan.calls, chainId), [discoveryPlan, chainId]),
    allowFailure: true,
    query: { enabled: discoveryEnabled, staleTime: Infinity, gcTime: Infinity, refetchOnWindowFocus: false },
  });
  const discovered = useMemo(() => {
    if (discoveryPlan.calls.length === 0) return new Map();
    if (!discoveryRead) return undefined; // still resolving — don't plan without it
    return applyDiscovery(
      discoveryPlan,
      discoveryRead.map(entry => (entry.status === "success" ? entry.result : undefined)),
    );
  }, [discoveryPlan, discoveryRead]);

  // Round 1 — the user's positions.
  const plan = useMemo(
    () => (user && discovered ? buildProbePlan(chainId, user, undefined, discovered) : undefined),
    [chainId, user, discovered],
  );
  const contracts = useMemo(() => toContracts(plan?.calls ?? [], chainId), [plan, chainId]);
  const scanEnabled = enabled && !!user && contracts.length > 0;
  const {
    data: scan,
    isLoading: scanLoading,
    isError: scanError,
  } = useReadContracts({
    contracts,
    allowFailure: true,
    query: { enabled: scanEnabled, staleTime: POSITION_STALE_MS, refetchOnWindowFocus: false },
  });
  const scanResults = useMemo(
    () => scan?.map(entry => (entry.status === "success" ? entry.result : undefined)),
    [scan],
  );

  // Round 1b — dependent reads some venues need (Morpho's IRM rate for accrual). Built from the
  // first-round results, so it re-plans whenever they refresh.
  const followUpPlan = useMemo(
    () =>
      plan && scanResults && user
        ? buildFollowUpPlan(plan, scanResults, { user, nowSeconds: Date.now() / 1000 })
        : undefined,
    [plan, scanResults, user],
  );
  const followUpEnabled = !!followUpPlan && followUpPlan.calls.length > 0;
  const { data: followUpRead, isLoading: followUpLoading } = useReadContracts({
    contracts: useMemo(() => toContracts(followUpPlan?.calls ?? [], chainId), [followUpPlan, chainId]),
    allowFailure: true,
    query: { enabled: followUpEnabled, staleTime: POSITION_STALE_MS, refetchOnWindowFocus: false },
  });
  const followUp = useMemo(() => {
    if (!followUpPlan) return undefined;
    if (followUpPlan.calls.length === 0) return { plan: followUpPlan, results: [] };
    if (!followUpRead) return undefined; // still resolving — base decode would be a stale answer
    return { plan: followUpPlan, results: followUpRead.map(e => (e.status === "success" ? e.result : undefined)) };
  }, [followUpPlan, followUpRead]);

  // Assets touched by any probe that resolved — symbols and decimals come from the chain.
  const assets = useMemo(() => {
    if (!plan || !scanResults) return [] as Address[];
    const set = new Set<string>();
    for (const p of decodePositions(plan, scanResults)) set.add(p.assetLower);
    return Array.from(set).map(a => a as Address);
  }, [plan, scanResults]);

  // Round 2 — symbol + decimals for those assets, immutable so cached forever.
  const { data: metaRead, isLoading: metaLoading } = useReadContracts({
    contracts: assets.flatMap(address => [
      { address, abi: erc20Abi, functionName: "symbol" as const, chainId },
      { address, abi: erc20Abi, functionName: "decimals" as const, chainId },
    ]),
    allowFailure: true,
    query: { enabled: assets.length > 0, staleTime: Infinity, gcTime: Infinity, refetchOnWindowFocus: false },
  });

  const positions = useMemo<WalletPosition[]>(() => {
    if (!plan || !scanResults || !followUp || assets.length === 0 || !metaRead) return [];
    const symbols = new Map<string, string>();
    const decimals = new Map<string, number>();
    assets.forEach((a, i) => {
      const sym = metaRead[2 * i];
      const dec = metaRead[2 * i + 1];
      if (sym?.status === "success" && typeof sym.result === "string") symbols.set(a, sym.result);
      if (dec?.status === "success" && typeof dec.result === "number") decimals.set(a, dec.result);
    });
    // An asset whose decimals() failed can't be rendered or prefilled correctly — drop it rather
    // than guess 18 (wrong for every stablecoin).
    return decodePositions(plan, scanResults, a => symbols.get(a), followUp).flatMap(p => {
      const assetDecimals = decimals.get(p.assetLower);
      return assetDecimals === undefined ? [] : [{ ...p, assetDecimals }];
    });
  }, [plan, scanResults, followUp, assets, metaRead]);

  const isLoading =
    (discoveryEnabled && discoveryLoading) ||
    (scanEnabled && scanLoading) ||
    (followUpEnabled && followUpLoading) ||
    (assets.length > 0 && metaLoading);

  return { positions, isLoading, isError: scanError };
};
