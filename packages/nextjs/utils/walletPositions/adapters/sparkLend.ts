import { aaveReserveProbes } from "../probes";
import { MAINNET, MAINNET_TOKENS } from "../tokens";
import type { PositionSourceAdapter } from "../types";
import type { Address } from "viem";

// SparkLend is an unmodified Aave V3 fork, so the same data-provider read applies.
// Address from Spark's published deployments (not yet cross-checked in this repo — run
// verify:positions before relying on it).
const SPARK_DATA_PROVIDER: Address = "0xFc21d6d146E6086B8359705C8b28512a983db0cb";

export const sparkLend: PositionSourceAdapter = {
  id: "spark",
  name: "SparkLend",
  venueMatch: /spark/i,
  probes: {
    [MAINNET]: [MAINNET_TOKENS.DAI, MAINNET_TOKENS.USDC, MAINNET_TOKENS.USDS, MAINNET_TOKENS.WETH].flatMap(t =>
      aaveReserveProbes({ dataProvider: SPARK_DATA_PROVIDER, asset: t.address, assetSymbol: t.symbol }),
    ),
  },
};
