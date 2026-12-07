/**
 * Tokens KNOWN to enforce the non-zero → non-zero approve race guard (a solc-0.4 bare revert, USDT's
 * pattern): raising an existing non-zero allowance reverts unless it is first set to 0. Shared by the
 * app's allowance gate (utils/swapMarkets) and the public agent API's quote (app/api/public/quote).
 * Keyed by chainId; values are lowercase token addresses.
 */
const APPROVE_RESET_TOKENS: Record<number, readonly string[]> = {
  1: ["0xdac17f958d2ee523a2206206994597c13d831ec7"], // mainnet USDT
};

export const requiresApproveReset = (chainId: number, token: string): boolean =>
  (APPROVE_RESET_TOKENS[chainId] ?? []).includes(token.toLowerCase());
