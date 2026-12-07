import { useEffect, useMemo, useState } from "react";
import { usePublicClient } from "wagmi";
import { useTokenSymbolCache } from "~~/components/TokenSymbolProvider";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Batch-resolve ERC20 symbols for a list of token addresses. Uses the shared
 * TokenSymbolProvider cache so the markets table doesn't refetch the same symbols.
 * Failed reads are left out of the map.
 */
export const useSwapTokenSymbols = (addresses: (string | undefined)[]) => useSwapTokenSymbolsState(addresses).symbols;

/**
 * useSwapTokenSymbols plus `settled`: true once the current address batch has finished (every read
 * succeeded or failed) or can't run at all (no addresses, client or ABI). A missing symbol after
 * that is final, so callers can tell "still loading" from "unknown".
 */
export const useSwapTokenSymbolsState = (addresses: (string | undefined)[]) => {
  // Pin to targetNetwork's chain — a bare usePublicClient() follows the wallet's chain, which sends
  // these symbol reads to the wallet's RPC (e.g. public mainnet.base.org → 429) instead of the fork.
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const cache = useTokenSymbolCache();
  const [symbols, setSymbols] = useState<Record<string, string>>({});
  // Batch key (chain + addresses) whose reads last completed.
  const [settledKey, setSettledKey] = useState<string | null>(null);

  const uniqueLower = useMemo(() => {
    const set = new Set<string>();
    for (const a of addresses) {
      if (!a || a === ZERO_ADDRESS) continue;
      set.add(a.toLowerCase());
    }
    return Array.from(set);
  }, [addresses]);

  // Stable join key — useEffect deps want a primitive
  const depKey = uniqueLower.join(",");
  const batchKey = `${targetNetwork?.id}|${depKey}`;
  const abi = (deployedContracts as any)[String(targetNetwork?.id)]?.MockERC20?.abi;
  const canRead = !!publicClient && !!targetNetwork && uniqueLower.length > 0 && !!abi;

  useEffect(() => {
    if (!canRead) return;

    let cancelled = false;
    (async () => {
      const entries = await Promise.all(
        uniqueLower.map(async addr => {
          const cacheKey = `${targetNetwork.id}:${addr}`;
          const cached = cache?.getSymbol(cacheKey);
          if (cached) return [addr, cached] as const;
          try {
            const sym = (await publicClient.readContract({
              address: addr as `0x${string}`,
              abi,
              functionName: "symbol",
              args: [],
            })) as string;
            cache?.setSymbol(cacheKey, sym);
            return [addr, sym] as const;
          } catch {
            return [addr, ""] as const;
          }
        }),
      );
      if (!cancelled) {
        setSymbols(Object.fromEntries(entries.filter(([, s]) => s)));
        setSettledKey(batchKey);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [depKey, publicClient, targetNetwork?.id]);

  return { symbols, settled: !canRead || settledKey === batchKey };
};
