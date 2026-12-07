import { NextRequest } from "next/server";
import { COLLATERAL_OPTIONS } from "~~/utils/aave/addresses";
import { RISK_PRESETS } from "~~/utils/aave/math";
import { apiError, ok, parseChainId, throttle } from "~~/utils/agentApi/http";
import { LOW_HEALTH_FACTOR } from "~~/utils/agentApi/loans";
import { amountField, wadField } from "~~/utils/agentApi/quote";
import {
  getIntegratorContracts,
  latestBlock,
  readAaveLoanState,
  readIndicativeSwapRates,
  readLoanMarkets,
} from "~~/utils/agentApi/reads";

/**
 * GET /api/public/loan-options[?chainId=1] — what a fixed-rate Aave V3 loan can be opened with: borrow assets
 * and terms (each with its Kairos market, indicative fixed rate and Aave's variable APR now) and the collateral
 * the router accepts, with Aave's risk parameters. Read-only.
 */
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const limited = throttle(request);
  if (limited) return limited;
  const chainId = parseChainId(request);
  if (typeof chainId !== "number") return chainId;
  const router = getIntegratorContracts(chainId).AaveFixedRateLoanRouter;
  if (!router)
    return apiError(400, "LOANS_NOT_ON_CHAIN", "Fixed-rate loans are only offered on Ethereum mainnet (chainId 1).");

  try {
    const blockNumber = await latestBlock(chainId);
    const markets = await readLoanMarkets(chainId, blockNumber);
    const indicative = await readIndicativeSwapRates(chainId, markets, blockNumber);
    const assets = [...new Set(markets.map(m => m.struct.swapToken.toLowerCase()))];
    const collaterals = COLLATERAL_OPTIONS[chainId] ?? [];
    // One Aave read per borrow asset (rate, flags), and one per collateral (config, price). Collateral
    // config doesn't depend on the borrow asset, so any listed one serves as the pair's borrow side.
    const states = await Promise.all(
      assets.map(asset =>
        readAaveLoanState(
          chainId,
          { borrowAsset: asset as `0x${string}`, collateral: null, account: null },
          blockNumber,
        ),
      ),
    );
    const collateralStates =
      assets.length === 0
        ? []
        : await Promise.all(
            collaterals.map(c =>
              readAaveLoanState(
                chainId,
                { borrowAsset: assets[0] as `0x${string}`, collateral: c, account: null },
                blockNumber,
              ),
            ),
          );

    return ok(
      {
        version: 1,
        chainId,
        blockNumber: blockNumber.toString(),
        router: router.address,
        borrow: assets.map((asset, i) => {
          const assetMarkets = markets.filter(m => m.struct.swapToken.toLowerCase() === asset);
          const first = assetMarkets[0];
          return {
            asset: first.token.symbol,
            address: first.struct.swapToken,
            aaveVariableApr: states[i] ? wadField(states[i]!.borrow.variableAprWad) : null,
            terms: assetMarkets
              .sort((a, b) => a.struct.swapTerm - b.struct.swapTerm)
              .map(m => {
                const rate = indicative(m.id);
                return {
                  termDays: m.struct.swapTerm / 86_400,
                  marketId: m.id,
                  // All-in fixed rate at a 1,000-token notional; size changes it slightly (use loan-quote).
                  indicativeFixedRate: rate === null ? null : wadField(rate),
                  availableNotional:
                    m.availableLiquidity === null ? null : amountField(m.availableLiquidity, m.token.decimals),
                };
              }),
          };
        }),
        collateral: collaterals.map((c, i) => {
          const s = collateralStates[i]?.collateral;
          return {
            symbol: c.symbol,
            asset: c.asset,
            decimals: c.decimals,
            // ETH is sent with the transaction and wrapped by the router; the rest need an ERC-20 approval.
            native: c.auth === "native",
            priceUsd: s?.priceUsd ?? null,
            ltvPercent: s ? s.ltvBps / 100 : null,
            liquidationThresholdPercent: s ? s.liquidationThresholdBps / 100 : null,
            available: s?.usableAsCollateral ?? false,
          };
        }),
        modes: {
          new: "Borrow `amount` on Aave and fix its rate in one transaction (collateral optional if the account already has Aave collateral).",
          hedge:
            "Fix the rate on `amount` of existing Aave variable debt: no collateral; only the swap's cost is borrowed.",
        },
        healthFactorPresets: RISK_PRESETS.map(p => ({ preset: p.id, targetHealthFactor: p.targetHf })),
        lowHealthFactorWarning: LOW_HEALTH_FACTOR,
      },
      15,
    );
  } catch (err) {
    console.error("[api/public/loan-options]", err);
    return apiError(502, "UPSTREAM_RPC", "Could not read loan markets from the chain. Retry shortly.");
  }
}
