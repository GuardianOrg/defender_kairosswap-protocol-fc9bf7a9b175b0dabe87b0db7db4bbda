// import { ethers } from "hardhat";
// import { expect } from "chai";
// import { SwapCore } from "../../typechain-types/contracts/SwapCore";
// import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
// import { parseUnits } from "ethers";
// import { network } from "hardhat";
// import assert from "assert";

// process.env.HARDHAT_NETWORK = "hardhat";

// describe("Swap Lifecycle (End-to-End)", function () {
//   let swapCore: SwapCore;
//   let weth: MockERC20;
//   let usdc: MockERC20;
//   let marketId: string;
//   let owner: any;
//   let wallet1: any;
//   let wallet2: any;
//   let baseSwapRateOracle: any;
//   let SwapFormulasLib: any;

//   before(async function () {
//     const signers = await ethers.getSigners();
//     owner = signers[0];
//     wallet1 = signers[1];
//     wallet2 = signers[2];
//   });

//   beforeEach(async function () {
//     // Deploy mock tokens
//     const WETH = await ethers.getContractFactory("MockERC20");
//     weth = await WETH.deploy("Wrapped Ether", "WETH", 18);
//     await weth.waitForDeployment();
//     const USDC = await ethers.getContractFactory("MockERC20");
//     usdc = await USDC.deploy("USD Coin", "USDC", 6);
//     await usdc.waitForDeployment();

//     // Deploy mock oracles
//     const MockOracle = await ethers.getContractFactory("MockOracle");
//     const collateralPriceOracle = await MockOracle.deploy();
//     const referenceRateOracle = await MockOracle.deploy();
//     const forwardCurveOracle = await MockOracle.deploy();
//     const discountCurveOracle = await MockOracle.deploy();
//     baseSwapRateOracle = await MockOracle.deploy();
//     await collateralPriceOracle.setValue(parseUnits("1", 18)); // $1 with 8 decimals (Chainlink format) // 3000 USD/ETH in 18 decimals
//     await baseSwapRateOracle.setRate(500); // 5% in bps
//     await referenceRateOracle.setRate(500);

//     // Deploy SwapFormulas library first
//     SwapFormulasLib = await ethers.deployContract("SwapFormulas");
//     await SwapFormulasLib.waitForDeployment();

//     // Deploy Utils library
//     const UtilsLib = await ethers.deployContract("Utils", {
//       libraries: {
//         SwapFormulas: await SwapFormulasLib.target,
//       },
//     });
//     await UtilsLib.waitForDeployment();

//     // Deploy SwapCore with linked libraries
//     const SwapCoreFactory = await ethers.getContractFactory("SwapCore", {
//       libraries: {
//         SwapFormulas: await SwapFormulasLib.target,
//         Utils: await UtilsLib.target,
//       },
//     });
//     swapCore = await SwapCoreFactory.deploy(await weth.target);
//     await swapCore.waitForDeployment();

//     // Create a market (match SwapCore.test.ts params)
//     const leverageMultiplier = 9500;
//     const swapTerm = 86400;
//     const paymentTerm = 43200;
//     const rateType = 0;
//     const feeSpreadBps = 5;
//     const tx = await swapCore.createMarket(
//       collateralPriceOracle.target,
//       referenceRateOracle.target,
//       forwardCurveOracle.target,
//       discountCurveOracle.target,
//       baseSwapRateOracle.target,
//       weth.target,
//       leverageMultiplier,
//       swapTerm,
//       paymentTerm,
//       rateType,
//       feeSpreadBps,
//     );
//     const receipt = await tx.wait();
//     if (!receipt) throw new Error("No transaction receipt");
//     const iface = swapCore.interface;
//     for (const log of receipt.logs) {
//       try {
//         const parsed = iface.parseLog(log);
//         if (parsed && parsed.name === "MarketCreated") {
//           marketId = parsed.args.marketId;
//           break;
//         }
//       } catch {}
//     }
//     if (!marketId) throw new Error("MarketCreated event not found");

//     // Fund wallets with WETH and USDC (from owner)
//     const ethAmount = parseUnits("200", 18);
//     await weth.connect(owner).mint(wallet1.address, ethAmount);
//     await weth.connect(owner).mint(wallet2.address, ethAmount);
//     await usdc.connect(owner).mint(wallet1.address, parseUnits("10000", 6));
//     await usdc.connect(owner).mint(wallet2.address, parseUnits("10000", 6));
//     await weth.connect(wallet1).approve(await swapCore.target, ethAmount);
//     await weth.connect(wallet2).approve(await swapCore.target, ethAmount);
//     await usdc.connect(wallet1).approve(await swapCore.target, parseUnits("10000", 6));
//     await usdc.connect(wallet2).approve(await swapCore.target, parseUnits("10000", 6));
//   });

//   it("should execute a complete swap lifecycle", async function () {
//     // --- STEP 1: LP supplies collateral ---
//     const lpCollateral = parseUnits("100", 18); // 100 WETH
//     await swapCore.connect(wallet1).supplyCollateral(marketId, 0, lpCollateral, await wallet1.getAddress());
//     const lpPosition = await swapCore.getPosition(marketId, wallet1.address, 0);
//     expect(lpPosition).to.equal(lpCollateral);

//     // --- STEP 2: Buyer supplies collateral ---
//     const buyerCollateral = parseUnits("10", 18); // 10 WETH
//     await swapCore.connect(wallet2).supplyCollateral(marketId, 1, buyerCollateral, await wallet2.getAddress());
//     let buyerPosition = await swapCore.getPosition(marketId, wallet2.address, 1);
//     assert.strictEqual(
//       buyerPosition.toString(),
//       buyerCollateral.toString(),
//       "Buyer collateral after supply should match supplied amount",
//     );

//     // --- STEP 3: Buyer purchases swap ---
//     const notionalAmount = parseUnits("50", 6); // 50 USDC
//     await swapCore.connect(wallet2).buySwap(marketId, notionalAmount, await wallet2.getAddress());
//     buyerPosition = await swapCore.getPosition(marketId, wallet2.address, 1);
//     assert(buyerPosition < buyerCollateral, "Buyer collateral after buySwap should be less than before");

//     // --- STEP 4: Fast-forward time to expiry ---
//     await network.provider.send("evm_increaseTime", [86400 + 60]); // 1 day + 60s
//     await network.provider.send("evm_mine");

//     // --- STEP 5: Accrue swap payments ---
//     await swapCore.updateRateIndex(marketId);

//     // --- STEP 6: Attempt withdrawal with unpaid obligations (should fail) ---
//     await expect(
//       swapCore.connect(wallet2).withdrawCollateral(marketId, parseUnits("1", 18), await wallet2.getAddress(), await wallet2.getAddress(), 0),
//     ).to.be.revertedWithCustomError(swapCore, "UnpaidObligations");
//     await expect(
//       swapCore.connect(wallet2).withdrawPaymentToken(marketId, parseUnits("1", 6), false),
//     ).to.be.revertedWithCustomError(swapCore, "UnpaidObligations");

//     // --- STEP 7: Buyer supplies payment and settles obligation ---
//     const paymentAmount = parseUnits("5", 6); // 5 USDC
//     await swapCore.connect(wallet2).supplyPaymentToken(marketId, paymentAmount);
//     const paymentBalance = await swapCore.paymentTokenBalances(marketId, wallet2.address);
//     expect(paymentBalance).to.equal(parseUnits("5", 18)); // Internal WAD
//     await swapCore.connect(wallet2).makePayment([marketId, await wallet2.getAddress(]));
//     buyerPosition = await swapCore.getPosition(marketId, wallet2.address, 1);
//     // After payment, collateral should be restored (for this test's logic)
//     assert(
//       buyerPosition >= buyerCollateral,
//       "Buyer collateral after makePayment should be at least as much as original",
//     );

//     // --- STEP 8: Withdraw payment and collateral (should succeed) ---
//     // Debug: Print buyer collateral before withdrawal
//     const buyerCollateralBeforeWithdraw = await swapCore.getPosition(marketId, wallet2.address, 1);
//     const totalBuyerCollateralBefore = await swapCore.totalBuyerCollateral(marketId);
//     assert.strictEqual(
//       buyerCollateralBeforeWithdraw.toString(),
//       totalBuyerCollateralBefore.toString(),
//       "Total buyer collateral should match position before withdrawal",
//     );
//     // Withdraw all
//     await swapCore.connect(wallet2).withdrawCollateral(marketId, ethers.MaxUint256, await wallet2.getAddress(), await wallet2.getAddress(), 0);
//     const buyerCollateralAfterWithdraw = await swapCore.getPosition(marketId, wallet2.address, 1);
//     assert.strictEqual(
//       buyerCollateralAfterWithdraw.toString(),
//       "0",
//       "Buyer collateral after withdrawal should be zero",
//     );

//     // --- STEP 9: LP supplies payment and settles obligation ---
//     // Debug: Print LP collateral before payment/withdrawal
//     const lpCollateralBefore = await swapCore.getPosition(marketId, wallet1.address, 0);
//     await swapCore.connect(wallet1).supplyPaymentToken(marketId, paymentAmount);
//     await swapCore.connect(wallet1).makePayment([marketId, await wallet1.getAddress(]));

//     // --- STEP 10: LP withdraws collateral ---
//     // Debug: Print LP collateral before withdrawal
//     // Withdraw a safe amount (50 WETH, less than or equal to available)
//     const lpWithdrawAmount = lpCollateralBefore >= parseUnits("50", 18) ? parseUnits("50", 18) : lpCollateralBefore;
//     await swapCore.connect(wallet1).withdrawCollateral(marketId, lpWithdrawAmount, await wallet1.getAddress(), await wallet1.getAddress(), 0);
//     await swapCore.getPosition(marketId, wallet1.address, 0);

//     // --- STEP 11: LP claims released collateral ---
//     const claimed = await (swapCore as any).connect(wallet1).claimLpCollateralRelease.staticCall(marketId);
//     assert(typeof claimed === "bigint" || typeof claimed === "number", "claimed should be a bigint or number");
//     assert(claimed >= 0, "claimed collateral should be >= 0");
//     await swapCore.connect(wallet1).claimLpCollateralRelease(marketId);
//   });
// });
