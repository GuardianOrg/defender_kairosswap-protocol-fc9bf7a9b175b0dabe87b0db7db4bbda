import { useEffect, useMemo, useState } from "react";
import { usePublicClient } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import type { SwapEntity } from "~~/hooks/useIndexer";

export type OpenValue = { netAmount: bigint; buyerReceives: boolean } | "matured" | "error";

type OpenSwap = Pick<SwapEntity, "swapId" | "status" | "entryTimestamp" | "swapTerm">;

const isMatured = (swap: OpenSwap) => Date.now() / 1000 >= swap.entryTimestamp + swap.swapTerm;

/**
 * Unrealized net for the open swaps among `swaps`, buyer perspective — the same `getFreshSwapNetAmount`
 * read the portfolio uses. It is non-view (it pokes the rate index), so it is simulated rather than read.
 */
export const useOpenSwapValues = (swaps: readonly OpenSwap[], chainId: number) => {
  const publicClient = usePublicClient({ chainId });
  const swapCore = (deployedContracts as any)[chainId]?.SwapCore;
  const [values, setValues] = useState<Record<string, OpenValue>>({});

  const openSwaps = useMemo(() => {
    const byId = new Map<string, OpenSwap>();
    for (const swap of swaps) if (swap.status === "open") byId.set(swap.swapId, swap);
    return Array.from(byId.values());
  }, [swaps]);

  useEffect(() => {
    setValues({});
    if (!publicClient || !swapCore || openSwaps.length === 0) return;
    let cancelled = false;
    Promise.all(
      openSwaps.map(async swap => {
        try {
          const { result } = await publicClient.simulateContract({
            address: swapCore.address,
            abi: swapCore.abi,
            functionName: "getFreshSwapNetAmount",
            args: [swap.swapId],
          });
          const [netAmount, netRecipient] = result as [bigint, number];
          return [swap.swapId, { netAmount, buyerReceives: Number(netRecipient) === 1 }] as const;
        } catch {
          // Past maturity with no bracketing snapshot the read reverts (E450) until settlement.
          return [swap.swapId, isMatured(swap) ? "matured" : "error"] as const;
        }
      }),
    ).then(entries => {
      if (!cancelled) setValues(Object.fromEntries(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [openSwaps, publicClient, swapCore]);

  return values;
};

/** The buyer's signed net from an open value: positive when the buyer receives. */
export const signedNet = (value: OpenValue | undefined) =>
  value && typeof value === "object" ? (value.buyerReceives ? value.netAmount : -value.netAmount) : undefined;
