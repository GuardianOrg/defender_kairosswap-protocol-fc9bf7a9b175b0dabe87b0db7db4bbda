import { cTokenProbes } from "../probes";
import { BASE, BASE_TOKENS, MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";

// Compound V2 is winding down but still carries real debt; its cTokens are the reference
// implementation of the cToken probe, which Moonwell reuses on Base.
//
// venueMatch is version-specific: every Compound market this repo deploys tracks a Comet (V3)
// rate ("COMPOUND USDC Borrow APR", "Compound V3 Base USDC …"), and V2's rate is independent of
// it, so a V2 borrower must never be prefilled into a V3 swap. Only an explicit "V2" matches.
export const compoundV2: PositionSourceAdapter = {
  id: "compound-v2",
  name: "Compound V2",
  venueMatch: /compound\s*v2/i,
  probes: {
    [MAINNET]: [
      ...cTokenProbes({
        cToken: "0x39AA39c021dfbaE8faC545936693aC917d5E7563",
        asset: MAINNET_TOKENS.USDC.address,
        assetSymbol: "USDC",
      }),
      ...cTokenProbes({
        cToken: "0x5d3a536E4D6DbD6114cc1Ead35777bAB948E3643",
        asset: MAINNET_TOKENS.DAI.address,
        assetSymbol: "DAI",
      }),
      ...cTokenProbes({
        cToken: "0xf650C3d88D12dB855b8bf7D11Be6C55A4e07dCC9",
        asset: MAINNET_TOKENS.USDT.address,
        assetSymbol: "USDT",
      }),
    ],
  },
};

export const moonwell: PositionSourceAdapter = {
  id: "moonwell",
  name: "Moonwell",
  venueMatch: /moonwell/i,
  probes: {
    [BASE]: [
      ...cTokenProbes({
        cToken: "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22",
        asset: BASE_TOKENS.USDC.address,
        assetSymbol: "USDC",
      }),
      ...cTokenProbes({
        cToken: "0x628ff693426583D9a7FB391E54366292F509D457",
        asset: BASE_TOKENS.WETH.address,
        assetSymbol: "WETH",
      }),
    ],
  },
};
