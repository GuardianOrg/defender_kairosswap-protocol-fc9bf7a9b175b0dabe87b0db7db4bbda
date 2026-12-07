import { NextResponse } from "next/server";

/**
 * GET /api/public/openapi.json — OpenAPI 3.1 description of the public agent API, so agent frameworks and
 * tool registries can import it directly. Keep in step with the routes under app/api/public/.
 */
export const dynamic = "force-static";

const amount = {
  type: "object",
  properties: {
    raw: { type: "string", description: "Base units (integer string)." },
    formatted: { type: "string", description: "Whole-token decimal string." },
  },
};
const rate = {
  type: "object",
  properties: {
    wad: { type: "string", description: "Signed WAD integer string (1e18 = 100%)." },
    percent: { type: "string", description: 'Percent with 4 decimals, e.g. "4.1234". Rates can be negative.' },
  },
};
const error = {
  description: "Error",
  content: {
    "application/json": {
      schema: {
        type: "object",
        properties: {
          error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" } } },
        },
      },
    },
  },
};
const chainIdParam = {
  name: "chainId",
  in: "query",
  required: false,
  description: "1 (Ethereum mainnet, the live deployment; default), 8453 (Base, test markets), 11155111 (Sepolia).",
  schema: { type: "integer", enum: [1, 8453, 11155111], default: 1 },
};

const spec = {
  openapi: "3.1.0",
  info: {
    title: "KairosSwap Public API",
    version: "1.0.0",
    description:
      "Read-only API for agents trading on-chain interest rate swaps on KairosSwap: list markets, get executable " +
      "quotes with slippage-protected transaction arguments, monitor positions, build early-exit and settlement transactions, quote and build fixed-rate Aave loans, and fetch contract ABIs. Nothing here signs or sends " +
      "transactions. Every figure is read from on-chain view functions and can be verified over plain RPC. " +
      "Agents with MCP support can use the hosted MCP server at https://kairosswap.com/api/mcp instead, which wraps these " +
      "endpoints. Guide: https://kairosswap.com/llms.txt. Use is subject to https://kairosswap.com/terms. " +
      "Rate limit: 60 requests per minute per IP.",
  },
  servers: [{ url: "https://kairosswap.com" }],
  paths: {
    "/api/public/markets": {
      get: {
        operationId: "listMarkets",
        summary: "List live interest rate swap markets with current rates",
        description:
          "Every market the app lists on the chain, read at one block: direction, term, leverage, base/floating rates, " +
          "risk premium, available notional, pool state and an indicative all-in fixed rate (BUY_FIXED) at a 1,000-token notional.",
        parameters: [chainIdParam],
        responses: {
          "200": { description: "Markets", content: { "application/json": { schema: { type: "object" } } } },
          "429": error,
          "502": error,
        },
      },
    },
    "/api/public/quote": {
      get: {
        operationId: "quoteSwap",
        summary: "Executable quote and transaction arguments for opening a swap",
        description:
          "Prices SwapCore.buySwap for a notional: fixed rate, fees, exact tokens pulled (collateral + liquidation bounty + " +
          "protocol fee), max loss / max gain / max gross return, preflight warnings, and the approve + buySwap calls with slippage bounds. " +
          "Pass `account` for ready-to-sign calldata.",
        parameters: [
          chainIdParam,
          { name: "marketId", in: "query", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } },
          {
            name: "notional",
            in: "query",
            required: true,
            description: 'Swap notional in whole tokens of the market\'s swap token, e.g. "2500".',
            schema: { type: "string", pattern: "^\\d+(\\.\\d+)?$" },
          },
          {
            name: "account",
            in: "query",
            required: false,
            description:
              "Buyer address (onBehalfOf). Enables ready-to-sign calldata. Screened against the app's wallet-risk rules " +
              "first: 403 ACCOUNT_BLOCKED if ineligible, 503 SCREENING_UNAVAILABLE if screening is down. Requests " +
              "with account are limited to 10/min per IP.",
            schema: { type: "string" },
          },
          {
            name: "rateSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 10, maximum: 1000 },
          },
          {
            name: "feeSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 10, maximum: 1000 },
          },
          {
            name: "totalInSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 50, maximum: 1000 },
          },
        ],
        responses: {
          "200": {
            description: "Quote",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    blockNumber: { type: "string" },
                    rates: {
                      type: "object",
                      properties: {
                        fixedRate: rate,
                        baseRate: rate,
                        utilizationFee: rate,
                        riskPremium: rate,
                        currentFloatingRate: rate,
                        protocolFeeRate: rate,
                      },
                    },
                    cost: {
                      type: "object",
                      properties: {
                        buyerCollateral: amount,
                        liquidationBounty: amount,
                        protocolFee: amount,
                        totalIn: amount,
                      },
                    },
                    risk: { type: "object" },
                    executable: { type: "boolean" },
                    warnings: { type: "array", items: { type: "object" } },
                    transactions: { type: "array", items: { type: "object" } },
                  },
                },
              },
            },
          },
          "400": error,
          "403": error,
          "404": error,
          "410": error,
          "429": error,
          "502": error,
          "503": error,
        },
      },
    },
    "/api/public/contracts": {
      get: {
        operationId: "getContracts",
        summary: "Contract addresses and ABIs for direct RPC use",
        parameters: [chainIdParam],
        responses: {
          "200": { description: "Contracts", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/api/public/positions": {
      get: {
        operationId: "listPositions",
        summary: "An account's swap positions with live value and liquidation health",
        description:
          "Open swaps for `account` from the indexer, each re-read on-chain at one block: state, current value, " +
          "unrealized P&L, time to maturity, liquidation health (risk low/elevated/high/liquidatable) and available " +
          "actions. Pass `swapIds` to read specific swaps on-chain instead (indexer down or behind). Not screened.",
        parameters: [
          chainIdParam,
          { name: "account", in: "query", required: true, schema: { type: "string" } },
          { name: "includeClosed", in: "query", required: false, schema: { type: "boolean", default: false } },
          {
            name: "cursor",
            in: "query",
            required: false,
            description: "nextCursor.open from a previous response (pages of 50 open swaps).",
            schema: { type: "string" },
          },
          {
            name: "closedCursor",
            in: "query",
            required: false,
            description: "nextCursor.closed from a previous response (pages of 100 closed swaps).",
            schema: { type: "string" },
          },
          {
            name: "swapIds",
            in: "query",
            required: false,
            description: "Up to 50 comma-separated bytes32 swap ids to read on-chain, bypassing the indexer.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "Positions", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "429": error,
          "502": error,
          "503": error,
        },
      },
    },
    "/api/public/position": {
      get: {
        operationId: "getPosition",
        summary: "One swap's state, value and liquidation health",
        parameters: [
          chainIdParam,
          { name: "swapId", in: "query", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } },
        ],
        responses: {
          "200": { description: "Position", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "404": error,
          "429": error,
          "502": error,
        },
      },
    },
    "/api/public/build-exit": {
      get: {
        operationId: "buildEarlyExit",
        summary: "Unsigned exitSwapEarly transaction with a minimum payout",
        description:
          "Closes `account`'s swap before maturity. The minimum payout is exitSlippageBps under a conservative value " +
          "estimate, and the call is simulated from `account` first. A revert returns 409 with the contract error code " +
          "and what to do; E415 also lists blockingSwapIds to settle first. Not TRM-screened: exits only return the " +
          "owner's own funds.",
        parameters: [
          chainIdParam,
          { name: "swapId", in: "query", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" } },
          {
            name: "account",
            in: "query",
            required: true,
            description: "The swap's owner.",
            schema: { type: "string" },
          },
          {
            name: "exitSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 50, maximum: 1000 },
          },
        ],
        responses: {
          "200": { description: "Exit transaction", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "403": error,
          "404": error,
          "409": error,
          "429": error,
          "502": error,
          "503": error,
        },
      },
    },
    "/api/public/build-settle": {
      get: {
        operationId: "buildSettle",
        summary: "Unsigned makePayment transaction for matured swaps",
        description:
          "Settlement is permissionless: any account may send it and each swap pays its own owner. Ids not yet " +
          "matured or already settled are returned under `skipped`; the rest are simulated before returning.",
        parameters: [
          chainIdParam,
          {
            name: "swapIds",
            in: "query",
            required: true,
            description: "Up to 25 comma-separated bytes32 swap ids.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "Settle transaction", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "409": error,
          "429": error,
          "502": error,
        },
      },
    },
    "/api/public/loan-options": {
      get: {
        operationId: "listLoanOptions",
        summary: "Fixed-rate Aave loan options: assets, terms, rates and collateral",
        parameters: [chainIdParam],
        responses: {
          "200": { description: "Options", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "429": error,
          "502": error,
        },
      },
    },
    "/api/public/loan-quote": {
      get: {
        operationId: "quoteFixedRateLoan",
        summary: "Price a fixed-rate Aave V3 loan",
        description:
          "Fixed rate vs Aave's variable APR, swap notional solved so the whole new debt is hedged, borrowAmount and " +
          "expectedReceived, protection band, and with `account` (or collateral, for a new loan) the Aave health " +
          "factor after. mode=hedge fixes existing Aave debt, so its health figures need `account`. Warnings with blocking=true mean build-loan would refuse. Not screened.",
        parameters: [
          chainIdParam,
          {
            name: "asset",
            in: "query",
            required: true,
            description: 'Borrow asset symbol ("USDC", "USDT") or address.',
            schema: { type: "string" },
          },
          {
            name: "amount",
            in: "query",
            required: true,
            description: 'Whole tokens. mode "new": amount to receive. mode "hedge": existing Aave debt to fix.',
            schema: { type: "string", pattern: "^\\d+(\\.\\d+)?$" },
          },
          { name: "termDays", in: "query", required: true, schema: { type: "integer" } },
          {
            name: "mode",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["new", "hedge"], default: "new" },
          },
          {
            name: "collateral",
            in: "query",
            required: false,
            description: '"ETH" (sent natively), "WETH", "wstETH", "WBTC" or "cbBTC".',
            schema: { type: "string" },
          },
          {
            name: "collateralAmount",
            in: "query",
            required: false,
            description: "Whole tokens; required with collateral.",
            schema: { type: "string" },
          },
          {
            name: "rateSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 10, maximum: 1000 },
          },
          {
            name: "totalInSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 50, maximum: 1000 },
          },
          {
            name: "account",
            in: "query",
            required: false,
            description: "Projects this account's Aave position.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "Loan quote", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "404": error,
          "429": error,
          "502": error,
          "503": error,
        },
      },
    },
    "/api/public/build-loan": {
      get: {
        operationId: "buildFixedRateLoan",
        summary: "Unsigned transactions to open a fixed-rate Aave V3 loan",
        description:
          "In order: collateral approve and Aave approveDelegation (only if needed), then " +
          "AaveFixedRateLoanRouter.openFixedRateLoan. Authorization is by on-chain approvals, not signatures. " +
          "TRM-screens `account`. 409 NOT_EXECUTABLE lists blocking warnings; simulated=false means approvals are " +
          "pending (build again after they confirm for a simulated call).",
        parameters: [
          chainIdParam,
          {
            name: "asset",
            in: "query",
            required: true,
            description: 'Borrow asset symbol ("USDC", "USDT") or address.',
            schema: { type: "string" },
          },
          {
            name: "amount",
            in: "query",
            required: true,
            description: 'Whole tokens. mode "new": amount to receive. mode "hedge": existing Aave debt to fix.',
            schema: { type: "string", pattern: "^\\d+(\\.\\d+)?$" },
          },
          { name: "termDays", in: "query", required: true, schema: { type: "integer" } },
          {
            name: "mode",
            in: "query",
            required: false,
            schema: { type: "string", enum: ["new", "hedge"], default: "new" },
          },
          {
            name: "collateral",
            in: "query",
            required: false,
            description: '"ETH" (sent natively), "WETH", "wstETH", "WBTC" or "cbBTC".',
            schema: { type: "string" },
          },
          {
            name: "collateralAmount",
            in: "query",
            required: false,
            description: "Whole tokens; required with collateral.",
            schema: { type: "string" },
          },
          {
            name: "rateSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 10, maximum: 1000 },
          },
          {
            name: "totalInSlippageBps",
            in: "query",
            required: false,
            schema: { type: "number", default: 50, maximum: 1000 },
          },
          {
            name: "account",
            in: "query",
            required: true,
            description: "The wallet that will borrow and sign.",
            schema: { type: "string" },
          },
        ],
        responses: {
          "200": { description: "Loan transactions", content: { "application/json": { schema: { type: "object" } } } },
          "400": error,
          "403": error,
          "404": error,
          "409": error,
          "429": error,
          "502": error,
          "503": error,
        },
      },
    },
    "/api/public/market-whitelist": {
      get: {
        operationId: "getMarketWhitelist",
        summary: "Listed and retired market ids per chain",
        responses: {
          "200": { description: "Allowlist", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
  },
};

export function GET() {
  return NextResponse.json(spec, { headers: { "Cache-Control": "public, max-age=3600, s-maxage=3600" } });
}
