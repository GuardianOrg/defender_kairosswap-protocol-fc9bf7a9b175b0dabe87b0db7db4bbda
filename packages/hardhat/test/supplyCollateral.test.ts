// import { expect } from "chai";
// import { describe, it, beforeEach } from "node:test";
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

// describe("supplyCollateral", () => {
//   // Test data with explicit type annotation that matches your Market interface
//   const testMarket: Market = {
//     priceOracle: "0xPriceOracle",
//     id: "abc123",
//     collateralToken: "USD",
//     cumulativeFixedIndex: BigInt("1") * SCALE_18,
//     cumulativeFloatingIndex: BigInt("1") * SCALE_18,
//     lastUpdate: 0n,
//     totalNotionalAmount: 0n,
//     availableLiquidity: 0n,
//     referenceRateOracle: "0xReferenceOracle",
//     forwardCurveOracle: "0xForwardOracle",
//     discountCurveOracle: "0xDiscountOracle",
//     paymentToken: "0xPaymentToken",
//     leverageMultiplier: 9900n,
//     swapTerm: 86400n,
//     rateType: 0,
//     paymentTokenPool: 0n,
//     feeSpread: 1000n,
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

//   const userAddress = "0xUserAddress";
//   const collateralAmount = 10n;

//   // Reset state before each test
//   beforeEach(() => {
//     // Reset the marketPositions object
//     (global as any).marketPositions = {};

//     // Add the market ID to marketIds for validation
//     (marketIds as any)[testMarket.id] = testMarket.id;
//   });

//   it("should create a Buyer position correctly", () => {
//     // Arrange
//     const role = MarketRole.Buyer;

//     // Log state before
//     console.log("Before supplyCollateral:");
//     console.log("marketPositions:", JSON.stringify(marketPositions, replaceBigIntWithString, 2));

//     // Act
//     supplyCollateral(testMarket, collateralAmount, userAddress, role);

//     // Log state after
//     console.log("After supplyCollateral:");
//     console.log("Market ID:", testMarket.id);
//     console.log("User Address:", userAddress);
//     console.log(
//       "User Positions:",
//       JSON.stringify(marketPositions[testMarket.id][userAddress], replaceBigIntWithString, 2),
//     );

//     // Assert - check that the position exists and is the right type
//     expect(marketPositions[testMarket.id][userAddress]).to.not.equal(undefined);
//     expect(marketPositions[testMarket.id][userAddress][role]).to.not.equal(undefined);
//     expect(marketPositions[testMarket.id][userAddress][role] instanceof BuyerPosition).to.equal(true);
//     expect((marketPositions[testMarket.id][userAddress][role] as BuyerPosition).collateralBalance).to.equal(
//       collateralAmount,
//     );
//   });

//   it("should update an existing Buyer position correctly", () => {
//     // Arrange
//     const initialBalance = 10n;
//     const additionalCollateral = 10n;
//     const role = MarketRole.Buyer;

//     // Create an initial position
//     if (!marketPositions[testMarket.id]) {
//       marketPositions[testMarket.id] = {};
//     }

//     if (!marketPositions[testMarket.id][userAddress]) {
//       marketPositions[testMarket.id][userAddress] = {};
//     }

//     // Create buyer position
//     marketPositions[testMarket.id][userAddress][role] = new BuyerPosition(initialBalance);

//     // Log state before
//     console.log("Before supplyCollateral (with existing position):");
//     console.log("Market ID:", testMarket.id);
//     console.log("User Address:", userAddress);
//     console.log(
//       "Initial Position:",
//       JSON.stringify(marketPositions[testMarket.id][userAddress][role], replaceBigIntWithString, 2),
//     );

//     // Act
//     supplyCollateral(testMarket, additionalCollateral, userAddress, role);

//     // Log state after
//     console.log("After supplyCollateral (with existing position):");
//     console.log(
//       "Updated Position:",
//       JSON.stringify(marketPositions[testMarket.id][userAddress][role], replaceBigIntWithString, 2),
//     );

//     // Assert - check that position is updated correctly and is still the right type
//     expect(marketPositions[testMarket.id][userAddress][role]).to.not.equal(undefined);
//     expect(marketPositions[testMarket.id][userAddress][role] instanceof BuyerPosition).to.equal(true);
//     expect((marketPositions[testMarket.id][userAddress][role] as BuyerPosition).collateralBalance).to.equal(
//       initialBalance + additionalCollateral,
//     );
//   });

//   it("should allow a user to have both Buyer and LP positions", () => {
//     // Arrange
//     console.log("\n--- TEST: should allow a user to have both Buyer and LP positions ---");
//     const initialBuyerBalance = 10n;
//     const lpCollateralAmount = 15n;
//     const buyerRole = MarketRole.Buyer;
//     const lpRole = MarketRole.LP;

//     console.log("Setting up initial Buyer position with:");
//     console.log("- Initial Balance:", initialBuyerBalance.toString());
//     console.log("- Role:", buyerRole, `(${MarketRole[buyerRole]})`);

//     // Create an initial position as a Buyer
//     if (!marketPositions[testMarket.id]) {
//       marketPositions[testMarket.id] = {};
//     }

//     if (!marketPositions[testMarket.id][userAddress]) {
//       marketPositions[testMarket.id][userAddress] = {};
//     }

//     // Create buyer position
//     marketPositions[testMarket.id][userAddress][buyerRole] = new BuyerPosition(initialBuyerBalance);

//     // Log state before
//     console.log("\nBefore supplyCollateral as LP:");
//     console.log(
//       "Buyer Position:",
//       JSON.stringify(marketPositions[testMarket.id][userAddress][buyerRole], replaceBigIntWithString, 2),
//     );
//     console.log("LP Position: Not yet created");

//     // Act
//     console.log("\nCalling supplyCollateral with:");
//     console.log("- Market ID:", testMarket.id);
//     console.log("- LP Collateral Amount:", lpCollateralAmount.toString());
//     console.log("- User Address:", userAddress);
//     console.log("- Role:", lpRole, `(${MarketRole[lpRole]})`);

//     supplyCollateral(testMarket, lpCollateralAmount, userAddress, lpRole);

//     // Log state after
//     console.log("\nAfter supplyCollateral as LP:");

//     // Check if both positions exist
//     if (marketPositions[testMarket.id][userAddress][buyerRole]) {
//       console.log(
//         "Buyer Position:",
//         JSON.stringify(marketPositions[testMarket.id][userAddress][buyerRole], replaceBigIntWithString, 2),
//       );
//     } else {
//       console.log("Buyer Position: No longer exists!");
//     }

//     if (marketPositions[testMarket.id][userAddress][lpRole]) {
//       console.log(
//         "LP Position:",
//         JSON.stringify(marketPositions[testMarket.id][userAddress][lpRole], replaceBigIntWithString, 2),
//       );
//     } else {
//       console.log("LP Position: Not created!");
//     }

//     // Assert - verify both positions exist with correct balances
//     // Check that the Buyer position exists and is the right type
//     expect(marketPositions[testMarket.id][userAddress][buyerRole]).to.not.equal(undefined);
//     expect(marketPositions[testMarket.id][userAddress][buyerRole] instanceof BuyerPosition).to.equal(true);
//     expect((marketPositions[testMarket.id][userAddress][buyerRole] as BuyerPosition).collateralBalance).to.equal(
//       initialBuyerBalance,
//     );

//     // Check that the LP position exists and is the right type
//     expect(marketPositions[testMarket.id][userAddress][lpRole]).to.not.equal(undefined);
//     expect(marketPositions[testMarket.id][userAddress][lpRole] instanceof LpPosition).to.equal(true);
//     expect((marketPositions[testMarket.id][userAddress][lpRole] as LpPosition).collateralBalance).to.equal(
//       lpCollateralAmount,
//     );
//     expect(marketIds.availableLiquidity).to.equal(lpCollateralAmount);
//   });

//   it("should throw an error if the market does not exist", () => {
//     // Arrange
//     const invalidMarket = { ...testMarket, id: "nonexistent" };

//     // Act & Assert
//     expect(() => supplyCollateral(invalidMarket, collateralAmount, userAddress, 0)).to.throw("Market not created");
//   });

//   it("should throw an error if collateral amount is zero or negative", () => {
//     // Act & Assert for zero
//     expect(() => supplyCollateral(testMarket, 0n, userAddress, 0)).to.throw("Zero assets");

//     // Act & Assert for negative
//     expect(() => supplyCollateral(testMarket, -100n, userAddress, 0)).to.throw("Zero assets");
//   });
// });
