import { deployments } from "./generated/addresses";

/** Chains the SDK ships deployment addresses for. */
export const SUPPORTED_CHAIN_IDS = [1, 8453, 11155111] as const;
export type SupportedChainId = (typeof SUPPORTED_CHAIN_IDS)[number];

export const isSupportedChainId = (chainId: number): chainId is SupportedChainId =>
  (SUPPORTED_CHAIN_IDS as readonly number[]).includes(chainId);

/** The `chain` value the Kairos indexer stamps on every row, by chain id. */
export const INDEXER_CHAIN_NAMES: Record<SupportedChainId, string> = {
  1: "mainnet",
  8453: "base",
  11155111: "sepolia",
};

export const indexerChainName = (chainId: SupportedChainId): string => INDEXER_CHAIN_NAMES[chainId];

export const chainIdFromIndexerName = (chain: string): SupportedChainId | undefined => {
  const entry = Object.entries(INDEXER_CHAIN_NAMES).find(([, name]) => name === chain.toLowerCase());
  return entry ? (Number(entry[0]) as SupportedChainId) : undefined;
};

/** Public Kairos service endpoints. */
export const KAIROS_ENDPOINTS = {
  production: {
    indexer: "https://idx.kairosswap.com/graphql",
    api: "https://api.kairosswap.com",
  },
  development: {
    indexer: "https://idxdev.kairosswap.com/graphql",
    api: "https://apidev.kairosswap.com",
  },
} as const;
export type KairosEnvironment = keyof typeof KAIROS_ENDPOINTS;

export type KairosContractName = keyof (typeof deployments)[`${SupportedChainId}`];

/** Deployed address of a Kairos contract. Throws for an unsupported chain. */
export function getContractAddress(chainId: number, name: KairosContractName): `0x${string}` {
  if (!isSupportedChainId(chainId)) {
    throw new Error(`Kairos is not deployed on chain ${chainId}. Supported: ${SUPPORTED_CHAIN_IDS.join(", ")}`);
  }
  return deployments[`${chainId}`][name] as `0x${string}`;
}
