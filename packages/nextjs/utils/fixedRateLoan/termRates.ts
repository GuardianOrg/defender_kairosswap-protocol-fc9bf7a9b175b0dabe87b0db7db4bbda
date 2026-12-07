import { useMemo } from "react";
import { REFERENCE_LOAN_TOKENS } from "./referenceSize";
import { useReadContracts } from "wagmi";
import { useDeployedContractInfo } from "~~/hooks/scaffold-eth";

export { REFERENCE_LOAN_TOKENS };

/**
 * Live swap rate (WAD) for each market in one batched read, keyed by lowercased marketId.
 *
 * `useSwapRate` stays disabled until it has a notional, so a term shown before the user types an amount would never
 * load a rate. Each entry carries its own notional: the entered amount where there is one, the reference size
 * otherwise.
 */
export const useTermRates = (chainId: number, entries: { marketId: string; notional: bigint }[]) => {
  const { data: views } = useDeployedContractInfo({ contractName: "Views" });
  const { data } = useReadContracts({
    contracts:
      views?.address && views.abi
        ? entries.map(
            e =>
              ({
                address: views.address,
                abi: views.abi as any,
                functionName: "calculateSwapRate",
                args: [e.marketId as `0x${string}`, e.notional],
                chainId,
              }) as const,
          )
        : [],
    allowFailure: true,
    query: { enabled: !!views?.address && entries.length > 0, staleTime: 30_000, refetchOnWindowFocus: false },
  });
  return useMemo(() => {
    const rates = new Map<string, bigint>();
    entries.forEach((e, i) => {
      const r = data?.[i];
      if (r?.status === "success") rates.set(e.marketId.toLowerCase(), r.result as bigint);
    });
    return rates;
  }, [entries, data]);
};
