import { expect } from "chai";
import { describe, it } from "node:test";
import { updateRateIndex } from "./accrueSwapPayments";
import { buySwap } from "./buySwap";
import { supplyCollateral } from "./supplyCollateral";
import { supplyPayment, calculateUserObligation, makePayment } from "./supplyPayment";
import {
  Market,
  MarketRole,
  marketIds,
  BuyerPosition,
  LpPosition,
  marketPositions,
  userSwaps,
  swapPositions,
} from "./Types";
import { calculateAvailableLiquidity, calculateMarketType0FixedPayment } from "./SwapFormulas";
import { withdrawPayment } from "./withdrawPayment";
import { withdrawCollateral } from "./withdrawCollateral";
import { calculateCollateralReleaseShare, claimCollateralRelease } from "./lpClaimCollateral";

// Helper function to stringify BigInt values in JSON
function replaceBigIntWithString(key: any, value: any) {
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

// Helper function to log state
function logState(testMarket: Market, buyerAddress: string, lpAddress: string, step: string) {
  console.log(`\n----- AFTER ${step} -----`);

  console.log(
    "Buyer position:",
    JSON.stringify(marketPositions[testMarket.id][buyerAddress], replaceBigIntWithString, 2),
  );
  console.log("LP position:", JSON.stringify(marketPositions[testMarket.id][lpAddress], replaceBigIntWithString, 2));

  // ADD THIS DEBUG SECTION:
  console.log("=== DEBUG: userSwaps structure ===");
  console.log("userSwaps keys:", Object.keys(userSwaps));
  console.log("userSwaps[testMarket.id]:", userSwaps[testMarket.id]);
  console.log("userSwaps[testMarket.id]?.[buyerAddress]:", userSwaps[testMarket.id]?.[buyerAddress]);
  console.log("swapPositions keys:", Object.keys(swapPositions));
  console.log("=== END DEBUG ===");

  const buyerSwapIds = userSwaps[testMarket.id]?.[buyerAddress] || [];
  const lpSwapIds = userSwaps[testMarket.id]?.[lpAddress] || [];

  if (buyerSwapIds.length > 0) {
    console.log("Buyer swap positions:");
    buyerSwapIds.forEach((swapId, index) => {
      console.log(
        `  Swap ${index + 1} (${swapId}):`,
        JSON.stringify(swapPositions[swapId], replaceBigIntWithString, 2),
      );
    });
  }

  if (lpSwapIds.length > 0) {
    console.log("LP swap positions:");
    lpSwapIds.forEach((swapId, index) => {
      console.log(
        `  Swap ${index + 1} (${swapId}):`,
        JSON.stringify(swapPositions[swapId], replaceBigIntWithString, 2),
      );
    });
  }

  console.log(
    "Market state:",
    JSON.stringify(
      {
        availableLiquidity: testMarket.availableLiquidity.toString(),
        totalNotionalAmount: testMarket.totalNotionalAmount.toString(),
        paymentTokenPool: testMarket.paymentTokenPool.toString(),
        cumulativeFixedIndex: testMarket.cumulativeFixedIndex.toString(),
        cumulativeFloatingIndex: testMarket.cumulativeFloatingIndex.toString(),
        cumulativePaymentPerShare: testMarket.cumulativePaymentPerShare.toString(),
        cumulativeLpObligationPerShare: testMarket.cumulativeLpObligationPerShare.toString(),
        totalPoolCollateralLocked: testMarket.totalPoolCollateralLocked.toString(),
      },
      null,
      2,
    ),
  );
}

describe("Complete Swap Lifecycle", () => {
  // Constants for test
  const SCALE_18 = BigInt(1e18);
  const SCALE_6 = BigInt(1e6); // For USD-like stablecoins
  const ONE_DAY_IN_SECONDS = BigInt(86400); // 1 day in seconds
  const BASE_RATE = BigInt(67800); // Setting the base rate to 67800 basis points

  // Test participants
  const buyerAddress = "0xBuyerAddress";
  const lpAddress = "0xLpAddress";

  // Test values (scaled by 10^6 for stablecoin precision)
  const buyerCollateral = BigInt(10000) * SCALE_6; // 10,000 USD
  const lpCollateral = BigInt(100000) * SCALE_6; // 100,000 USD
  const notionalAmount = BigInt(50) * SCALE_6; // 50 USD notional
  const paymentAmount = BigInt(5) * SCALE_6; // 5 USD payment

  // Test market setup with 1-day term for faster testing
  const testMarket: Market = {
    priceOracle: "0xPriceOracle",
    id: "testSwapMarket",
    collateralToken: "USD",
    paymentToken: "USD", // Using same token for simplicity
    cumulativeFixedIndex: BigInt(1) * SCALE_18,
    cumulativeFloatingIndex: BigInt(1) * SCALE_18,
    lastUpdate: BigInt(Math.floor(Date.now() / 1000)), // Current time
    totalNotionalAmount: BigInt(0),
    availableLiquidity: BigInt(0), // Will be set by LP collateral supply
    referenceRateOracle: "0xReferenceOracle",
    forwardCurveOracle: "0xForwardOracle",
    discountCurveOracle: "0xDiscountOracle",
    leverageMultiplier: BigInt(9900), // 99%
    swapTerm: ONE_DAY_IN_SECONDS, // 1 day swap term for test
    rateType: 0, // Type 0: LP Sells Fixed, Buyer Pays Fixed
    feeSpread: BigInt(5000), // 0.5% as basis points
    paymentTokenPool: BigInt(0),
    cumulativePaymentPerShare: BigInt(0),
    cumulativePaymentHistory: [],
    paymentIndex: BigInt(0),
    baseSwapRateOracle: BASE_RATE,
    cumulativeLpObligationPerShare: BigInt(0),
    cumulativeLpObligationHistory: [],
    lpObligationIndex: BigInt(0),
    totalLpShares: BigInt(0),
    cumulativeReleasableCollateralPerShare: BigInt(0),
    cumulativeCollateralReleaseHistory: [],
    collateralReleaseIndex: BigInt(0),
    totalPoolCollateralLocked: BigInt(0),
  };

  it("should execute a complete swap lifecycle", () => {
    console.log("===== STARTING SWAP LIFECYCLE TEST =====");

    // STEP 1: Register market
    marketIds[testMarket.id] = testMarket.id;
    console.log("Market registered with ID:", testMarket.id);

    // STEP 2: LP supplies collateral and liquidity
    supplyCollateral(testMarket, marketPositions, lpCollateral, lpAddress, MarketRole.LP);
    logState(testMarket, buyerAddress, lpAddress, "LP SUPPLYING COLLATERAL");
    // Verify LP collateral is reflected in market liquidity
    expect(testMarket.availableLiquidity).to.equal(5329646017699);
    expect((marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition).collateralBalance).to.equal(
      lpCollateral,
    );

    // STEP 3: Buyer supplies collateral
    supplyCollateral(testMarket, marketPositions, buyerCollateral, buyerAddress, MarketRole.Buyer);
    logState(testMarket, buyerAddress, lpAddress, "BUYER SUPPLYING COLLATERAL");

    // Verify buyer collateral is in position
    expect(
      (marketPositions[testMarket.id][buyerAddress][MarketRole.Buyer] as BuyerPosition).collateralBalance,
    ).to.equal(buyerCollateral);

    // STEP 4: Buyer purchases swap
    // Initialize market state with LP shares to avoid division by zero

    // Create a position share for the LP
    if (!marketPositions[testMarket.id][lpAddress][MarketRole.LP]) {
      marketPositions[testMarket.id][lpAddress][MarketRole.LP] = new LpPosition();
    }
    const lpPos = marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition;
    if (!lpPos.marketShares) lpPos.marketShares = {};

    // Calculate how much liquidity the LP's collateral should provide
    const lpAvailableLiquidity = calculateAvailableLiquidity(
      lpCollateral,
      testMarket.baseSwapRateOracle,
      testMarket.swapTerm,
      testMarket.leverageMultiplier,
    );

    // Set the market's availableLiquidity based on the calculation
    testMarket.availableLiquidity = lpAvailableLiquidity;

    // Now buy the swap
    buySwap(testMarket, notionalAmount, buyerAddress);
    logState(testMarket, buyerAddress, lpAddress, "BUYER PURCHASING SWAP");

    // ADD DEBUG LOGS HERE (before the assertions):
    console.log("=== DEBUG: Checking LP shares after buySwap ===");
    console.log(
      "LP market shares:",
      (marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition).marketShares,
    );
    console.log("Total LP shares:", testMarket.totalLpShares.toString());
    console.log("Notional amount:", notionalAmount.toString());
    console.log("=== END DEBUG ===");

    // Verify swap positions are created
    const buyerSwapIds = userSwaps[testMarket.id]?.[buyerAddress] || [];
    expect(buyerSwapIds.length).to.be.greaterThan(0);
    expect(swapPositions[buyerSwapIds[0]]).to.not.equal(undefined);
    expect(swapPositions[buyerSwapIds[0]].notionalAmount).to.equal(notionalAmount);
    expect(swapPositions[buyerSwapIds[0]].notionalAmount).to.equal(notionalAmount);
    expect(testMarket.totalNotionalAmount).to.equal(notionalAmount);

    // Verify available liquidity is correctly calculated and reduced
    expect(testMarket.availableLiquidity).to.equal(lpAvailableLiquidity - notionalAmount);

    // STEP 5: Fast-forward time to make the swap expire
    // Mock the Date.now() to simulate time passing
    const originalDateNow = Date.now;
    const currentTime = Math.floor(Date.now() / 1000);
    const futureTime = currentTime + Number(ONE_DAY_IN_SECONDS) + 60; // 1 day + 60 seconds

    // Mock Date.now to return future time
    global.Date.now = () => futureTime * 1000; // Convert to milliseconds

    console.log(`\nTime fast-forwarded by ${ONE_DAY_IN_SECONDS.toString()} seconds (1 day)`);

    // STEP 6: Accrue swap payments to update obligations
    console.log("Accruing swap payments, start Fixed index:", testMarket.cumulativeFixedIndex.toString());
    console.log("Accruing swap payments, start Floating index:", testMarket.cumulativeFloatingIndex.toString());
    updateRateIndex(testMarket);
    console.log("Accruing swap payments, end Fixed index:", testMarket.cumulativeFixedIndex.toString());
    console.log("Accruing swap payments, end Floating index:", testMarket.cumulativeFloatingIndex.toString());
    logState(testMarket, buyerAddress, lpAddress, "SWAP EXPIRY AND PAYMENT ACCRUAL");

    // Verify indices have advanced
    expect(testMarket.cumulativeFixedIndex).to.be.gt(SCALE_18);
    expect(testMarket.cumulativeFloatingIndex).to.be.gt(SCALE_18);

    // STEP 7: Initialize payment token balances for users
    // This is usually done by the system when a user first interacts with payments
    marketPositions[testMarket.id][buyerAddress].paymentTokenBalance ??= 0n;
    marketPositions[testMarket.id][lpAddress].paymentTokenBalance ??= 0n;

    const fixePaymentOther = calculateMarketType0FixedPayment(notionalAmount, BigInt("82800"), ONE_DAY_IN_SECONDS);
    console.log("Buyer oblig inputs:", notionalAmount, BigInt("82800"), ONE_DAY_IN_SECONDS);
    // Calculate buyer's obligation
    const buyerObligation = calculateUserObligation(testMarket, buyerAddress, true);
    console.log("Buyer obligation calculated:", buyerObligation.toString(), fixePaymentOther);

    // Calculate LP's obligation
    const lpObligation = calculateUserObligation(testMarket, lpAddress, true);
    console.log("LP obligation calculated:", lpObligation.toString());

    // Log swap states to see if obligations were updated
    console.log(
      "LP position after obligation calculation:",
      JSON.stringify(marketPositions[testMarket.id][lpAddress][MarketRole.LP], replaceBigIntWithString, 2),
    );

    try {
      withdrawPayment(testMarket, buyerAddress, BigInt(0), true);
      console.log("ERROR: Withdrawal succeeded when it should have failed");
      expect(false).to.equal(true, "Withdrawal should have failed");
    } catch (err) {
      const error = err as Error;
      console.log("Expected error correctly thrown:");
      expect(error.message).to.include("Cannot withdraw with unpaid obligations");
    }

    // STEP 8: Buyer supplies payment and settles obligation
    supplyPayment(testMarket, paymentAmount, buyerAddress);
    logState(testMarket, buyerAddress, lpAddress, "BUYER PAYMENT SUPPLY");

    // Verify payment has been added to pool
    expect(testMarket.paymentTokenPool).to.equal(paymentAmount);

    // Now make the payment (settle obligation)
    const buyerPaymentResult = makePayment(testMarket, buyerAddress);

    // ADD THIS DEBUG SECTION:
    console.log("=== DEBUG: Payment Settlement ===");
    console.log("buyerObligation (calculated earlier):", buyerObligation.toString());
    console.log("paymentAmount supplied:", paymentAmount.toString());
    console.log("buyerPaymentResult.obligationBefore:", buyerPaymentResult.obligationBefore.toString());
    console.log("buyerPaymentResult.obligationAfter:", buyerPaymentResult.obligationAfter.toString());
    console.log("buyerPaymentResult.amountSettled:", buyerPaymentResult.amountSettled.toString());

    // Check user's payment balance
    const userPaymentBalance = marketPositions[testMarket.id][buyerAddress].paymentTokenBalance;
    console.log("User payment balance after settlement:", userPaymentBalance?.toString());

    // Check individual swap obligations
    const buyerSwapIds2 = userSwaps[testMarket.id]?.[buyerAddress] || [];
    buyerSwapIds2.forEach((swapId, index) => {
      const swap = swapPositions[swapId];
      console.log(`Swap ${index + 1} (${swapId}) - duePaymentObligation:`, swap?.duePaymentObligation?.toString());
    });
    console.log("=== END DEBUG ===");

    logState(testMarket, buyerAddress, lpAddress, "BUYER PAYMENT SETTLEMENT");

    // Verify buyer obligation has been settled
    expect(buyerPaymentResult.obligationAfter).to.equal(0n);
    expect(buyerPaymentResult.amountSettled).to.equal(buyerObligation);
    const withdrawnAmount = withdrawPayment(testMarket, buyerAddress, BigInt(0), true);
    const withdrawnCollateral = withdrawCollateral(testMarket, buyerAddress, BigInt(0), true, 1);

    expect(withdrawnAmount).to.equal(4988658n);
    expect(withdrawnCollateral).to.equal(10000000000n);

    // STEP 9: LP supplies payment and settles obligation
    supplyPayment(testMarket, paymentAmount, lpAddress);
    logState(testMarket, buyerAddress, lpAddress, "LP PAYMENT SUPPLY");

    // Verify additional payment has been added to pool
    expect(testMarket.paymentTokenPool).to.equal(paymentAmount + paymentAmount - withdrawnAmount);

    console.log("Lp about to make payment");
    // Now make the payment (settle obligation)
    const lpPaymentResult = makePayment(testMarket, lpAddress);
    const lpWithdrawnCollateral = withdrawCollateral(testMarket, lpAddress, BigInt(50000000000), false, 0);
    expect(lpWithdrawnCollateral).to.equal(50000000000n);
    expect(testMarket.availableLiquidity).to.equal(2664773008850n);

    logState(testMarket, buyerAddress, lpAddress, "LP PAYMENT SETTLEMENT");

    // Verify LP obligation has been settled
    expect(lpPaymentResult.obligationAfter).to.equal(0n);
    expect(lpPaymentResult.amountSettled).to.equal(lpObligation);

    // STEP 10: Check for collateral release
    // Collateral release should have happened during the makePayment calls
    expect(buyerPaymentResult.collateralReleased).to.be.greaterThan(0n);
    // expect(lpPaymentResult.collateralReleased).to.be.greaterThan(0n);
    expect(buyerPaymentResult.collateralReleased).to.be.equal(1145703n);
    // expect(lpPaymentResult.collateralReleased).to.be.equal(938148n);

    // Log the final settlement information
    console.log("Buyer payment result:", JSON.stringify(buyerPaymentResult, replaceBigIntWithString, 2));
    console.log("LP payment result:", JSON.stringify(lpPaymentResult, replaceBigIntWithString, 2));

    // After LP payment settlement, add:
    console.log("Testing LP collateral release...");

    const lpPosition = marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition;
    const shareAmount = lpPosition.marketShares[testMarket.id] || 0n;
    const lastClaimedIndex = lpPosition.lastClaimedCollateralIndex?.[testMarket.id] || 0n;

    console.log("=== Manual Calculation Debug ===");
    console.log("shareAmount:", shareAmount.toString());
    console.log("lastClaimedIndex:", lastClaimedIndex.toString());
    console.log(
      "market.cumulativeReleasableCollateralPerShare:",
      testMarket.cumulativeReleasableCollateralPerShare.toString(),
    );

    // Test the calculation function directly
    const calculatedShare = calculateCollateralReleaseShare(testMarket, shareAmount, lastClaimedIndex);
    console.log("calculatedShare:", calculatedShare.toString());

    // LP should be able to claim released collateral
    const lpClaimedCollateral = claimCollateralRelease(testMarket, lpAddress);
    console.log("LP claimed collateral tk:", lpClaimedCollateral.toString());

    // Verify LP got their collateral back
    expect(lpClaimedCollateral).to.be.greaterThan(0n);

    logState(testMarket, buyerAddress, lpAddress, "FINAL SETTLEMENT");

    // Restore original Date.now
    global.Date.now = originalDateNow;

    console.log("===== SWAP LIFECYCLE TEST COMPLETED =====");
  });
});
