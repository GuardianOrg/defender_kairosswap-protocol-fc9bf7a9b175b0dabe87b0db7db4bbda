import type { Client, Hex } from "viem";
import { getContractAddress, isSupportedChainId, SUPPORTED_CHAIN_IDS, type SupportedChainId } from "../chains";
import { adminAbi, swapCoreAbi, swapPositionWrapperAbi, viewsAbi } from "../generated/abis";

/** Address + ABI for each Kairos contract on a chain, ready to spread into viem/wagmi calls. */
export function getKairosContracts(chainId: number) {
  return {
    swapCore: { address: getContractAddress(chainId, "SwapCore"), abi: swapCoreAbi },
    views: { address: getContractAddress(chainId, "Views"), abi: viewsAbi },
    positionWrapper: { address: getContractAddress(chainId, "SwapPositionWrapper"), abi: swapPositionWrapperAbi },
    admin: { address: getContractAddress(chainId, "Admin"), abi: adminAbi },
  } as const;
}

/**
 * Chain id from an explicit override or the client's configured chain. Throws when both are set
 * and disagree: that would read one chain's addresses over another chain's RPC.
 */
export function resolveChainId(client: Client, chainId?: number): SupportedChainId {
  if (chainId !== undefined && client.chain && client.chain.id !== chainId) {
    throw new Error(`chainId ${chainId} does not match the client's chain ${client.chain.id}`);
  }
  const id = chainId ?? client.chain?.id;
  if (id === undefined) throw new Error("Pass `chainId` or use a client created with a `chain`.");
  if (!isSupportedChainId(id)) {
    throw new Error(`Kairos is not deployed on chain ${id}. Supported: ${SUPPORTED_CHAIN_IDS.join(", ")}`);
  }
  return id;
}

/** Minimal Kairos rate-oracle ABI (every oracle implements getRate/decimals/description). */
export const rateOracleAbi = [
  {
    type: "function",
    name: "getRate",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "rate", type: "int256" },
      { name: "isValid", type: "bool" },
    ],
  },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
  { type: "function", name: "description", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
] as const;

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;
export const ZERO_BYTES32 = "0x0000000000000000000000000000000000000000000000000000000000000000" as const;

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
/** Validate and lowercase a bytes32 id (market or swap). */
export function toBytes32(id: string, what = "id"): Hex {
  if (!BYTES32.test(id)) throw new Error(`Invalid ${what}: expected 0x-prefixed 32-byte hex, got ${id}`);
  return id.toLowerCase() as Hex;
}
