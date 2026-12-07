import { expect } from "chai";
import { describe } from "node:test";
// import { ethers } from "hardhat";
// import { BigNumberish } from "ethers";

// Constants with proper scaling (6 decimals for USDC)
// const DECIMALS = 6;
export const SCALE_6 = BigInt(1e6);
const SCALE_12 = BigInt(1e12); // For index scaling with USDC
const SCALE_18 = BigInt(1e18); // For higher precision calculations
const SECONDS_IN_YEAR = 31536000; // 365 days * 24 hours * 60 minutes * 60 seconds
const SECONDS_IN_12H = 43200; // 12 hours * 60 minutes * 60 seconds
const SECONDS_IN_24H = 86400; // 24 hours * 60 minutes * 60 seconds
const TIME_ELAPSED_12H_SECONDS = BigInt(SECONDS_IN_12H); // 12 hours in seconds
const TIME_ELAPSED_24H_SECONDS = BigInt(SECONDS_IN_24H); // 24 hours in seconds
// const TIME_ELAPSED_DAYS = BigInt(1); // 1 day

// Test constants (all in smallest units)
const NOTIONAL = BigInt("1000000000"); // 1000 USDC (scaled by 1e6)
const BASE_SWAP_RATE = BigInt("67800"); // 6.78% (scaled by 1e6)
const SWAP_RATE = BigInt("87920"); // 8.792060586% (scaled by 1e6)
const SWAP_TERM = BigInt("86400"); // 1 day (in seconds)
const LIQUIDATION_THRESHOLD = BigInt("990000"); // 99% (scaled by 1e6)
// const REFERENCE_RATE_INITIAL = BigInt("66300"); // 6.63% (scaled by 1e6)
const REFERENCE_RATE_12H = BigInt("69500"); // 6.95% (scaled by 1e6)
const REFERENCE_RATE_24H = BigInt("68500"); // 6.85% (scaled by 1e6)
// const TWAP_REFERENCE_RATE_24H = BigInt("68000"); // 6.80% (scaled by 1e6)
const DYNAMIC_POOL_FEE_INITIAL = BigInt("19120"); // Will be calculated
const FEE_SPREAD = BigInt("1000"); // 0.1% (scaled by 1e6)
// const INITIAL_LP_COLLATERAL = BigInt("10") * SCALE; // 10 USDC
// Market Type 0 (LP Sells Fixed) indices
// const ENTRY_FIXED_INDEX = BigInt("1000000000000000000"); // 1.0 (scaled by 1e18)
const ENTRY_FLOATING_INDEX = BigInt("1000000000000000000"); // 1.0 (scaled by 1e18)
// const MARKET_FLOATING_INDEX = BigInt("1000000000000000000"); // 1.0 * 10^18

export function calculateAvailableLiquidity(
  collateral: bigint,
  baseRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint {
  // Rearranged to avoid truncation in division
  return (collateral * leverageMultiplier * BigInt(SECONDS_IN_YEAR)) / (baseRate * term);
}
// Formula functions using BigInt and fixed-point math
export function calculateBuyerCollateral(
  notional: bigint,
  baseRate: bigint,
  utilFee: bigint,
  feeSpread: bigint,
  riskPremium: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint {
  // Uses abs(baseRate) + fees for proper collateralization
  const absBaseRate = baseRate < 0n ? -baseRate : baseRate;
  const collateralRate = absBaseRate + utilFee + feeSpread + riskPremium;
  return (notional * collateralRate * term) / (BigInt(SECONDS_IN_YEAR) * leverageMultiplier);
}

export function calculateLPCollateral(
  notional: bigint,
  baseRate: bigint,
  term: bigint,
  leverageMultiplier: bigint,
): bigint {
  // L(br * 𝜏) / 𝜃 = c
  // Assuming term is in days
  return (notional * baseRate * term) / (BigInt(SECONDS_IN_YEAR) * leverageMultiplier);
}

// Calculate current floating index
export function calculateNewRateIndex(entryFloatingIndex: bigint, rate: bigint, secondsElapsed: bigint): bigint {
  // entryIndex + (rate * secondsElapsed / SECONDS_IN_YEAR) * (scale_index / scale_rate)
  // If rate is scaled by 1e6 and index by 1e18, we need to multiply by 1e12
  return entryFloatingIndex + (rate * secondsElapsed * SCALE_12) / BigInt(SECONDS_IN_YEAR);
}

// Calculate current fixed index
export function calculateCurrentFixedIndex(entryFixedIndex: bigint, rate: bigint, secondsElapsed: bigint): bigint {
  // entryIndex + (rate * secondsElapsed / SECONDS_IN_YEAR) * (scale_index / scale_rate)
  // If rate is scaled by 1e6 and index by 1e18, we need to multiply by 1e12
  return entryFixedIndex + (rate * secondsElapsed * SCALE_12) / BigInt(SECONDS_IN_YEAR);
}

// Market Type 0 (LP Sells Fixed) - Fixed payment for buyer
export function calculateMarketType0FixedPayment(notional: bigint, swapRate: bigint, timeElapsed: bigint): bigint {
  // Fixed payment = Notional * position.swapRate * (currentTimestamp - entryTimestamp)/Year
  return (notional * swapRate * timeElapsed) / BigInt(SECONDS_IN_YEAR) / SCALE_6;
}

// Market Type 0 (LP Sells Fixed) - Floating payment for LP
export function calculateMarketType0FloatingPayment(
  notional: bigint,
  entryFloatingIndex: bigint,
  currentFloatingIndex: bigint,
): bigint {
  // Floating payment = notional * (currentFloatingIndex - entryFloatingIndex) / 1e18
  // Assuming indices are scaled by 1e18
  return (notional * (currentFloatingIndex - entryFloatingIndex)) / SCALE_18;
}

// Market Type 1 (LP Sells Floating) - Fixed payment for LP
export function calculateMarketType1FixedPayment(notional: bigint, baseSwapRate: bigint, timeElapsed: bigint): bigint {
  // Fixed payment = Notional * position.baseSwapRate * (currentTimestamp - entryTimestamp)/Year
  return (notional * baseSwapRate * timeElapsed) / BigInt(SECONDS_IN_YEAR) / SCALE_6;
}

/**
 * Calculates the total floating payment obligation for a buyer in Market Type 1,
 * including both the pure floating payment and the fee components.
 * @param notional The notional amount of the swap in token decimals
 * @param entryFloatingIndex The floating index at swap entry in WAD (18 decimals)
 * @param currentFloatingIndex The current floating index in WAD (18 decimals)
 * @param feeSpreadWad The fee spread in WAD (18 decimals, where 1e18 = 100%)
 * @param dynamicPoolFeeWad The dynamic pool fee in WAD (18 decimals, where 1e18 = 100%)
 * @param timeElapsed The time elapsed since swap creation or last settlement in seconds
 * @returns The total payment obligation in same decimals as notional
 */
export function TEST_calculateBuyerFloatingObligation(
  notional: bigint,
  entryFloatingIndex: bigint,
  currentFloatingIndex: bigint,
  feeSpreadWad: bigint,
  dynamicPoolFeeWad: bigint,
  timeElapsed: bigint,
): bigint {
  // Calculate the pure floating payment (returns in token decimals)
  const pureFloatingPayment = calculateMarketType1FloatingPayment(notional, entryFloatingIndex, currentFloatingIndex);

  // Calculate the fee component (need to divide by 1e18 for WAD precision)
  // Units: [token_decimals] * [WAD] * [seconds] / [seconds] / [1e18] = [token_decimals]
  const totalFeeRateWad = feeSpreadWad + dynamicPoolFeeWad;
  const feeComponent = (notional * totalFeeRateWad * timeElapsed) / (BigInt(SECONDS_IN_YEAR) * BigInt(1e18));

  // Return the total obligation in token decimals
  return pureFloatingPayment + feeComponent;
}

// Keep the original function unchanged for calculating just the pure floating component
export function calculateMarketType1FloatingPayment(
  notional: bigint,
  entryFloatingIndex: bigint,
  currentFloatingIndex: bigint,
): bigint {
  // Floating payment = notional * (currentFloatingIndex - entryFloatingIndex) / 1e18
  // Assuming indices are scaled by 1e18
  return (notional * (currentFloatingIndex - entryFloatingIndex)) / SCALE_18;
}

// Calculate net obligation
export function calculateNetObligation(fixedPayment: bigint, floatingPayment: bigint): bigint {
  // Net obligation = fixed payment - floating payment
  let netObligation = fixedPayment - floatingPayment;
  // For net negative obligations, use absolute value
  if (netObligation < 0n) {
    netObligation = -netObligation;
  }

  return netObligation;
}

export function calculateSwapInterestRate(baseRate: bigint, poolFee: bigint, feeSpread: bigint): bigint {
  // Base Swap Rate + Dynamic Pool Fee + Fee Spread
  return baseRate + poolFee + feeSpread;
}

describe("RockoSwapFormulas", function () {
  describe("Collateral Calculations", function () {
    it("should calculate correct buyer collateral required for 1000 USDC swap purchase", function () {
      // New signature uses baseRate + fees
      // SWAP_RATE (8.792%) = BASE_SWAP_RATE (6.78%) + DYNAMIC_POOL_FEE_INITIAL (1.912%) + FEE_SPREAD (0.1%)
      const utilFee = DYNAMIC_POOL_FEE_INITIAL; // 1.912%
      const feeSpread = FEE_SPREAD; // 0.1%
      const riskPremium = BigInt(0);
      const collateral = calculateBuyerCollateral(
        NOTIONAL,
        BASE_SWAP_RATE,
        utilFee,
        feeSpread,
        riskPremium,
        SWAP_TERM,
        LIQUIDATION_THRESHOLD,
      );

      // Expected calculation:
      // (1000 * 0.08792060586 * 1) / (365 * 0.99)
      // (1000000000 * 87920 * 1) / (365000000 * 990000) = .24330981043 USDC
      // With 6 decimals: 0.24330981043 * 10^6 = 243309
      const expectedCollateral = BigInt("243309");
      expect(collateral).to.equal(expectedCollateral);
    });

    it("should calculate correct LP collateral", function () {
      const collateral = calculateLPCollateral(NOTIONAL, BASE_SWAP_RATE, SWAP_TERM, LIQUIDATION_THRESHOLD);

      // Expected calculation:
      // (1000 * 0.0678 * 1) / (365 * 0.99)
      // (1000000000 * 67800 * 1) / ((365000000 * 990000) = 0.18762972187 USDC
      // With 6 decimals: 0.18762972187 * 10^6 = 187629
      const expectedCollateral = BigInt("187629");
      expect(collateral).to.equal(expectedCollateral);
    });
  });

  describe("Index Calculations", function () {
    it("should calculate correct current floating index at 12 hours using current reference rate", function () {
      const currentFloatingIndex = calculateNewRateIndex(
        ENTRY_FLOATING_INDEX,
        REFERENCE_RATE_12H,
        TIME_ELAPSED_12H_SECONDS,
      );
      // 1e18 + (69500 * 43,200 * 1e12 / 31,536,000) = 1000000000000000000 + 95205479452054 = 1000095205479452054
      const expectedIndex = BigInt("1000095205479452054");
      expect(currentFloatingIndex).to.equal(expectedIndex);
    });

    it("should calculate correct current floating index at 24 hours using current reference rate", function () {
      const currentFloatingIndex = calculateNewRateIndex(
        ENTRY_FLOATING_INDEX,
        REFERENCE_RATE_24H,
        TIME_ELAPSED_24H_SECONDS,
      );
      // 1e18 + (68500 * 86,400 * 1e12 / 31,536,000) = 1000000000000000000 + 187671232876712 = 1000187671232876712
      const expectedIndex = BigInt("1000187671232876712");
      expect(currentFloatingIndex).to.equal(expectedIndex);
    });
  });

  describe("Market Type 0 (LP Sells Fixed) Payments", function () {
    it("should calculate correct fixed payment for buyer", function () {
      const fixedPayment = calculateMarketType0FixedPayment(NOTIONAL, SWAP_RATE, TIME_ELAPSED_24H_SECONDS);
      // 1000 * 0.08792060586 * 86400 / 31536000
      // 1000000000 * 87920 * 86400000000 / 31536000000000
      // With 6 decimals: 0.241134748689 * 10^6 = 240876
      const expectedPayment = BigInt("240876");
      expect(fixedPayment).to.equal(expectedPayment);
    });

    it("should calculate correct floating payment for LP using reference rate 24H", function () {
      const currentFloatingIndex = calculateNewRateIndex(
        ENTRY_FLOATING_INDEX,
        REFERENCE_RATE_24H,
        TIME_ELAPSED_24H_SECONDS,
      );
      const floatingPayment = calculateMarketType0FloatingPayment(NOTIONAL, ENTRY_FLOATING_INDEX, currentFloatingIndex);
      // 1000 * (1000187671232876712 - 1e18) = 0.187671232877 USDC
      // With 6 decimals: 0.187671232877 * 10^6 = 187671
      const expectedPayment = BigInt("187671");
      expect(floatingPayment).to.equal(expectedPayment);
    });

    it("should calculate correct net obligation using reference rate 24H", function () {
      const fixedPayment = calculateMarketType0FixedPayment(NOTIONAL, SWAP_RATE, TIME_ELAPSED_24H_SECONDS);
      const currentFloatingIndex = calculateNewRateIndex(
        ENTRY_FLOATING_INDEX,
        REFERENCE_RATE_24H,
        TIME_ELAPSED_24H_SECONDS,
      );
      const floatingPayment = calculateMarketType0FloatingPayment(NOTIONAL, ENTRY_FLOATING_INDEX, currentFloatingIndex);
      // 240873 - 187671 = 53202
      const expectedObligation = BigInt("53205");
      expect(calculateNetObligation(fixedPayment, floatingPayment)).to.equal(expectedObligation);
    });
  });

  describe("Market Type 1 (LP Sells Floating) Payments", function () {
    it("should calculate correct fixed payment for LP", function () {
      const fixedPayment = calculateMarketType1FixedPayment(NOTIONAL, SWAP_RATE, TIME_ELAPSED_24H_SECONDS);
      // 1000 * 0.08792060586 * 86400 / 31536000
      // 1000000000 * 87920 * 86400000000 / 31536000000000 = 240876712329
      // Divide by scale: 240876712329 / 10^6 = 240876
      const expectedPayment = BigInt("240876");
      expect(fixedPayment).to.equal(expectedPayment);
    });

    it("should calculate correct floating payment for buyer using reference rate 24H", function () {
      const currentFloatingIndex = calculateNewRateIndex(
        ENTRY_FLOATING_INDEX,
        REFERENCE_RATE_24H,
        TIME_ELAPSED_24H_SECONDS,
      );
      const floatingPayment = calculateMarketType1FloatingPayment(NOTIONAL, ENTRY_FLOATING_INDEX, currentFloatingIndex);
      // 1000 * (1.0 + 0.0685 * 86400/31536000 - 1.0) = 0.187671232877 USDC
      // With 6 decimals: 0.187671232877 * 10^6 = 187671
      const expectedPayment = BigInt("187671");
      expect(floatingPayment).to.equal(expectedPayment);
    });

    it("should calculate correct net obligation using reference rate 24H", function () {
      const fixedPayment = calculateMarketType1FixedPayment(NOTIONAL, SWAP_RATE, TIME_ELAPSED_24H_SECONDS);
      const currentFloatingIndex = calculateNewRateIndex(
        ENTRY_FLOATING_INDEX,
        REFERENCE_RATE_24H,
        TIME_ELAPSED_24H_SECONDS,
      );
      const floatingPayment = calculateMarketType1FloatingPayment(NOTIONAL, ENTRY_FLOATING_INDEX, currentFloatingIndex);
      // 241135 - 187671 = 53464
      const expectedObligation = BigInt("53205");
      expect(calculateNetObligation(fixedPayment, floatingPayment)).to.equal(expectedObligation);
    });
  });

  describe("swap interest rate", function () {
    it("should calculate swap interest rate", function () {
      const swapRate = calculateSwapInterestRate(BASE_SWAP_RATE, DYNAMIC_POOL_FEE_INITIAL, FEE_SPREAD);

      // 0.0678 + 0.01912060586 + 0.001 =  0.08792060586
      // 67800 + 19120 + 1000 = 87920
      const expectedSwapRate = BigInt("87920");
      expect(swapRate).to.equal(expectedSwapRate);
    });
  });
});
