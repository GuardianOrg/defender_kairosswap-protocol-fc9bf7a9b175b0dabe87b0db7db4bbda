import { maxInt256, maxUint256 } from "viem";

/** 1e18. Rates, fees, leverage multipliers and share prices are WAD fixed-point. 1 WAD = 100% APR. */
export const WAD = 10n ** 18n;
/** 1e27. Floating-rate cumulative indices are RAY fixed-point. */
export const RAY = 10n ** 27n;
/** SwapFormulas.SECONDS_IN_YEAR: a 365-day year. */
export const SECONDS_IN_YEAR = 31_536_000n;
/** SwapFormulas.MIN_RATE (0.01% APR): the floor applied to abs(baseRate) when sizing collateral. */
export const MIN_RATE = 10n ** 14n;
/** One basis point in WAD (0.01% = 1e14). */
export const BPS_WAD = 10n ** 14n;
/** Utils.MIN_SHARE_PRICE: a pool's share price never falls below this (the "dead-share" floor). */
export const MIN_SHARE_PRICE = 10n ** 12n;

/** Pass as `amount` to withdrawCollateral to redeem every share. */
export const FULL_EXIT_AMOUNT = maxUint256;
/** `rateBound` sentinel that disables buySwap's rate slippage check. */
export const NO_RATE_BOUND = maxInt256;
/** `maxTotalIn` sentinel that disables buySwap's total-spend check. */
export const NO_MAX_TOTAL_IN = maxUint256;

/**
 * Types.RateType. Each market is one side of a pair; `correspondingMarketId` links the two.
 * - BUY_FIXED: the buyer pays the fixed swap rate and receives floating ("pay fixed").
 * - BUY_FLOATING: the buyer pays floating and receives the fixed base rate ("receive fixed").
 */
export const RateType = { BUY_FIXED: 0, BUY_FLOATING: 1 } as const;
export type RateType = (typeof RateType)[keyof typeof RateType];

/** Types.SettlementResult.netRecipient: who receives the net settlement amount. */
export const NetRecipient = { LP: 0, BUYER: 1 } as const;
export type NetRecipient = (typeof NetRecipient)[keyof typeof NetRecipient];

/** Types.RateConvention of a market's reference oracle. */
export const RateConvention = { Cumulative: 0, SpotRate: 1, SpotCompoundRate: 2 } as const;
export type RateConvention = (typeof RateConvention)[keyof typeof RateConvention];

/** Default buySwap slippage tolerances, matching the Kairos app. */
export const DEFAULT_SLIPPAGE = {
  /** Tolerance on the swap rate (rateBound), in bps. */
  rateBps: 10,
  /** Tolerance on utilization fee + risk premium (maxMarkup, BUY_FLOATING only), in bps. */
  markupBps: 10,
  /** Tolerance on total tokens pulled (maxTotalIn), in bps of the quoted total. */
  totalInBps: 50,
} as const;
