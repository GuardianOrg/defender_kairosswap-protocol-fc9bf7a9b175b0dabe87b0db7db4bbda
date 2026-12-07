import { cometProbes } from "../probes";
import { BASE, BASE_TOKENS, MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";

// Comet (Compound V3) deployments, one per base asset. cUSDCv3 on both chains is the address the
// protocol's Compound reference oracle reads (deploy/dev/04_deploy_pool_rate_oracles.ts); the
// others are from https://docs.compound.finance/#networks.
export const compoundV3: PositionSourceAdapter = {
  id: "compound-v3",
  name: "Compound V3",
  // "Compound" without an explicit V2 tag — the legacy "COMPOUND USDC Borrow APR" oracle and the
  // "Compound V3 …" TWAR indices both read Comet. Explicit V2 descriptions belong to compoundV2.
  venueMatch: /compound(?!\s*v2)/i,
  probes: {
    [MAINNET]: [
      ...cometProbes({
        comet: "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
        asset: MAINNET_TOKENS.USDC.address,
        assetSymbol: "USDC",
      }),
      ...cometProbes({
        comet: "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840",
        asset: MAINNET_TOKENS.USDT.address,
        assetSymbol: "USDT",
      }),
      ...cometProbes({
        comet: "0xA17581A9E3356d9A858b789D68B4d866e593aE94",
        asset: MAINNET_TOKENS.WETH.address,
        assetSymbol: "WETH",
      }),
    ],
    [BASE]: [
      ...cometProbes({
        comet: "0xb125E6687d4313864e53df431d5425969c15Eb2F",
        asset: BASE_TOKENS.USDC.address,
        assetSymbol: "USDC",
      }),
      ...cometProbes({
        comet: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf",
        asset: BASE_TOKENS.USDbC.address,
        assetSymbol: "USDbC",
      }),
      ...cometProbes({
        comet: "0x46e6b214b524310239732D51387075E0e70970bf",
        asset: BASE_TOKENS.WETH.address,
        assetSymbol: "WETH",
      }),
    ],
  },
};
