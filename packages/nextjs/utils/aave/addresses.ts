/**
 * Aave V3 (Ethereum Core) addresses for the fixed-rate loan flow. Values are from
 * `@bgd-labs/aave-address-book` (AaveV3Ethereum) — the same source the hardhat deploy scripts use — and the
 * data provider matches the one this protocol's own oracle stack reads (walletPositions/adapters/aaveV3.ts).
 */
import type { Address } from "viem";
import { MAINNET, MAINNET_TOKENS } from "~~/utils/walletPositions/tokens";

export interface AaveDeployment {
  pool: Address;
  dataProvider: Address;
  oracle: Address;
  weth: Address;
  /** Aave app deep link for managing / repaying the position. */
  appUrl: string;
}

export const AAVE_V3: Record<number, AaveDeployment> = {
  [MAINNET]: {
    pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    dataProvider: "0x0a16f2FCC0D44FaE41cc54e079281D84A363bECD",
    oracle: "0x54586bE62E3c3580375aE3723C145253060Ca0C2",
    weth: MAINNET_TOKENS.WETH.address,
    appUrl: "https://app.aave.com/?marketName=proto_mainnet_v3",
  },
};

/** Uniswap Permit2 (same address on every chain). */
export const PERMIT2_ADDRESS: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/**
 * How a collateral's pull is authorized, most to least seamless:
 * - `native`  — ETH sent with the transaction (router wraps it); nothing to sign.
 * - `permit`  — EIP-2612 signature (verified against the token's DOMAIN_SEPARATOR at runtime; if the check
 *               fails the flow falls back to an approval).
 * - `permit2` — Permit2 signature when the user already approved Permit2 for the token; otherwise a one-time
 *               exact-amount approval to the router.
 */
export type CollateralAuthKind = "native" | "permit" | "permit2";

export interface CollateralOption {
  /** What the user sees (ETH for the native path). */
  symbol: string;
  /** The Aave reserve the collateral lands in (WETH for ETH). */
  asset: Address;
  decimals: number;
  auth: CollateralAuthKind;
}

/** "Majors" only — the collateral set the loan page offers, in display order. */
export const COLLATERAL_OPTIONS: Record<number, CollateralOption[]> = {
  [MAINNET]: [
    { symbol: "ETH", asset: MAINNET_TOKENS.WETH.address, decimals: 18, auth: "native" },
    { symbol: "WETH", asset: MAINNET_TOKENS.WETH.address, decimals: 18, auth: "permit2" },
    { symbol: "wstETH", asset: "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", decimals: 18, auth: "permit" },
    { symbol: "WBTC", asset: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", decimals: 8, auth: "permit2" },
    { symbol: "cbBTC", asset: "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", decimals: 8, auth: "permit" },
  ],
};

/** Distinct Aave reserves behind the collateral options (ETH and WETH share one). */
export const collateralReserves = (chainId: number): Address[] =>
  Array.from(new Set((COLLATERAL_OPTIONS[chainId] ?? []).map(o => o.asset.toLowerCase()))) as Address[];
