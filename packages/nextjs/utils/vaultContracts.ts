import { contracts } from "~~/utils/scaffold-eth/contract";

/**
 * Networks that use mock/deployed-locally factories instead of production contracts.
 */
export const MOCK_NETWORK_IDS = [31337, 1337, 11155111] as const;

export function isMockNetwork(chainId: number): boolean {
  return (MOCK_NETWORK_IDS as readonly number[]).includes(chainId);
}

/**
 * Morpho Vault V2 Factory addresses (production chains only).
 * Mock networks use the deployed MockVaultV2Factory from contracts.
 */
export const MORPHO_VAULT_V2_FACTORY: Record<number, `0x${string}`> = {
  1: "0xA1D94F746dEfa1928926b84fB2596c06926C0405",
  8453: "0xA1D94F746dEfa1928926b84fB2596c06926C0405",
};

/**
 * Morpho Adapter Registry addresses (production chains only).
 */
export const MORPHO_ADAPTER_REGISTRY: Record<number, `0x${string}`> = {
  1: "0x3696c5eAe4a7Ffd04Ea163564571E9CD8Ed9364e",
  8453: "0x3696c5eAe4a7Ffd04Ea163564571E9CD8Ed9364e",
};

/**
 * Kairos adapter factory addresses (production chains only).
 * TODO: Update after mainnet/base deployment.
 */
export const KAIROS_BUYER_ADAPTER_FACTORY: Record<number, `0x${string}`> = {
  // 1: "0x...", // Mainnet
  // 8453: "0x...", // Base
};

export const KAIROS_MARKET_ADAPTER_FACTORY: Record<number, `0x${string}`> = {
  // 1: "0x...", // Mainnet
  // 8453: "0x...", // Base
};

/**
 * Look up a contract address from scaffold-eth's deployed/external contracts by chain and name.
 */
export function getDeployedAddress(chainId: number, contractName: string): `0x${string}` | undefined {
  const chainContracts = contracts?.[chainId as keyof typeof contracts];
  if (!chainContracts) return undefined;
  const contract = (chainContracts as Record<string, { address: `0x${string}` }>)[contractName];
  return contract?.address;
}
