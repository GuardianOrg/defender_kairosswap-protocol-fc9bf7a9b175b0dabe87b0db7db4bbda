// Simplified MarketPosition class that handles just Buyer and LP roles
export enum MarketRole {
  LP = 0,
  Buyer = 1,
}

export interface UserPositions {
  [MarketRole.Buyer]?: BuyerPosition;
  [MarketRole.LP]?: LpPosition;
  paymentTokenBalance?: bigint;
}

// Global tracking of swap positions per market per user
export const swapPositions: Record<string, SwapPosition> = {}; // swapId -> SwapPosition
export const userSwaps: Record<string, Record<string, string[]>> = {}; // marketId -> userAddress -> swapId[]

export const marketPositions: Record<string, Record<string, UserPositions>> = {};

export const marketIds: Record<string, string> = { USDC: "abc123" };
// Buyer position class - simple data structure
export class BuyerPosition {
  collateralBalance: bigint = 0n;

  constructor(collateral: bigint = 0n) {
    this.collateralBalance = collateral;
  }
}

// LP position class - simple data structure
export class LpPosition {
  collateralBalance: bigint = 0n;
  // swapsActive: bigint = 0n;

  // Track LP payment shares in different markets
  marketShares: Record<string, bigint> = {}; // marketId -> shares

  // NEW: Track LP obligations in different markets
  obligationShares: Record<string, bigint> = {}; // marketId -> obligation shares

  // Last claimed index per market
  lastClaimedIndex: Record<string, bigint> = {}; // marketId -> index
  lastClaimedCollateralIndex: Record<string, bigint> = {}; // marketId -> index

  // Total unclaimed payments
  // unclaimedPayments: bigint = 0n;

  constructor(collateral: bigint = 0n) {
    this.collateralBalance = collateral;
    // this.swapsActive = 0n;
  }
}

export class SwapPosition {
  // Id
  swapId: string;
  userAddress: string;

  // Balances
  collateralBalance: bigint; // Amount of collateral token deposited
  // paymentTokenBalance: bigint; // Balance of payment token available

  // Swap parameters
  notionalAmount: bigint; // Notional value of the swap
  swapRate: bigint; // Rate in basis points (fixed or floating entry rate)
  // rateType: number; // 0 = fixedrate payer, 1 = floating rate payer

  // Obligation tracking
  pendingPaymentObligation: bigint; // Continuously accruing obligations
  duePaymentObligation: bigint; // Amount currently due

  // Position tracking
  entryTimestamp: bigint; // When position was opened
  swapTerm: bigint; // Total duration in seconds

  // Indices at entry (for P&L calculation)
  entryFloatingIndex: bigint; // Cumulative floating rate index at entry
  entryFixedIndex: bigint; // Cumulative fixed rate index at entry

  // NEW: Track total LP collateral backing this swap
  totalLpCollateralBacking: bigint = 0n;

  // Needed for buyer claim tracking
  lastClaimedLpObligationIndex: bigint = 0n;

  constructor() {
    // Id
    this.swapId = "";
    this.userAddress = "";

    // Balances
    this.collateralBalance = 0n;
    // this.paymentTokenBalance = 0n;

    // Swap parameters
    this.notionalAmount = 0n;
    this.swapRate = 0n;
    // this.rateType = 0;

    // Obligation tracking for buyers
    this.pendingPaymentObligation = 0n;
    this.duePaymentObligation = 0n;

    // Position tracking
    this.entryTimestamp = 0n;
    this.swapTerm = 0n;

    // Indices at entry (for P&L calculation)
    this.entryFloatingIndex = 0n;
    this.entryFixedIndex = 0n;
  }

  // Helper method to create a new position
  static create(params: Partial<SwapPosition> = {}): SwapPosition {
    const swapPosition = new SwapPosition();
    return Object.assign(swapPosition, params);
  }

  // Helper method to update position values
  update(updates: Partial<SwapPosition> = {}): SwapPosition {
    return Object.assign(this, updates);
  }
}

/**
 * Represents a market for interest rate swaps
 */
export type Market = createMarketParams & {
  id: string; // Unique identifier for the market
  // Indices for payment tracking
  cumulativeFixedIndex: bigint; // Accumulated fixed rate index
  cumulativeFloatingIndex: bigint; // Accumulated floating rate index
  lastUpdate: bigint; // Timestamp of last index update

  // Market size tracking
  // TODO remove totalNotionalAmount param and only track through SwapPositions
  totalNotionalAmount: bigint; // Total notional value of all swaps in market (active or expired)
  availableLiquidity: bigint; // Available liquidity for new swaps

  // Payment pool
  paymentTokenPool: bigint; // Pool of payment tokens for settlements
  cumulativePaymentPerShare: bigint; //  For tracking per-share payments for Buyer → LP payments
  cumulativePaymentHistory: CumulativePaymentRecord[];
  paymentIndex: bigint; // acts as a sequential counter for payment events

  // Payment obligations
  cumulativeLpObligationPerShare: bigint; // For tracking per-share payments for LP → Buyer payments
  cumulativeLpObligationHistory: LpObligationRecord[];
  lpObligationIndex: bigint; // Sequential counter for obligation events
  totalLpShares: bigint; // Total LP shares in the market

  // NEW: Cumulative collateral release tracking
  cumulativeReleasableCollateralPerShare: bigint; // Amount of collateral releasable per LP share
  cumulativeCollateralReleaseHistory: CollateralReleaseRecord[]; // Historical tracking
  collateralReleaseIndex: bigint; // Sequential counter for collateral release events

  totalPoolCollateralLocked: bigint; // Amount of pool collateral locked backing active swaps
};

// NEW: Interface for collateral release history
export interface CollateralReleaseRecord {
  index: bigint;
  timestamp: bigint;
  cumulativeReleasableCollateralPerShare: bigint;
}

export type createMarketParams = {
  // Market parameters
  priceOracle: string; // Oracle for collateral token price
  referenceRateOracle: string; // Oracle for floating rate
  forwardCurveOracle: string; // Oracle for forward rates
  discountCurveOracle: string; // Oracle for discount rates
  collateralToken: string; // Token used as collateral
  paymentToken: string; // Token used for payments
  leverageMultiplier: bigint; // Liquidation threshold (as percentage, e.g. 8500 = 85%)
  swapTerm: bigint; // Duration of swaps in this market (seconds)
  rateType: number; // Market type (0 = sell floating, buy fixed, 1 = sell fixed, buy floating)
  baseSwapRateOracle: bigint; // precalculated baseSwapRate
};

export interface CumulativePaymentRecord {
  index: bigint;
  timestamp: bigint;
  cumulativePaymentPerShare: bigint;
}

/**
 * Record of cumulative LP obligations at a specific index point
 * Used to track the history of LP obligations for accurate settlement
 */
export interface LpObligationRecord {
  /**
   * Sequential index of this obligation record
   * Increments with each update to cumulative LP obligations
   */
  index: bigint;

  /**
   * Timestamp when this obligation record was created
   * Stored as seconds since Unix epoch
   */
  timestamp: bigint;

  /**
   * Cumulative LP obligation per share at this index point
   * Represents the total amount LPs have owed per share up to this point
   * Scaled by SCALE_FACTOR (e.g., 1e6)
   */
  cumulativeLpObligationPerShare: bigint;
}
