import { morphoBlueProbes } from "../probes";
import { BASE, BASE_TOKENS, MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";
import type { Address } from "viem";

// Morpho Blue singleton (same address on every chain) and the USDC-loan market ids this repo
// already tracks in deploy/dev/04_deploy_pool_rate_oracles.ts. `collateralSymbol` doubles as the
// descriptionMatch so a wstETH/USDC borrower is only offered a wstETH/USDC market's rate.
const MORPHO: Address = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";

export const morphoBlue: PositionSourceAdapter = {
  id: "morpho-blue",
  name: "Morpho Blue",
  venueMatch: /morpho/i,
  probes: {
    [MAINNET]: (
      [
        ["0xb323495f7e4148be5643a4ea4a8221eef163e4bccfdedc2a6f4696baacbc86cc", "wstETH"],
        ["0x3a85e619751152991742810df6ec69ce473daef99e28a64ab2340d7b7ccfee49", "WBTC"],
        ["0x64d65c9a2d91c36d56fbc42d69e979335320169b3df63bf92789e2c8883fcc64", "cbBTC"],
        ["0xe4cfbee9af4ad713b41bf79f009ca02b17c001a0c0e7bd2e6a89b1111b3d3f08", "tBTC"],
      ] as const
    ).flatMap(([marketId, collateralSymbol]) =>
      morphoBlueProbes({
        morpho: MORPHO,
        marketId,
        loanAsset: MAINNET_TOKENS.USDC.address,
        loanSymbol: "USDC",
        collateralSymbol,
      }),
    ),
    [BASE]: (
      [
        ["0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda", "ETH"],
        ["0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836", "cbBTC"],
        ["0x52a2a376586d0775e3e80621facc464f6e96d81c8cb70fd461527dde195a079f", "LBTC"],
      ] as const
    ).flatMap(([marketId, collateralSymbol]) =>
      morphoBlueProbes({
        morpho: MORPHO,
        marketId,
        loanAsset: BASE_TOKENS.USDC.address,
        loanSymbol: "USDC",
        collateralSymbol,
      }),
    ),
  },
};
