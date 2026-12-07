import { AdapterCreationStep, useCreateAdapter } from "./useCreateAdapter";

export type BuyerAdapterStep = AdapterCreationStep;
export type { AdapterCreationResult as BuyerAdapterResult } from "./useCreateAdapter";

export function useCreateBuyerAdapter() {
  const { createAdapter, ...rest } = useCreateAdapter("buyer");
  return {
    createBuyerAdapter: (
      vaultAddress: `0x${string}`,
      marketId: `0x${string}`,
      asset?: `0x${string}`,
      maxTrackedSwaps?: number,
    ) => createAdapter(vaultAddress, marketId, { asset, maxTrackedSwaps }),
    ...rest,
  };
}
