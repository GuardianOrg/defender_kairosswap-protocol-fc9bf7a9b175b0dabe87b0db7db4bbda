import { AdapterCreationStep, useCreateAdapter } from "./useCreateAdapter";

export type LpAdapterStep = AdapterCreationStep;
export type { AdapterCreationResult as LpAdapterResult } from "./useCreateAdapter";

export function useCreateLpAdapter() {
  const { createAdapter, ...rest } = useCreateAdapter("market");
  return {
    createLpAdapter: (vaultAddress: `0x${string}`, marketId: `0x${string}`, asset?: `0x${string}`) =>
      createAdapter(vaultAddress, marketId, { asset }),
    ...rest,
  };
}
