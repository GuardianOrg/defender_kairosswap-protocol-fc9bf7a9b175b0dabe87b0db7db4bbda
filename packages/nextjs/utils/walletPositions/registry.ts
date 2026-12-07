/**
 * Every venue the fix-rate widget scans. Order is display order within the select.
 *
 * To add a venue: export a `PositionSourceAdapter` from `adapters/`, append it here, then run
 * `pnpm --filter @se-2/nextjs verify:positions` (needs an RPC URL) so a bad address fails
 * loudly before it ships as a silently-empty probe.
 */
import { aaveV3 } from "./adapters/aaveV3";
import { aaveV4 } from "./adapters/aaveV4";
import { compoundV2, moonwell } from "./adapters/compoundV2";
import { compoundV3 } from "./adapters/compoundV3";
import { ethena, fluid, metaMorpho, sky } from "./adapters/erc4626Vaults";
import { lido } from "./adapters/lido";
import { morphoBlue } from "./adapters/morphoBlue";
import { sparkLend } from "./adapters/sparkLend";
import type { PositionSourceAdapter } from "./types";

export const POSITION_SOURCE_ADAPTERS: readonly PositionSourceAdapter[] = [
  aaveV3,
  aaveV4,
  compoundV3,
  morphoBlue,
  metaMorpho,
  sparkLend,
  sky,
  ethena,
  fluid,
  compoundV2,
  moonwell,
  lido,
];

/** Adapter lookup by slug (for the desired-market payload and tests). */
export const getPositionSourceAdapter = (id: string): PositionSourceAdapter | undefined =>
  POSITION_SOURCE_ADAPTERS.find(a => a.id === id);
