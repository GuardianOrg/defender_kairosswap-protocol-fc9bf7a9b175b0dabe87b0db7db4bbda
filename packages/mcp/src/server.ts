/**
 * The KairosSwap MCP server: five read-only tools over the public API. Nothing here holds keys or sends
 * transactions; `build_open_swap` returns unsigned calldata for the agent's own wallet to sign.
 *
 * Pricing lives in one place (packages/nextjs/utils/agentApi via /api/public/*), so an MCP quote, an API
 * quote and an in-app quote cannot drift. New capabilities go into the API first, then get a tool here.
 */
import type { ApiClient, ApiResponse } from "./api";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const SERVER_NAME = "kairosswap";
export const SERVER_VERSION = "0.3.0";

export const INSTRUCTIONS = `KairosSwap: on-chain interest rate swaps on Ethereum mainnet (chain id 1). Use it to lock a fixed rate on an Aave V3 USDC/USDT loan, hedge rising or falling borrow rates, or take a leveraged view on rates.

Directions: BUY_FIXED = pay a fixed rate, receive the floating Aave borrow rate (profits if rates rise). BUY_FLOATING = receive a fixed rate, pay floating + fees (profits if rates fall).

Rules:
- Only use markets returned by list_markets; never construct market ids yourself.
- Quote with quote_swap first and show the user the fixed rate, totalIn and maxLoss before building anything.
- build_open_swap returns unsigned transactions. Send them in order from the same account. If more than a minute passes, or buySwap reverts with E510/E511/E513 (price moved), re-quote.
- A swap can lose all posted collateral: it is liquidatable once the accrued amount owed reaches the collateral.
- Not available to US persons, people located in the US, or residents of sanctioned/restricted territories (https://kairosswap.com/terms). Accounts are wallet-screened before opening; a blocked account cannot open positions (exits and settlement are never blocked).
- Amounts are whole tokens (e.g. "2500" USDC). Rates are percentages and can be negative.

After opening:
- Monitor with get_positions (all of an account's swaps; follow nextCursor for more pages) or get_position_health (one swap). Warn the user when risk is "elevated" or "high". At "liquidatable", liquidationSide says why: "buyer" = the loss reached the collateral and anyone can liquidate it (the user loses the collateral); "pool" = the gain reached its cap and anyone can close it, paying the user the capped gain.
- To close early (where the market allows it), use build_early_exit and send its transaction from the owner. If it reports E415, settle the listed blockingSwapIds with build_settle first, then retry.
- At maturity a swap is "awaiting_settlement": build_settle returns a permissionless makePayment call that pays each owner.

Fixed-rate Aave loans (Ethereum mainnet):
- list_loan_options shows the assets (USDC, USDT), terms, fixed rates and accepted collateral.
- quote_fixed_rate_loan prices one: the fixed rate, what is borrowed and received, the Aave health factor after (pass the account) and the protection band (the range of Aave's average rate in which the fixed rate holds; outside it the swap closes early and the loan floats). mode "hedge" fixes the rate on existing Aave debt instead of opening a new loan.
- Show the user the fixed rate, the health factor after, and the band, then build_fixed_rate_loan. It returns the approvals still needed (collateral approve, Aave credit delegation) and the router call; send them in order. If approvals were pending, call build_fixed_rate_loan again after they confirm to get a simulated loan call. The loan is a real Aave debt: if the health factor falls below 1 the Aave position can be liquidated, independently of the swap.
Full guide: https://kairosswap.com/llms.txt`;

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: true } as const;

const chainId = z
  .union([z.literal(1), z.literal(8453), z.literal(11155111)])
  .optional()
  .describe("1 = Ethereum mainnet (live, default). 8453 = Base (test markets only). 11155111 = Sepolia testnet.");
const marketId = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .describe("bytes32 market id from list_markets.");
const notional = z
  .string()
  .regex(/^\d+(\.\d+)?$/)
  .describe('Swap notional in whole tokens of the market\'s swap token, e.g. "2500" for 2,500 USDC.');
const slippage = {
  rateSlippageBps: z.number().min(0).max(1000).optional().describe("Rate tolerance in bps (default 10)."),
  feeSlippageBps: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe("Fee tolerance in bps, BUY_FLOATING only (default 10)."),
  totalInSlippageBps: z
    .number()
    .min(0)
    .max(1000)
    .optional()
    .describe("Tolerance on tokens pulled, in bps (default 50)."),
};

const text = (data: unknown): CallToolResult => ({
  content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
});
const fail = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });

/** Error text from an API response, or null when it succeeded. */
export const apiFailure = (res: ApiResponse): string | null => {
  if (res.status >= 200 && res.status < 300) return null;
  const err = (res.body as { error?: { code?: string; message?: string; [k: string]: unknown } } | null)?.error;
  if (res.status === 0) return `Could not reach the KairosSwap API: ${err?.message ?? "network error"}. Retry shortly.`;
  const { code, message, ...details } = err ?? {};
  const base = `${code ?? `HTTP_${res.status}`}: ${message ?? "The KairosSwap API returned an error."}`;
  // Structured extras the agent can act on, e.g. blockingSwapIds to settle, or skipped ids with reasons.
  const extras = Object.fromEntries(Object.entries(details).filter(([, v]) => v !== undefined));
  return Object.keys(extras).length > 0 ? `${base} Details: ${JSON.stringify(extras)}` : base;
};

const params = (args: Record<string, string | number | undefined>) =>
  Object.fromEntries(
    Object.entries(args)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  );

type Rate = { percent: string } | null;
type Amount = { formatted: string } | null;
interface ApiMarket {
  marketId: string;
  label: string;
  direction: "BUY_FIXED" | "BUY_FLOATING";
  youPay: string;
  youReceive: string;
  pairedMarketId: string;
  status: string;
  swapToken: { symbol: string };
  referenceRate: { description: string | null; current: Rate };
  baseRate: Rate;
  riskPremium: Rate;
  indicativeSwapRate: Rate;
  termDays: number;
  leverage: number;
  earlyExitAllowed: boolean;
  availableNotional: Amount;
}
interface MarketsBody {
  chainId: number;
  blockNumber: string;
  referenceNotionalTokens: string;
  markets: ApiMarket[];
}

/** One line per market: what an agent needs to choose, without the full pool and config detail. */
export const summarizeMarket = (m: ApiMarket) => ({
  marketId: m.marketId,
  label: m.label,
  direction: m.direction,
  token: m.swapToken.symbol,
  termDays: m.termDays,
  leverage: m.leverage,
  // BUY_FIXED: indicative all-in rate you pay. BUY_FLOATING: the fixed rate you receive (baseRate).
  fixedRatePercent: (m.direction === "BUY_FIXED" ? m.indicativeSwapRate : m.baseRate)?.percent ?? null,
  floatingRateNowPercent: m.referenceRate.current?.percent ?? null,
  riskPremiumPercent: m.riskPremium?.percent ?? null,
  availableNotional: m.availableNotional?.formatted ?? null,
  earlyExitAllowed: m.earlyExitAllowed,
  status: m.status,
  pairedMarketId: m.pairedMarketId,
});

export const createKairosServer = (api: ApiClient): McpServer => {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const loadMarkets = async (chain?: number) => {
    const res = await api("markets", params({ chainId: chain }));
    const failure = apiFailure(res);
    return failure ? { failure } : { body: res.body as MarketsBody };
  };

  server.registerTool(
    "list_markets",
    {
      title: "List interest rate swap markets",
      description:
        "Live KairosSwap markets with current rates: direction, token, term, leverage, the fixed rate (BUY_FIXED: " +
        "indicative rate you pay at a 1,000-token notional; BUY_FLOATING: rate you receive), the floating rate now, " +
        "and available notional. Start here; use the returned marketId with the other tools.",
      inputSchema: {
        chainId,
        token: z.string().optional().describe('Filter by swap token symbol, e.g. "USDC".'),
        direction: z.enum(["BUY_FIXED", "BUY_FLOATING"]).optional().describe("Filter by direction."),
      },
      annotations: READ_ONLY,
    },
    async ({ chainId: chain, token, direction }) => {
      const { body, failure } = await loadMarkets(chain);
      if (failure) return fail(failure);
      const markets = body!.markets
        .filter(m => !token || m.swapToken.symbol.toLowerCase() === token.toLowerCase())
        .filter(m => !direction || m.direction === direction)
        .map(summarizeMarket);
      return text({ chainId: body!.chainId, blockNumber: body!.blockNumber, count: markets.length, markets });
    },
  );

  server.registerTool(
    "get_market",
    {
      title: "Get one market's full detail",
      description:
        "Full detail for one market: rates, term, leverage, early-exit and liquidation parameters, minimum " +
        "collateral, pool state and the paired market.",
      inputSchema: { marketId, chainId },
      annotations: READ_ONLY,
    },
    async ({ marketId: id, chainId: chain }) => {
      const { body, failure } = await loadMarkets(chain);
      if (failure) return fail(failure);
      const market = body!.markets.find(m => m.marketId.toLowerCase() === id.toLowerCase());
      if (!market) return fail(`MARKET_NOT_LISTED: ${id} is not a listed market on this chain. Call list_markets.`);
      return text({ chainId: body!.chainId, blockNumber: body!.blockNumber, market });
    },
  );

  server.registerTool(
    "quote_swap",
    {
      title: "Quote a swap (price only)",
      description:
        "Prices opening a swap of `notional` on a market, exactly as the contract would: the fixed rate, fees, the " +
        "exact tokens pulled (totalIn = collateral + liquidation bounty + protocol fee), maxLoss, maxGain, maxReturn " +
        "and any warnings that mean it would revert. No account needed and no transactions returned; use " +
        "build_open_swap for that.",
      inputSchema: { marketId, notional, chainId, ...slippage },
      annotations: READ_ONLY,
    },
    async args => {
      const res = await api("quote", params({ ...args }));
      const failure = apiFailure(res);
      if (failure) return fail(failure);
      const { transactions: _omit, ...quote } = res.body as Record<string, unknown>;
      return text(quote);
    },
  );

  server.registerTool(
    "build_open_swap",
    {
      title: "Build the transactions to open a swap",
      description:
        "Returns the unsigned transactions that open a swap for `account`, in order: only the ERC-20 approvals it " +
        "actually needs (including USDT's approve(0) reset), then SwapCore.buySwap with slippage bounds filled in. " +
        "Sign and send them in order from `account`. The account is wallet-screened first. Refuses when the quote " +
        "would revert (e.g. notional above available liquidity or below the minimum). Confirm the quote with the " +
        "user before sending.",
      inputSchema: {
        marketId,
        notional,
        account: z
          .string()
          .regex(/^0x[0-9a-fA-F]{40}$/)
          .describe("The wallet that will sign and own the position (onBehalfOf)."),
        chainId,
        ...slippage,
      },
      annotations: READ_ONLY,
    },
    async args => {
      const res = await api("quote", params({ ...args }));
      const failure = apiFailure(res);
      if (failure) return fail(failure);
      const quote = res.body as {
        executable: boolean;
        warnings: { code: string; message: string }[];
        [k: string]: unknown;
      };
      if (!quote.executable) {
        const reasons = quote.warnings.map(w => `${w.code}: ${w.message}`).join("; ");
        return fail(`NOT_EXECUTABLE: buySwap would revert at the current state (${reasons}). Adjust and re-quote.`);
      }
      const { market, notional: n, rates, cost, risk, currentAllowance, transactions, blockNumber, chainId: c } = quote;
      return text({
        chainId: c,
        blockNumber,
        market,
        notional: n,
        rates,
        cost,
        risk,
        currentAllowance,
        transactions,
        howToSend:
          "Send each transaction in `transactions` in step order from `account` on this chainId (to, data, value 0). " +
          "Wait for each to confirm before the next. Re-quote if more than about a minute passes.",
      });
    },
  );

  server.registerTool(
    "get_contracts",
    {
      title: "Get contract addresses (and ABIs)",
      description:
        "KairosSwap contract addresses and what each is for, for agents that want to read or verify state over " +
        "plain RPC. ABIs are large: set includeAbis to get them, optionally limited to `names`.",
      inputSchema: {
        chainId,
        includeAbis: z.boolean().optional().describe("Include full JSON ABIs (default false)."),
        names: z.array(z.string()).optional().describe('Only these contracts, e.g. ["SwapCore", "Views"].'),
      },
      annotations: READ_ONLY,
    },
    async ({ chainId: chain, includeAbis, names }) => {
      const res = await api("contracts", params({ chainId: chain }));
      const failure = apiFailure(res);
      if (failure) return fail(failure);
      const body = res.body as {
        chainId: number;
        contracts: Record<string, { address: string; role?: string; abi?: unknown }>;
      };
      const wanted = names?.map(n => n.toLowerCase());
      const contracts = Object.fromEntries(
        Object.entries(body.contracts)
          .filter(([name]) => !wanted || wanted.includes(name.toLowerCase()))
          .map(([name, c]) => [name, includeAbis ? c : { address: c.address, role: c.role }]),
      );
      return text({ chainId: body.chainId, contracts });
    },
  );

  const swapId = z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .describe("bytes32 swap id (from get_positions, or the buySwap receipt).");
  const account = z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .describe("Wallet address.");

  server.registerTool(
    "get_positions",
    {
      title: "List an account's swap positions",
      description:
        "An account's open swaps with current value, unrealized P&L, time to maturity, liquidation health " +
        "(risk low / elevated / high / liquidatable, with liquidationSide) and the actions available now. Pages of " +
        "50 open and 100 closed: pass nextCursor.open / nextCursor.closed back as cursor / closedCursor. Pass " +
        "swapIds to read specific swaps on-chain when the indexer is behind (e.g. a swap opened moments ago).",
      inputSchema: {
        account,
        chainId,
        includeClosed: z.boolean().optional().describe("Also list closed swaps (default false)."),
        swapIds: z
          .array(swapId)
          .max(50)
          .optional()
          .describe("Read these swap ids on-chain instead of using the indexer."),
        cursor: z
          .string()
          .max(512)
          .optional()
          .describe("nextCursor.open from a previous call, for the next page of open swaps."),
        closedCursor: z.string().max(512).optional().describe("nextCursor.closed from a previous call."),
      },
      annotations: READ_ONLY,
    },
    async ({ account: acct, chainId: chain, includeClosed, swapIds, cursor, closedCursor }) => {
      const res = await api(
        "positions",
        params({
          account: acct,
          chainId: chain,
          includeClosed: includeClosed ? "true" : undefined,
          swapIds: swapIds?.join(","),
          cursor,
          closedCursor,
        }),
      );
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  server.registerTool(
    "get_position_health",
    {
      title: "Check one position's health",
      description:
        "One swap's state (open / awaiting_settlement / settled), current value, unrealized P&L, how much of the " +
        "collateral the accrued loss has used, the cushion left before liquidation, how close a winning swap is to " +
        "its gain cap, and the actions available now.",
      inputSchema: { swapId, chainId },
      annotations: READ_ONLY,
    },
    async args => {
      const res = await api("position", params({ ...args }));
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  server.registerTool(
    "build_early_exit",
    {
      title: "Build the transaction to close a swap early",
      description:
        "The unsigned exitSwapEarly transaction that closes `account`'s swap before maturity, with a minimum payout " +
        "(exitSlippageBps under a conservative estimate) so it reverts rather than paying less. Simulated from " +
        "`account` first. Only for markets that allow early exit; matured swaps use build_settle. On E415 the error " +
        "lists blockingSwapIds to settle first. POOL_LIQUIDATABLE (the gain reached its cap) returns a liquidateSwap " +
        "transaction instead, which pays the owner more than an exit. Confirm the payout with the user before sending.",
      inputSchema: {
        swapId,
        account: account.describe("The swap's owner, who will sign."),
        chainId,
        exitSlippageBps: z
          .number()
          .min(0)
          .max(1000)
          .optional()
          .describe("Tolerance under the estimate, in bps (default 50)."),
      },
      annotations: READ_ONLY,
    },
    async args => {
      const res = await api("build-exit", params({ ...args }));
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  server.registerTool(
    "build_settle",
    {
      title: "Build the transaction to settle matured swaps",
      description:
        "The unsigned makePayment transaction that settles matured swaps (state awaiting_settlement). " +
        "Permissionless: any account may send it and each swap pays its own owner. Ids not yet matured or already " +
        "settled are listed under skipped. Simulated before returning.",
      inputSchema: {
        swapIds: z.array(swapId).min(1).max(25).describe("Swap ids to settle."),
        chainId,
      },
      annotations: READ_ONLY,
    },
    async ({ swapIds, chainId: chain }) => {
      const res = await api("build-settle", params({ swapIds: swapIds.join(","), chainId: chain }));
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  const loanArgs = {
    asset: z.string().describe('Borrow asset symbol ("USDC", "USDT") or address.'),
    amount: z
      .string()
      .regex(/^\d+(\.\d+)?$/)
      .describe('Whole tokens. mode "new": the amount to receive. mode "hedge": the existing Aave debt to fix.'),
    termDays: z.number().int().positive().describe("Loan term in days, from list_loan_options (e.g. 30, 60, 90)."),
    mode: z
      .enum(["new", "hedge"])
      .optional()
      .describe('"new" (default) opens a loan; "hedge" fixes existing Aave debt.'),
    collateral: z
      .string()
      .optional()
      .describe('Collateral to supply: "ETH" (sent natively), "WETH", "wstETH", "WBTC", "cbBTC".'),
    collateralAmount: z
      .string()
      .regex(/^\d+(\.\d+)?$/)
      .optional()
      .describe("Whole tokens of collateral. Required with collateral."),
    rateSlippageBps: slippage.rateSlippageBps,
    totalInSlippageBps: slippage.totalInSlippageBps,
  };

  server.registerTool(
    "list_loan_options",
    {
      title: "List fixed-rate loan options",
      description:
        "What a fixed-rate Aave V3 loan can be opened with: borrow assets and terms (each with an indicative fixed " +
        "rate, available size and Aave's variable APR now) and the collateral accepted, with Aave's LTV and " +
        "liquidation threshold. Ethereum mainnet.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const res = await api("loan-options", {});
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  server.registerTool(
    "quote_fixed_rate_loan",
    {
      title: "Quote a fixed-rate Aave loan",
      description:
        "Prices a fixed-rate Aave V3 loan: the fixed rate vs Aave's variable APR, the swap notional (solved so the " +
        "whole new debt is hedged), borrowAmount and expectedReceived, the protection band, and with `account` or " +
        "collateral the Aave health factor after, liquidation price and suggested collateral per risk preset " +
        '(mode "hedge" needs `account` for these, since the debt being fixed is on the account). ' +
        "warnings with blocking=true mean build_fixed_rate_loan would refuse.",
      inputSchema: {
        ...loanArgs,
        account: account.optional().describe("Include to project the account's Aave health factor."),
      },
      annotations: READ_ONLY,
    },
    async args => {
      const res = await api("loan-quote", params({ ...args }));
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  server.registerTool(
    "build_fixed_rate_loan",
    {
      title: "Build the transactions to open a fixed-rate Aave loan",
      description:
        "Unsigned transactions for `account`, in order: the collateral approve and Aave credit delegation " +
        "(approveDelegation) only if still needed, then the router call that supplies collateral, borrows and " +
        "fixes the rate in one transaction (minHealthFactor set from the projected health factor). The account is " +
        "wallet-screened. Refuses loans that would fail or are unsafe (health factor < 1.01, over LTV, too little " +
        "liquidity). simulated=false means approvals are pending: send them, then build again for a simulated call.",
      inputSchema: { ...loanArgs, account: account.describe("The wallet that will borrow and sign.") },
      annotations: READ_ONLY,
    },
    async args => {
      const res = await api("build-loan", params({ ...args }));
      const failure = apiFailure(res);
      return failure ? fail(failure) : text(res.body);
    },
  );

  return server;
};
