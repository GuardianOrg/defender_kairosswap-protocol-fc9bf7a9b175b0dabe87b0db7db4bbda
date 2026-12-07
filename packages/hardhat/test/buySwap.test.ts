// import { expect } from "chai";
// import { describe, it, beforeEach } from "node:test";
// import { buySwap, swapPositions } from "./buySwap";
// import { marketPositions, supplyCollateral } from "./supplyCollateral";
// import { Market, MarketRole, marketIds, BuyerPosition, LpPosition } from "./Types";

// const SCALE_18 = BigInt(1e18);

// // Helper function to stringify BigInt values in JSON
// function replaceBigIntWithString(key: any, value: any) {
//   if (typeof value === "bigint") {
//     return value.toString();
//   }
//   return value;
// }

// describe("buySwap", () => {
//   // Test data
//   const testMarket: Market = {
//     priceOracle: "0xPriceOracle",
//     id: "abc123",
//     collateralToken: "USD",
//     cumulativeFixedIndex: BigInt("1") * SCALE_18,
//     cumulativeFloatingIndex: BigInt("1") * SCALE_18,
//     lastUpdate: 0n,
//     totalNotionalAmount: 0n,
//     availableLiquidity: BigInt("0"), // Ensure market has liquidity
//     referenceRateOracle: "0xReferenceOracle",
//     forwardCurveOracle: "0xForwardOracle",
//     discountCurveOracle: "0xDiscountOracle",
//     paymentToken: "0xPaymentToken",
//     leverageMultiplier: 9900n,
//     swapTerm: 2592000n, // 30 days
//     rateType: 0, // Floating to fixed
//     feeSpread: 5000n, // 0.5%
//     paymentTokenPool: 0n,
//     totalPaymentsMade: 0n,
//     cumulativePaymentPerShare: 0n,
//     cumulativePaymentHistory: [],
//     paymentIndex: 0n,
//     baseSwapRateOracle: 0n,
//     cumulativeLpObligationPerShare: 0n,
//     cumulativeLpObligationHistory: [],
//     lpObligationIndex: 0n,
//     totalLpShares: 0n,
//   };

//   const buyerAddress = "0xBuyerAddress";
//   const lpAddress = "0xLpAddress";
//   const buyerCollateral = 10000000n;
//   const lpCollateral = 150000000n;
//   const notionalAmount = 500n; // Amount to swap

//   // Reset state before each test
//   beforeEach(() => {
//     // Reset the market positions and swap positions
//     (global as any).marketPositions = {};
//     (global as any).swapPositions = {};

//     // Add the market ID to marketIds for validation
//     (marketIds as any)[testMarket.id] = testMarket.id;

//     // Set up initial positions
//     supplyCollateral(testMarket, buyerCollateral, buyerAddress, MarketRole.Buyer);
//     supplyCollateral(testMarket, lpCollateral, lpAddress, MarketRole.LP);
//   });

//   it("should create swap positions for both buyer and LP", () => {
//     // Act
//     buySwap(testMarket, notionalAmount, buyerAddress);

//     // Log state after
//     console.log("After buySwap:");
//     console.log(
//       "Buyer market position:",
//       JSON.stringify(marketPositions[testMarket.id][buyerAddress], replaceBigIntWithString, 2),
//     );
//     console.log(
//       "LP market position:",
//       JSON.stringify(marketPositions[testMarket.id][lpAddress], replaceBigIntWithString, 2),
//     );
//     console.log(
//       "Buyer swap position:",
//       JSON.stringify(swapPositions[testMarket.id][buyerAddress], replaceBigIntWithString, 2),
//     );
//     console.log(
//       "LP swap position:",
//       JSON.stringify(swapPositions[testMarket.id][lpAddress], replaceBigIntWithString, 2),
//     );
//     console.log("Market Data:", JSON.stringify(testMarket, replaceBigIntWithString, 2));

//     // Assert
//     // 1. Verify buyer swap position was created
//     expect(swapPositions[testMarket.id][buyerAddress]).to.not.equal(undefined);

//     // 2. Verify LP swap position was created
//     expect(swapPositions[testMarket.id][lpAddress]).to.not.equal(undefined);

//     // 3. Verify notional amounts match
//     expect(swapPositions[testMarket.id][buyerAddress].notionalAmount).to.equal(notionalAmount);
//     expect(swapPositions[testMarket.id][lpAddress].notionalAmount).to.equal(notionalAmount);

//     // 4. Verify rate types are opposite
//     expect(swapPositions[testMarket.id][buyerAddress].rateType).to.equal(testMarket.rateType);
//     expect(swapPositions[testMarket.id][lpAddress].rateType).to.equal(testMarket.rateType === 0 ? 1 : 0);

//     // 5. Verify collateral was moved from position to swap
//     expect(
//       (marketPositions[testMarket.id][buyerAddress][MarketRole.Buyer] as BuyerPosition).collateralBalance,
//     ).to.be.lessThan(buyerCollateral);
//     expect((marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition).collateralBalance).to.be.lessThan(
//       lpCollateral,
//     );
//   });

//   it("should update market state correctly", () => {
//     // Get initial state
//     const initialAvailableLiquidity = testMarket.availableLiquidity;
//     const initialTotalNotional = testMarket.totalNotionalAmount;

//     // Act
//     buySwap(testMarket, notionalAmount, buyerAddress);

//     // Assert
//     expect(testMarket.availableLiquidity).to.equal(initialAvailableLiquidity - notionalAmount);
//     expect(testMarket.totalNotionalAmount).to.equal(initialTotalNotional + notionalAmount);
//   });

//   //   it("should increment swapsActive counter for both positions", () => {
//   //     // (marketPositions[testMarket.id][buyerAddress][MarketRole.Buyer] as BuyerPosition).swapsActive = 0n;
//   //     // (marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition).swapsActive = 0n;
//   //     // Get initial state
//   //     // const initialBuyerSwapsActive = (marketPositions[testMarket.id][buyerAddress][MarketRole.Buyer] as BuyerPosition)
//   //     //   .swapsActive;
//   //     // const initialLpSwapsActive = (marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition).swapsActive;

//   //     // Act
//   //     buySwap(testMarket, notionalAmount, buyerAddress);

//   //     // Assert
//   //     // expect((marketPositions[testMarket.id][buyerAddress][MarketRole.Buyer] as BuyerPosition).swapsActive).to.equal(1n);
//   //     // expect((marketPositions[testMarket.id][lpAddress][MarketRole.LP] as LpPosition).swapsActive).to.equal(1n);
//   //   });

//   it("should throw an error if market doesn't exist", () => {
//     // Arrange
//     const invalidMarket = { ...testMarket, id: "nonexistent" };

//     // Act & Assert
//     expect(() => buySwap(invalidMarket, notionalAmount, buyerAddress)).to.throw("Market not created");
//   });

//   it("should throw an error if notional amount is zero or negative", () => {
//     // Act & Assert for zero
//     expect(() => buySwap(testMarket, 0n, buyerAddress)).to.throw("Zero assets");

//     // Act & Assert for negative
//     expect(() => buySwap(testMarket, -10n, buyerAddress)).to.throw("Zero assets");
//   });

//   it("should throw an error if market has insufficient liquidity", () => {
//     // Arrange
//     const largeNotional = testMarket.availableLiquidity + 1n;

//     // Act & Assert
//     expect(() => buySwap(testMarket, largeNotional, buyerAddress)).to.throw("Insufficient liquidity");
//   });

//   it("should throw an error if buyer position doesn't exist", () => {
//     // Arrange
//     const nonBuyerAddress = "0xNonBuyerAddress";

//     // Act & Assert
//     expect(() => buySwap(testMarket, notionalAmount, nonBuyerAddress)).to.throw("No buyer position found");
//   });
// });
