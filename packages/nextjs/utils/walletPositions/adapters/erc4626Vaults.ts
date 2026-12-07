import { erc4626YieldProbe } from "../probes";
import { BASE, BASE_TOKENS, MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";

/**
 * Yield-only venues whose receipt is a plain ERC-4626 share. Grouped per issuer so each gets its
 * own `desired_markets.protocol` slug and venueMatch. Addresses are from each issuer's docs —
 * run verify:positions before trusting a new row.
 */

export const metaMorpho: PositionSourceAdapter = {
  id: "metamorpho",
  name: "Morpho Vaults",
  venueMatch: /morpho/i,
  probes: {
    [MAINNET]: [
      erc4626YieldProbe({
        key: "steakhouse-usdc",
        vault: "0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB",
        asset: MAINNET_TOKENS.USDC.address,
        assetSymbol: "USDC",
        label: "USDC supply (Steakhouse USDC vault)",
      }),
    ],
    [BASE]: [
      erc4626YieldProbe({
        key: "moonwell-flagship-usdc",
        vault: "0xc1256Ae5FF1cf2719D4937adb3bbCCab2E00A2Ca",
        asset: BASE_TOKENS.USDC.address,
        assetSymbol: "USDC",
        label: "USDC supply (Moonwell Flagship USDC vault)",
      }),
    ],
  },
};

export const sky: PositionSourceAdapter = {
  id: "sky",
  name: "Sky",
  venueMatch: /\b(sky|maker|dsr|ssr|savings)\b/i,
  probes: {
    [MAINNET]: [
      erc4626YieldProbe({
        key: "sdai",
        vault: "0x83F20F44975D03b1b09e64809B757c47f942BEeA",
        asset: MAINNET_TOKENS.DAI.address,
        assetSymbol: "DAI",
        label: "DAI savings (sDAI)",
      }),
      erc4626YieldProbe({
        key: "susds",
        vault: "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD",
        asset: MAINNET_TOKENS.USDS.address,
        assetSymbol: "USDS",
        label: "USDS savings (sUSDS)",
      }),
    ],
  },
};

export const ethena: PositionSourceAdapter = {
  id: "ethena",
  name: "Ethena",
  venueMatch: /ethena|susde/i,
  probes: {
    [MAINNET]: [
      erc4626YieldProbe({
        key: "susde",
        vault: "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497",
        asset: MAINNET_TOKENS.USDe.address,
        assetSymbol: "USDe",
        label: "USDe staking (sUSDe)",
      }),
    ],
  },
};

export const fluid: PositionSourceAdapter = {
  id: "fluid",
  name: "Fluid",
  venueMatch: /fluid/i,
  probes: {
    [MAINNET]: [
      erc4626YieldProbe({
        key: "fusdc",
        vault: "0x9Fb7b4477576Fe5B32be4C1843aFB1e55F251B33",
        asset: MAINNET_TOKENS.USDC.address,
        assetSymbol: "USDC",
        label: "USDC lending (fUSDC)",
      }),
      erc4626YieldProbe({
        key: "fusdt",
        vault: "0x5C20B550819128074FD538Edf79791733ccEdd18",
        asset: MAINNET_TOKENS.USDT.address,
        assetSymbol: "USDT",
        label: "USDT lending (fUSDT)",
      }),
    ],
  },
};
