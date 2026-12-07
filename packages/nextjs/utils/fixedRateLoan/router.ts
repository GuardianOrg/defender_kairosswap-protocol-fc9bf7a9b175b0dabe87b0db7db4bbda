import deployedContracts from "../../contracts/deployedContracts";
import type { Address } from "viem";

/** The Borrow Fixed router's deployment on `chainId`, if any (it is mainnet-only). Import-light, for scripts too. */
export const getFixedRateLoanRouter = (chainId: number): Address | undefined =>
  (deployedContracts as Record<number, Record<string, { address: Address } | undefined>>)[chainId]
    ?.AaveFixedRateLoanRouter?.address;
