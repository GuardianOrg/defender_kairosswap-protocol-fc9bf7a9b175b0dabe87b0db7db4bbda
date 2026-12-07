import type { Chain } from "viem";
import { base, mainnet, sepolia } from "viem/chains";

/**
 * Block times of the chains the app runs on, in ms. The viem this package pins (2.23) predates
 * `chain.blockTime`, so it is listed here; a chain that carries one uses its own.
 */
const BLOCK_TIME_MS: Record<number, number> = {
  [base.id]: 2_000,
  [mainnet.id]: 12_000,
  [sepolia.id]: 12_000,
};

/** A chain's block time in ms, or undefined for one without a fixed one (a local Hardhat node). */
export const blockTimeMs = (chain: Pick<Chain, "id"> | undefined): number | undefined =>
  chain === undefined ? undefined : ((chain as { blockTime?: number }).blockTime ?? BLOCK_TIME_MS[chain.id]);
