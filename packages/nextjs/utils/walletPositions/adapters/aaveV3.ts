import { aaveReserveProbes } from "../probes";
import { BASE, BASE_TOKENS, MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";
import type { Address } from "viem";

// Aave V3 Pool Data Providers. Both are the addresses this protocol's own base-rate stack reads
// from (deployments/{mainnet,base}/AaveBaseBorrowRateMinimum_aave_v3_usdc_borrow.json), so a
// data-provider rotation by Aave governance shows up here and in the oracle deploy at once.
const DATA_PROVIDER: Record<number, Address> = {
  [MAINNET]: "0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD",
  [BASE]: "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A",
};

export const aaveV3: PositionSourceAdapter = {
  id: "aave-v3",
  name: "Aave V3",
  // "Aave" unless explicitly tagged V2 / V4 — V4 rates are set per hub and are not V3's; see aaveV4.ts.
  venueMatch: /aave(?!\s*v[24])/i,
  probes: {
    [MAINNET]: [MAINNET_TOKENS.USDC, MAINNET_TOKENS.USDT, MAINNET_TOKENS.DAI, MAINNET_TOKENS.WETH].flatMap(t =>
      aaveReserveProbes({ dataProvider: DATA_PROVIDER[MAINNET], asset: t.address, assetSymbol: t.symbol }),
    ),
    [BASE]: [BASE_TOKENS.USDC, BASE_TOKENS.WETH, BASE_TOKENS.cbBTC].flatMap(t =>
      aaveReserveProbes({ dataProvider: DATA_PROVIDER[BASE], asset: t.address, assetSymbol: t.symbol }),
    ),
  },
};
