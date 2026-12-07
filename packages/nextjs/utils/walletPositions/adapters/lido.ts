import { erc20BalanceProbe, scaledBalanceProbe } from "../probes";
import { MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";
import type { Abi, Address } from "viem";

// stETH rebases 1:1 with ETH; wstETH is valued via its live stEthPerToken. Both are reported in
// WETH terms so an ETH-staking-rate market (there is already an eth_staking risk oracle on Base)
// can match them once one exists.
const STETH: Address = "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84";
const WSTETH: Address = "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0";

const WSTETH_ABI = [
  { type: "function", name: "stEthPerToken", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const satisfies Abi;

export const lido: PositionSourceAdapter = {
  id: "lido",
  name: "Lido",
  venueMatch: /lido|steth|eth\s*staking/i,
  probes: {
    [MAINNET]: [
      erc20BalanceProbe({
        key: "steth",
        token: STETH,
        asset: MAINNET_TOKENS.WETH.address,
        assetSymbol: "WETH",
        side: "yield",
        label: "ETH staking (stETH)",
      }),
      scaledBalanceProbe({
        key: "wsteth",
        token: WSTETH,
        rateCall: { address: WSTETH, abi: WSTETH_ABI, functionName: "stEthPerToken" },
        asset: MAINNET_TOKENS.WETH.address,
        assetSymbol: "WETH",
        side: "yield",
        label: "ETH staking (wstETH)",
      }),
    ],
  },
};
