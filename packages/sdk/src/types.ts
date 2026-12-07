import type { Address, ContractFunctionReturnType, Hex } from "viem";
import type { swapCoreAbi, viewsAbi } from "./generated/abis";

/**
 * On-chain shapes are derived from the generated ABIs, so they always match the deployed
 * contracts. Units: rates/fees/leverage/prices are WAD bigints (1e18 = 100% / 1x); token
 * amounts are in the swap token's own decimals; times are unix seconds.
 */

/** Types.Market as returned by Views.viewMarkets / viewAllMarkets. */
export type MarketStruct = ContractFunctionReturnType<typeof viewsAbi, "view", "viewMarkets">[number];

/** A market with its id. */
export type Market = MarketStruct & { id: Hex };

/** Types.SwapPosition as returned by Views.viewSwap. */
export type SwapPositionStruct = ContractFunctionReturnType<typeof viewsAbi, "view", "viewSwap">;

/** A swap position with its id. */
export type SwapPosition = SwapPositionStruct & { id: Hex };

/** Views.MarketPoolState: LP pool pricing and utilization. */
export type MarketPoolState = ContractFunctionReturnType<typeof viewsAbi, "view", "viewMarketPoolState">;

/** One row of Views.viewLPDashboard: an LP's position in a market, priced. */
export type LpDashboardEntry = ContractFunctionReturnType<typeof viewsAbi, "view", "viewLPDashboard">[number];

/** Types.SettlementResult from makePayment / exitSwapEarly. */
export type SettlementResult = ContractFunctionReturnType<typeof swapCoreAbi, "nonpayable", "makePayment">[number];

/** Net amount a swap would settle for now, and who receives it. */
export interface SwapNetAmount {
  netAmount: bigint;
  /** NetRecipient: 0 = LP receives (buyer owes), 1 = buyer receives. */
  netRecipient: number;
}

/**
 * Everything needed to price a buySwap, read at one pinned block.
 * All rates WAD; amounts in swap-token base units.
 */
export interface SwapQuote {
  marketId: Hex;
  rateType: number;
  /** ERC-20 buySwap pulls from the caller (approve SwapCore for `totalRequired` plus slippage). */
  swapToken: Address;
  notional: bigint;
  /** This market's own base-rate quote (prices the swap, gates capacity, sizes LP backing). */
  baseRate: bigint;
  /** The larger-magnitude base rate of the pair; buySwap sizes buyer collateral off it. */
  collateralBaseRate: bigint;
  /** Seasoned utilization fee for this notional (Views.previewUtilizationFee). */
  utilFee: bigint;
  /** Risk premium oracle rate, WAD-normalised (0 when the market has none). */
  riskPremium: bigint;
  /**
   * BUY_FIXED: the fixed rate the buyer pays (baseRate + utilFee + riskPremium).
   * BUY_FLOATING: the fixed rate the buyer receives (baseRate); fees are charged on top.
   */
  fixedRate: bigint;
  protocolFeeRate: bigint;
  buyerCollateral: bigint;
  liquidationBounty: bigint;
  protocolFee: bigint;
  /** Total tokens buySwap pulls from the caller: collateral + bounty + protocol fee. */
  totalRequired: bigint;
  lpCollateral: bigint;
  availableLiquidity: bigint;
  /** Notional exceeds pool capacity: buySwap would revert E508, or E404 when LP backing exceeds free collateral. */
  exceedsLiquidity: boolean;
  /** Either side's collateral is under market.minCollateral: buySwap would revert E503. */
  belowMinimum: boolean;
  /** Approximate smallest notional that clears minCollateral, when belowMinimum. */
  minNotional: bigint | null;
  /** Block the quote was read at. */
  blockNumber: bigint;
}

/** buySwap arguments, in contract order, with the quote they were built from. */
export interface BuySwapArgs {
  marketId: Hex;
  notional: bigint;
  onBehalfOf: Address;
  rateBound: bigint;
  maxMarkup: bigint;
  maxTotalIn: bigint;
}

/** Slippage tolerances for buySwap, in basis points. `null` disables that bound. */
export interface SlippageBps {
  rateBps?: number | null;
  markupBps?: number | null;
  totalInBps?: number | null;
}
