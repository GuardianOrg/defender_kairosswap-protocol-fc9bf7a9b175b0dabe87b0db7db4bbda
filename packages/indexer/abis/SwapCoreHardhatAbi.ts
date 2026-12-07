import { SwapCoreAbi as SwapCoreSepoliaAbi } from "./SwapCoreSepoliaAbi";

export const SwapCoreHardhatAbi = {
  abi: SwapCoreSepoliaAbi.abi,
  address: process.env.HARDHAT_SWAP_CORE_ADDRESS as `0x${string}`,
};
