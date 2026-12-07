import * as chains from "viem/chains";

// Morpho Blue Contracts (used by the lambda)
export const MorphoBlueContract: { [key: number]: `0x${string}` } = {
  [chains.mainnet.id]: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  [chains.base.id]: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  [chains.sepolia.id]: "0xd011EE229E7459ba1ddd22631eF7bF528d424A14",
  [chains.optimism.id]: "0xce95AfbB8EA029495c66020883F87aaE8864AF92",
  [chains.arbitrum.id]: "0x6c247b1F6182318877311737BaC0844bAa518F5e",
};

// Default cbBTC market id by chain (used by the lambda)
export const MorphoDefaultCbbtcMarketIdByChain: { [key: number]: string } = {
  [chains.mainnet.id]: "0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64",
  [chains.base.id]: "0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836",
  // sepolia: not available
};
