/**
 * Canonical underlying token addresses per chain, shared by the adapters. Symbols here are
 * what verify:positions checks against on-chain `symbol()`.
 */
import type { Address } from "viem";

export interface TokenRef {
  address: Address;
  symbol: string;
}

export const MAINNET = 1;
export const BASE = 8453;

export const MAINNET_TOKENS = {
  USDC: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC" },
  USDT: { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", symbol: "USDT" },
  DAI: { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", symbol: "DAI" },
  USDS: { address: "0xdC035D45d973E3EC169d2276DDab16f1e407384F", symbol: "USDS" },
  USDe: { address: "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3", symbol: "USDe" },
  WETH: { address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", symbol: "WETH" },
} as const satisfies Record<string, TokenRef>;

export const BASE_TOKENS = {
  USDC: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", symbol: "USDC" },
  USDbC: { address: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA", symbol: "USDbC" },
  WETH: { address: "0x4200000000000000000000000000000000000006", symbol: "WETH" },
  cbBTC: { address: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", symbol: "cbBTC" },
} as const satisfies Record<string, TokenRef>;
