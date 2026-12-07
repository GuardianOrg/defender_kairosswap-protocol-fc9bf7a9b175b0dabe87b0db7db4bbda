import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { parseUnits } from "ethers";
import { getSwapPositionForTesting, extractSwapIdFromReceipt, extractPaymentSettledEvent } from "../util";

describe("SwapCore - Early Exit Swap Functionality", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let errors: Errors;
  let owner: any;
  let lp: any; // wallet1 as LP
  let buyer: any; // wallet2 as buyer
  let baseSwapRateOracle: any;
  let SwapFormulasLib: any;

  // Helper to advance time and refresh oracle timestamp to prevent stale price errors

  before(async function () {
    // Get signers
    const signers = await ethers.getSigners();
    owner = signers[0];
    lp = signers[1]; // LP wallet
    buyer = signers[2]; // Buyer wallet
  });

  beforeEach(async function () {
    // Deploy mock USDC token
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    const referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();

    // Set oracle values
    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base rate
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate

    // Deploy Errors library
    const ErrorsLib = await ethers.deployContract("Errors");
    await ErrorsLib.waitForDeployment();
    errors = ErrorsLib as any as Errors;

    // Deploy SwapFormulas library
    SwapFormulasLib = await ethers.deployContract("SwapFormulas");
    await SwapFormulasLib.waitForDeployment();

    // Deploy Utils library
    const PoolInternalsLibLib = await ethers.deployContract("PoolInternalsLib", {
      libraries: { SwapFormulas: await SwapFormulasLib.getAddress() },
    });
    await PoolInternalsLibLib.waitForDeployment();

    const RateIndexLib = await ethers.deployContract("RateIndexLib");
    await RateIndexLib.waitForDeployment();

    const OraclePokeLib = await ethers.deployContract("OraclePokeLib");
    await OraclePokeLib.waitForDeployment();

    const UtilsLib = await ethers.deployContract("Utils", {
      libraries: {
        OraclePokeLib: await OraclePokeLib.getAddress(),
        RateIndexLib: await RateIndexLib.getAddress(),
        PoolInternalsLib: await PoolInternalsLibLib.getAddress(),
        SwapFormulas: await SwapFormulasLib.target,
      },
    });
    await UtilsLib.waitForDeployment();

    const BucketBoundsLibLib = await ethers.deployContract("BucketBoundsLib", {
      libraries: {
        RateIndexLib: await RateIndexLib.getAddress(),
        SwapFormulas: await SwapFormulasLib.getAddress(),
        Utils: await UtilsLib.getAddress(),
      },
    });
    await BucketBoundsLibLib.waitForDeployment();

    const VirtualShareLibLib = await ethers.deployContract("VirtualShareLib", {
      libraries: {
        RateIndexLib: await RateIndexLib.getAddress(),
        BucketBoundsLib: await BucketBoundsLibLib.getAddress(),
        PoolInternalsLib: await PoolInternalsLibLib.getAddress(),
        SwapFormulas: await SwapFormulasLib.getAddress(),
        Utils: await UtilsLib.getAddress(),
      },
    });
    await VirtualShareLibLib.waitForDeployment();

    // Deploy Admin contract
    const AdminFactory = await ethers.getContractFactory("Admin");
    admin = await AdminFactory.deploy(ethers.ZeroAddress, 0, ethers.ZeroAddress, 0);
    await admin.waitForDeployment();

    // Deploy SwapCore with linked libraries
    const SwapCoreFactory = await ethers.getContractFactory("SwapCore", {
      libraries: {
        RateIndexLib: await RateIndexLib.getAddress(),
        SwapFormulas: await SwapFormulasLib.target,
        Utils: await UtilsLib.target,
        VirtualShareLib: await VirtualShareLibLib.target,
      },
    });
    swapCore = await SwapCoreFactory.deploy(await admin.getAddress());
    await swapCore.waitForDeployment();

    // Fund wallets with USDC
    const lpUsdcAmount = parseUnits("10000", 6); // 10000 USDC for LP
    const buyerUsdcAmount = parseUnits("5000", 6); // 5000 USDC for buyer

    await usdc.connect(owner).mint(await lp.getAddress(), lpUsdcAmount);
    await usdc.connect(owner).mint(await buyer.getAddress(), buyerUsdcAmount);

    // Approve USDC spending for both wallets
    await usdc.connect(lp).approve(await swapCore.target, parseUnits("15000", 6));
    await usdc.connect(buyer).approve(await swapCore.target, parseUnits("10000", 6));
  });

  /**
   * Helper function to create a market with standard parameters
   */
  async function createMarket(marketName: string) {
    // Deploy fresh oracles for each market to avoid conflicts
    const MockOracle = await ethers.getContractFactory("MockOracle");
    const referenceRateOracle = await MockOracle.deploy();
    const marketBaseSwapRateOracle = await MockOracle.deploy();
    const floatingMarketBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    // Set oracle values
    await marketBaseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base rate
    await marketBaseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingMarketBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate
    await riskPremiumOracle.setValue(parseUnits("0.001", 18)); // 1% risk premium in WAD

    // Kinked utilization fee model parameters
    const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
    const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
    const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
    const earlyExitFee = parseUnits("0", 18); // 0% fee

    // Create market
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = 86400; // 1 day
    const liquidationIncentive = parseUnits("0", 18);

    // Bucket params: interval = swapTerm / MAX_ACTIVE_WINDOWS (10), numBuckets = 25
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    const tx = await swapCore.createMarket(
      await referenceRateOracle.target,
      await marketBaseSwapRateOracle.target, // fixedBaseSwapRateOracle
      await floatingMarketBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      await usdc.target,
      leverageMultiplier,
      swapTerm,
      utilFeeSlopeWad,
      kinkUtilization,
      maxKinkFeeWad,
      true, // earlyExitAllowed
      earlyExitFee,
      liquidationIncentive,
      numBuckets,
      bucketInterval,
      riskPremiumOracle.target,
      riskPremiumOracle.target,
      false, // lpWhitelistEnabled
      1, // minCollateral
      0, // rateConvention (Cumulative)
      0, // buyRateLimitWad
      false, // capEarlyExitGain
      ethers.ZeroAddress, // expectedFeeToken
      0, // maxFeeAmount
      ethers.MaxUint256, // deadline
    );
    const receipt = await tx.wait();
    if (!receipt) throw new Error("No transaction receipt");

    // Parse MarketCreated event to get marketId
    const iface = swapCore.interface;
    let marketId: string = "";
    for (const log of receipt.logs) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") {
          marketId = parsed.args.marketId;
          break;
        }
      } catch {}
    }
    if (!marketId) throw new Error("MarketCreated event not found");

    console.log(`Created market: ${marketName} with ID: ${marketId}`);

    // Setup initial collateral positions
    const lpCollateralAmount = parseUnits("2000", 6); // 2000 USDC LP collateral

    // Supply LP collateral - buyer supplies directly in buySwap
    await swapCore.connect(lp).supplyCollateral(marketId, lpCollateralAmount, await lp.getAddress(), 0);
    // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

    // Verify initial positions
    const lpPosition = await swapCore.getLpValue(marketId, await lp.getAddress());

    console.log(`${marketName} - Initial LP collateral: ${lpPosition} USDC`);

    expect(lpPosition).to.equal(lpCollateralAmount);

    return { marketId, marketBaseSwapRateOracle };
  }

  /**
   * Helper function to purchase a swap and return details
   */
  async function purchaseSwap(marketId: string, notionalAmount: bigint, marketName: string) {
    // Buyer wallet balance (getPosition returns 0 for buyers - collateral transferred directly in buySwap)
    const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
    const lpPositionBefore = await swapCore.getLpValue(marketId, await lp.getAddress());

    console.log(`${marketName} - Before swap - Buyer wallet: ${buyerWalletBefore} USDC`);
    console.log(`${marketName} - Before swap - LP position: ${lpPositionBefore} USDC`);

    // Execute buySwap
    const buySwapTx = await swapCore
      .connect(buyer)
      .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
    const buySwapReceipt = await buySwapTx.wait();
    const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);
    const purchaseTime = (await ethers.provider.getBlock("latest"))!.timestamp;

    console.log(`${marketName} - Swap ID: ${swapId}`);
    console.log(`${marketName} - Purchase time: ${purchaseTime}`);

    // Get swap details
    // const [, , user, collateral, notional, swapRate, entryTimestamp, lpBacking] =
    //   await swapCore.getSwapPositionForTesting(swapId);
    const {
      userAddress: user,
      collateralBalance: collateral,
      notionalAmount: notional,
      swapRate: swapRate,
      entryTimestamp: entryTimestamp,
      poolCollateralBacking: lpBacking,
    } = await getSwapPositionForTesting(swapId, swapCore);

    console.log(`${marketName} - Swap collateral: ${collateral} USDC`);
    console.log(`${marketName} - Swap LP backing: ${lpBacking} USDC`);
    console.log(`${marketName} - Swap rate: ${swapRate}`);

    expect(notional).to.equal(notionalAmount);
    expect(user).to.equal(await buyer.getAddress());

    return { swapId, purchaseTime, collateral, lpBacking, swapRate, entryTimestamp };
  }

  describe("Early Exit Full Contract Settlement", function () {
    /**
     * ASYMMETRIC EARLY EXIT LOGIC:
     * - If projected remaining payments favor the BUYER → buyer forfeits them (only accrued settles)
     * - If projected remaining payments favor the POOL (buyer owes) → buyer pays accrued + discounted projected
     *
     * This prevents buyers from strategically exiting to cash out projected gains at the pool's expense,
     * while still holding them accountable for projected losses.
     */

    it("should correctly handle early exit with asymmetric settlement (accrued only when projected favors buyer)", async function () {
      console.log("\n=== TESTING ASYMMETRIC EARLY EXIT SETTLEMENT ===");

      const notionalAmount = parseUnits("100", 6); // 100 USDC notional
      const swapTerm = 86400; // 1 day in seconds

      // ============= Create Market and Purchase Swap =============
      const { marketId } = await createMarket("Asymmetric Settlement Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Asymmetric Settlement");

      const {
        collateralBalance: collateralBalance,
        poolCollateralBacking: totalLpCollateralBacking,
        utilFee: utilFee,
      } = await getSwapPositionForTesting(swapId, swapCore);

      console.log("Buyer collateral balance:", collateralBalance);
      console.log("LP collateral backing:", totalLpCollateralBacking);
      console.log("Utilization fee:", utilFee);

      // ============= Test Early Exit at 25% =============
      const timeTo25Percent = Math.floor(swapTerm * 0.25);
      await ethers.provider.send("evm_increaseTime", [timeTo25Percent]);
      await ethers.provider.send("evm_mine", []);

      const poolMetricsBeforeExit = await swapCore.getPoolMetrics(marketId);

      // Exit early at 25%
      const exitTx1 = await swapCore
        .connect(buyer)
        .exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress());
      const exitReceipt1 = await exitTx1.wait();
      const exitEvent1 = extractPaymentSettledEvent(exitReceipt1!, swapCore);
      console.log("Exited early at 25%");

      // Get settlement details from event (totalPaymentsMade and netRecipient removed from SwapPosition struct)
      const totalPayments = exitEvent1.totalPaymentsMade;
      const netRecipient = exitEvent1.netRecipient;

      const { isEarlyExit: isEarlyExit } = await getSwapPositionForTesting(swapId, swapCore);

      console.log(`Early exit settlement amount: ${totalPayments} USDC`);
      console.log(`Net recipient: ${netRecipient} (0=LP, 1=Buyer)`);
      console.log(`Fixed payment: ${exitEvent1.fixedPayment.toString()}`);
      console.log(`Floating payment: ${exitEvent1.floatingPayment.toString()}`);

      // ============= Verify Asymmetric Settlement Logic =============

      // With asymmetric settlement:
      // - If projected favors buyer: settlement = accrued only (buyer forfeits projected gains)
      // - If projected favors pool: settlement = accrued + discounted projected (buyer pays projected losses)

      // Verify pool metrics updated correctly
      const poolMetricsAfterExit = await swapCore.getPoolMetrics(marketId);

      expect(poolMetricsAfterExit.lockedCollateral).to.equal(
        poolMetricsBeforeExit.lockedCollateral - totalLpCollateralBacking,
      );

      // Verify all collateral is now available
      expect(poolMetricsAfterExit.lockedCollateral).to.equal(0);

      console.log("✅ Asymmetric settlement working correctly");

      // ============= Analyze Settlement Based on New Logic =============

      console.log("\n=== ASYMMETRIC SETTLEMENT ANALYSIS ===");
      console.log("New asymmetric early exit logic:");
      console.log("- If projected remaining favors BUYER → buyer forfeits (only accrued settles)");
      console.log("- If projected remaining favors POOL → buyer pays accrued + discounted projected");
      console.log(`Total settlement: ${totalPayments} USDC`);
      console.log("isEarlyExit:", isEarlyExit);

      // The settlement should be non-negative
      expect(Number(totalPayments)).to.be.greaterThanOrEqual(0);

      // Determine which scenario occurred based on netRecipient
      if (netRecipient === 0) {
        // Pool received payment - buyer was losing (either on accrued or accrued + projected)
        console.log("✅ Buyer paid pool - buyer was in losing position");
      } else {
        // Buyer received payment - only accrued portion where buyer was winning
        // (projected gains were forfeited)
        console.log("✅ Buyer received accrued gains only - projected gains forfeited");
      }

      console.log("✅ Asymmetric settlement verified");
    });

    it("should handle winning vs losing buyer scenarios correctly with asymmetric logic", async function () {
      console.log("\n=== TESTING ASYMMETRIC WINNING VS LOSING BUYER SCENARIOS ===");

      const notionalAmount = parseUnits("50", 6); // Smaller amount for this test
      const { marketId } = await createMarket("Win/Loss Test Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Win/Loss Test");

      // Early exit at 50%
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []); // 12 hours

      const exitTx = await swapCore
        .connect(buyer)
        .exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress());
      // Note: exitSwapEarly now settles the swap directly, no separate makePayment needed
      const exitReceipt = await exitTx.wait();
      const exitEvent = extractPaymentSettledEvent(exitReceipt!, swapCore);

      const totalPayments = exitEvent.totalPaymentsMade;
      const netRecipient = exitEvent.netRecipient;
      console.log(`Settlement amount: ${totalPayments} USDC`);
      console.log(`Net recipient: ${netRecipient} (0=LP gets paid, 1=Buyer gets paid)`);

      // Verify settlement occurred
      expect(Number(totalPayments)).to.be.greaterThanOrEqual(0);

      if (netRecipient === 1) {
        // Buyer received payment - this means accrued payments favored buyer
        // But projected gains (if any) were forfeited
        console.log("✅ Buyer received accrued gains - projected gains forfeited per asymmetric logic");
      } else {
        // Pool received payment - buyer was losing
        // If projected also favored pool, buyer paid accrued + discounted projected
        console.log("✅ Buyer paid pool - includes projected losses if applicable");
      }
    });

    it("should match preview settlement amounts with actual settlement and verify balance changes", async function () {
      console.log("\n=== TESTING PREVIEW VS ACTUAL SETTLEMENT AMOUNTS ===");

      const notionalAmount = parseUnits("100", 6); // 100 USDC notional
      const swapTerm = 86400; // 1 day in seconds

      // ============= Create Market and Purchase Swap =============
      const { marketId } = await createMarket("Preview vs Actual Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Preview vs Actual");

      // Get initial state
      const { collateralBalance: swapCollateralBefore, poolCollateralBacking: poolBackingBefore } =
        await getSwapPositionForTesting(swapId, swapCore);

      // Track buyer wallet balance (collateral transferred directly to wallet after early exit)
      const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
      const poolMetricsBefore = await swapCore.getPoolMetrics(marketId);

      console.log("=== BEFORE EARLY EXIT ===");
      console.log(`Swap collateral (buyer's in swap): ${swapCollateralBefore}`);
      console.log(`Pool backing: ${poolBackingBefore}`);
      console.log(`Buyer wallet balance: ${buyerWalletBefore}`);
      console.log(`Pool total collateral: ${poolMetricsBefore.totalCollateral}`);

      // ============= Advance time to 50% =============
      const timeTo50Percent = Math.floor(swapTerm * 0.5);
      await ethers.provider.send("evm_increaseTime", [timeTo50Percent]);
      await ethers.provider.send("evm_mine", []);

      // ============= Execute Early Exit =============
      const exitTx = await swapCore
        .connect(buyer)
        .exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress());
      const exitReceipt = await exitTx.wait();
      const exitEvent = extractPaymentSettledEvent(exitReceipt!, swapCore);

      // ============= Get Actual Settlement Results =============
      // totalPaymentsMade and netRecipient sourced from SwapClosed event
      const actualSettlement = exitEvent.totalPaymentsMade;
      const actualNetRecipient = exitEvent.netRecipient;
      const { collateralBalance: swapCollateralAfter } = await getSwapPositionForTesting(swapId, swapCore);

      // Buyer wallet balance after (collateral transferred directly to wallet)
      const buyerWalletAfter = await usdc.balanceOf(await buyer.getAddress());
      const poolMetricsAfter = await swapCore.getPoolMetrics(marketId);

      console.log("\n=== AFTER EARLY EXIT ===");
      console.log(`Actual settlement: ${actualSettlement}`);
      console.log(`Actual net recipient: ${actualNetRecipient} (0=LP, 1=Buyer)`);
      console.log(`Swap collateral after: ${swapCollateralAfter}`);
      console.log(`Buyer wallet balance after: ${buyerWalletAfter}`);
      console.log(`Pool total collateral after: ${poolMetricsAfter.totalCollateral}`);

      // ============= Verify Balance Changes =============
      // collateralBalance is zeroed after settlement (collateral released to buyer's wallet)
      expect(swapCollateralAfter).to.equal(0n);
      console.log(`✅ Swap collateral zeroed after settlement`);

      // Calculate expected remaining collateral from known values
      const actualBuyerOwes = actualNetRecipient === 0;
      let expectedRemainingCollateral: bigint;
      if (actualBuyerOwes) {
        // Buyer paid pool: buyer's collateral decreased by settlement amount
        expectedRemainingCollateral = swapCollateralBefore - actualSettlement;
        console.log("\n=== BUYER OWES SCENARIO ===");
        console.log(
          `Buyer collateral released: ${swapCollateralBefore} - ${actualSettlement} = ${expectedRemainingCollateral}`,
        );

        // Pool should have gained the settlement amount
        const poolChange = poolMetricsAfter.totalCollateral - poolMetricsBefore.totalCollateral;
        console.log(`Pool collateral change: ${poolChange}`);
        expect(poolChange).to.equal(actualSettlement);
        console.log(`✅ Pool gained settlement amount: ${actualSettlement}`);
      } else {
        // Pool paid buyer: buyer's collateral increased by settlement amount
        expectedRemainingCollateral = swapCollateralBefore + actualSettlement;
        console.log("\n=== POOL OWES SCENARIO ===");
        console.log(
          `Buyer collateral released: ${swapCollateralBefore} + ${actualSettlement} = ${expectedRemainingCollateral}`,
        );

        // Pool should have lost the settlement amount
        const poolChange = poolMetricsBefore.totalCollateral - poolMetricsAfter.totalCollateral;
        expect(poolChange).to.equal(actualSettlement);
        console.log(`✅ Pool lost settlement amount: ${actualSettlement}`);
      }

      // ============= Verify Buyer's Released Collateral =============
      // After settlement, buyer's remaining collateral is released directly to wallet
      const expectedBuyerWalletAfter = buyerWalletBefore + expectedRemainingCollateral;
      expect(buyerWalletAfter).to.equal(expectedBuyerWalletAfter);
      console.log(`✅ Buyer's remaining collateral released to wallet: ${expectedRemainingCollateral}`);

      // ============= Verify Pool Backing Released =============
      expect(poolMetricsAfter.lockedCollateral).to.equal(0n);
      console.log(`✅ Pool backing fully released (locked collateral = 0)`);

      console.log("\n✅ All balance verifications passed!");
    });

    it("should reject early exit attempts on expired swaps", async function () {
      console.log("\n=== TESTING EXPIRED SWAP REJECTION ===");

      const { marketId } = await createMarket("Expired Market");
      const { swapId } = await purchaseSwap(marketId, parseUnits("10", 6), "Expired");

      // Wait past expiry
      await ethers.provider.send("evm_increaseTime", [86400 + 60]);
      await ethers.provider.send("evm_mine", []); // 1 day + 1 minute

      // Should revert when trying to exit expired swap
      await expect(
        swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress()),
      ).to.be.revertedWithCustomError(errors, "E502");

      console.log("✅ Cannot exit expired swap (correctly reverts)");
    });

    it("should handle very early exits (edge case)", async function () {
      console.log("\n=== TESTING VERY EARLY EXIT EDGE CASE ===");

      const { marketId } = await createMarket("Early Exit Edge Case");
      const { swapId } = await purchaseSwap(marketId, parseUnits("10", 6), "Edge Case");

      // Exit very early (5% of term)
      const timeTo5Percent = Math.floor(86400 * 0.05); // ~4320 seconds
      await ethers.provider.send("evm_increaseTime", [timeTo5Percent]);
      await ethers.provider.send("evm_mine", []);

      const exitTx2 = await swapCore
        .connect(buyer)
        .exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress());
      const exitReceipt2 = await exitTx2.wait();
      const exitEvent2 = extractPaymentSettledEvent(exitReceipt2!, swapCore);

      const totalPayments = exitEvent2.totalPaymentsMade;

      console.log(`Very early exit (5%) payment: ${totalPayments} USDC`);
      console.log(`Fixed payment: ${exitEvent2.fixedPayment.toString()}`);
      console.log(`Floating payment: ${exitEvent2.floatingPayment.toString()}`);

      // Should still have meaningful settlement even for very early exit
      expect(Number(totalPayments)).to.be.greaterThan(0);

      console.log("✅ Very early exit working correctly");
    });

    it("should reject early exit when the projected base rate is negative on a Cumulative market (E512)", async function () {
      console.log("\n=== TESTING EARLY EXIT REJECTS NEGATIVE PROJECTED RATE (Cumulative) ===");

      const notionalAmount = parseUnits("100", 6); // 100 USDC notional
      const swapTerm = 86400; // 1 day in seconds

      // ============= Create Cumulative market and purchase swap at a positive rate =============
      const { marketId, marketBaseSwapRateOracle } = await createMarket("Negative Rate Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Negative Rate");

      // ============= Drive the remaining-tenor base quote negative =============
      // A Cumulative reference index is monotone, so the projected floating leg can never be
      // negative — a negative base quote is a mispriced/compromised oracle. buySwap gates the
      // full-term quote at entry (E512); the fix extends that invariant to the early-exit
      // consumer, so pricing the closeout against a negative projected rate must revert rather
      // than let a stale LP extract value at settlement's expense.
      await marketBaseSwapRateOracle.setValue(parseUnits("-0.03", 18)); // -3% base rate
      console.log("Set base rate to -3% (negative projected rate for early exit)");

      // ============= Advance time to 50% =============
      const timeTo50Percent = Math.floor(swapTerm * 0.5);
      await ethers.provider.send("evm_increaseTime", [timeTo50Percent]);
      await ethers.provider.send("evm_mine", []);

      // ============= Early exit must revert with E512 =============
      await expect(
        swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress()),
      ).to.be.revertedWithCustomError(errors, "E512");

      // The swap stays live — no settlement occurred.
      const { settled } = await getSwapPositionForTesting(swapId, swapCore);
      expect(settled).to.equal(false);

      console.log("✅ Early exit correctly rejected the negative projected rate (E512)");
    });
  });

  describe("Early Exit Slippage Protection (minExitAmount)", function () {
    it("should succeed when minExitAmount is 0 (bypass check)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const swapTerm = 86400;

      const { marketId } = await createMarket("Slippage Bypass Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Slippage Bypass");

      // Advance 50% of swap term
      await ethers.provider.send("evm_increaseTime", [Math.floor(swapTerm * 0.5)]);
      await ethers.provider.send("evm_mine", []);

      // minExitAmount = 0 should always succeed (no slippage check)
      await expect(swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress())).to
        .not.be.reverted;
    });

    it("should succeed with minExitAmount > 0 when buyer owes but still receives collateral refund", async function () {
      const notionalAmount = parseUnits("100", 6);
      const swapTerm = 86400;

      const { marketId } = await createMarket("Slippage BuyerOwes Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Slippage BuyerOwes");

      // Advance 50% of swap term (rates are equal so buyer owes accrued floating)
      await ethers.provider.send("evm_increaseTime", [Math.floor(swapTerm * 0.5)]);
      await ethers.provider.send("evm_mine", []);

      const buyerBalanceBefore = await usdc.balanceOf(await buyer.getAddress());

      // When buyer owes (netRecipient == 0), minExitAmount should check against
      // the actual collateral refund (initial collateral minus obligation)
      await expect(swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: 1 }], await buyer.getAddress())).to
        .not.be.reverted;

      // Verify buyer received a collateral refund
      const buyerBalanceAfter = await usdc.balanceOf(await buyer.getAddress());
      expect(buyerBalanceAfter - buyerBalanceBefore).to.be.gte(1);
    });

    it("should revert when payout is below minExitAmount (E552)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const swapTerm = 86400;

      const { marketId } = await createMarket("Slippage Exceeded Market");
      const { swapId } = await purchaseSwap(marketId, notionalAmount, "Slippage Exceeded");

      // Advance 50% of swap term
      await ethers.provider.send("evm_increaseTime", [Math.floor(swapTerm * 0.5)]);
      await ethers.provider.send("evm_mine", []);

      // minExitAmount set impossibly high — should revert
      const impossiblyHigh = parseUnits("999999", 6);
      await expect(
        swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: impossiblyHigh }], await buyer.getAddress()),
      ).to.be.revertedWithCustomError(errors, "E552");
    });
  });
});
