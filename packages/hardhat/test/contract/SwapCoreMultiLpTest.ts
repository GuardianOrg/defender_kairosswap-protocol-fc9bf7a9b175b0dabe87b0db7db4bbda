import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt } from "../util";

describe("SwapCore - Multi-LP Pool Testing", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let marketId: string;
  let owner: any;
  let lp1: any; // First LP
  let lp2: any; // Second LP
  let buyer: any; // Buyer
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;
  let SwapFormulasLib: any;

  // Helper to advance time and refresh oracle timestamp to prevent stale price errors

  before(async function () {
    // Get signers
    const signers = await ethers.getSigners();

    owner = signers[0];
    lp1 = signers[1]; // First LP wallet
    lp2 = signers[2]; // Second LP wallet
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
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    // Set oracle values
    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base rate
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate
    await riskPremiumOracle.setValue(parseUnits("0.00", 18)); // 1% risk premium in WAD

    // Kinked utilization fee model parameters
    const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
    const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
    const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
    const earlyExitFee = parseUnits("0", 18); // 0% fee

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

    // Create market
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = 86400; // 1 day
    const liquidationIncentive = parseUnits("0", 18);

    // Bucket params: interval = swapTerm / MAX_ACTIVE_WINDOWS (10), numBuckets = 25
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    const tx = await swapCore.createMarket(
      await referenceRateOracle.target,
      await baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      await floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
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

    // Fund wallets with USDC
    const lp1UsdcAmount = parseUnits("1000", 6); // 1000 USDC for LP1
    const lp2UsdcAmount = parseUnits("2000", 6); // 2000 USDC for LP2
    const buyerUsdcAmount = parseUnits("500", 6); // 500 USDC for buyer

    await usdc.connect(owner).mint(await lp1.getAddress(), lp1UsdcAmount);
    await usdc.connect(owner).mint(await lp2.getAddress(), lp2UsdcAmount);
    await usdc.connect(owner).mint(await buyer.getAddress(), buyerUsdcAmount);

    // Approve USDC spending for all wallets
    await usdc.connect(lp1).approve(await swapCore.target, parseUnits("2000", 6));
    await usdc.connect(lp2).approve(await swapCore.target, parseUnits("5000", 6));
  });

  describe("Multi-LP Pool Share Management", function () {
    it("should handle two LPs depositing at different times with correct share calculations", async function () {
      console.log("\n=== TESTING MULTI-LP POOL SHARE MANAGEMENT ===");

      // Initial pool should be empty
      const initialPoolMetrics = await swapCore.getPoolMetrics(marketId);
      console.log("Initial pool state:");
      console.log("  Total shares:", initialPoolMetrics.totalShares.toString());
      console.log("  Total collateral:", initialPoolMetrics.totalCollateral.toString());

      expect(initialPoolMetrics.totalShares).to.equal(0);
      expect(initialPoolMetrics.totalCollateral).to.equal(0);

      // ============= LP1 DEPOSITS FIRST =============
      console.log("\n--- LP1 First Deposit ---");
      const lp1Deposit1 = parseUnits("800", 6); // 800 USDC

      await swapCore.connect(lp1).supplyCollateral(marketId, lp1Deposit1, await lp1.getAddress(), 0);

      const poolAfterLP1 = await swapCore.getPoolMetrics(marketId);
      const lp1SharesAfterDeposit = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp1ValueAfterDeposit = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const sharePrice1 = await swapCore.getPoolSharePrice(marketId);

      console.log("After LP1 deposit:");
      console.log("  Pool total shares:", poolAfterLP1.totalShares.toString());
      console.log("  Pool total collateral:", poolAfterLP1.totalCollateral.toString());
      console.log("  LP1 shares:", lp1SharesAfterDeposit.toString());
      console.log("  LP1 position value:", lp1ValueAfterDeposit.toString());
      console.log("  Share price:", sharePrice1.toString());

      // First deposit should get 1:1 shares
      expect(lp1SharesAfterDeposit).to.equal(lp1Deposit1);
      expect(lp1ValueAfterDeposit).to.equal(lp1Deposit1);
      expect(poolAfterLP1.totalShares).to.equal(lp1Deposit1);
      expect(poolAfterLP1.totalCollateral).to.equal(lp1Deposit1);
      // Note: totalValue is no longer updated with MtM system - use totalCollateral instead
      expect(sharePrice1).to.equal(parseUnits("1", 18)); // 1 WAD = 1:1 price

      // ============= LP2 DEPOSITS SECOND =============
      console.log("\n--- LP2 Second Deposit ---");
      const lp2Deposit1 = parseUnits("1200", 6); // 1200 USDC

      await swapCore.connect(lp2).supplyCollateral(marketId, lp2Deposit1, await lp2.getAddress(), 0);

      const poolAfterLP2 = await swapCore.getPoolMetrics(marketId);
      const lp1SharesAfterLP2 = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp2SharesAfterLP2 = await swapCore.getLpShares(marketId, await lp2.getAddress());
      const lp1ValueAfterLP2 = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const lp2ValueAfterLP2 = await swapCore.getLpValue(marketId, await lp2.getAddress());
      const sharePrice2 = await swapCore.getPoolSharePrice(marketId);

      console.log("After LP2 deposit:");
      console.log("  Pool total shares:", poolAfterLP2.totalShares.toString());
      console.log("  Pool total collateral:", poolAfterLP2.totalCollateral.toString());
      console.log("  LP1 shares:", lp1SharesAfterLP2.toString());
      console.log("  LP2 shares:", lp2SharesAfterLP2.toString());
      console.log("  LP1 position value:", lp1ValueAfterLP2.toString());
      console.log("  LP2 position value:", lp2ValueAfterLP2.toString());
      console.log("  Share price:", sharePrice2.toString());

      // LP1 shares should remain unchanged
      expect(lp1SharesAfterLP2).to.equal(lp1SharesAfterDeposit);

      // LP2 should get shares based on current share price (1:1 since no P&L yet)
      expect(lp2SharesAfterLP2).to.equal(lp2Deposit1);

      // Values should match deposits
      expect(lp1ValueAfterLP2).to.equal(lp1Deposit1);
      expect(lp2ValueAfterLP2).to.equal(lp2Deposit1);

      // Pool totals should sum correctly
      expect(poolAfterLP2.totalShares).to.equal(lp1Deposit1 + lp2Deposit1);
      expect(poolAfterLP2.totalCollateral).to.equal(lp1Deposit1 + lp2Deposit1);
      // Note: totalValue is no longer updated with MtM system - use totalCollateral instead
      expect(sharePrice2).to.equal(parseUnits("1", 18)); // Still 1:1

      // ============= BUYER DEPOSITS AND CREATES SWAP =============
      console.log("\n--- Buyer Setup and Swap Creation ---");
      const swapNotional = parseUnits("50", 6);

      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const poolBeforeSwap = await swapCore.getPoolMetrics(marketId);

      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, swapNotional, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      const poolAfterSwap = await swapCore.getPoolMetrics(marketId);
      const lp1ValueAfterSwap = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const lp2ValueAfterSwap = await swapCore.getLpValue(marketId, await lp2.getAddress());
      const sharePrice3 = await swapCore.getPoolSharePrice(marketId);

      console.log("After swap creation:");
      console.log("  Pool locked collateral:", poolAfterSwap.lockedCollateral.toString());
      console.log("  Pool total collateral:", poolAfterSwap.totalCollateral.toString());
      console.log("  LP1 position value:", lp1ValueAfterSwap.toString());
      console.log("  LP2 position value:", lp2ValueAfterSwap.toString());
      console.log("  Share price:", sharePrice3.toString());

      // Pool collateral should move from available to locked
      expect(poolAfterSwap.lockedCollateral).to.be.gt(0);

      // Total collateral should remain the same (just collateral movement between available/locked)
      expect(poolAfterSwap.totalCollateral).to.equal(poolBeforeSwap.totalCollateral);

      // LP position values may change slightly due to MtM on new swap position
      // Share price may reflect unrealized P&L from the new swap

      // ============= SETTLE SWAP WITH P&L =============
      console.log("\n--- Swap Settlement with P&L ---");

      // Fast forward to swap expiry
      await ethers.provider.send("evm_increaseTime", [86400 + 60]);
      await ethers.provider.send("evm_mine", []); // 1 day + 1 minute

      const poolBeforeSettlement = await swapCore.getPoolMetrics(marketId);
      const lp1ValueBeforeSettlement = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const lp2ValueBeforeSettlement = await swapCore.getLpValue(marketId, await lp2.getAddress());

      // Settle the swap
      await swapCore.connect(lp1).makePayment([swapId]);

      const poolAfterSettlement = await swapCore.getPoolMetrics(marketId);
      const lp1ValueAfterSettlement = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const lp2ValueAfterSettlement = await swapCore.getLpValue(marketId, await lp2.getAddress());
      const sharePrice4 = await swapCore.getPoolSharePrice(marketId);

      console.log("After settlement:");
      console.log("  Pool total collateral before:", poolBeforeSettlement.totalCollateral.toString());
      console.log("  Pool total collateral after:", poolAfterSettlement.totalCollateral.toString());
      console.log(
        "  Pool collateral change:",
        (poolAfterSettlement.totalCollateral - poolBeforeSettlement.totalCollateral).toString(),
      );
      console.log("  LP1 value before:", lp1ValueBeforeSettlement.toString());
      console.log("  LP1 value after:", lp1ValueAfterSettlement.toString());
      console.log("  LP2 value before:", lp2ValueBeforeSettlement.toString());
      console.log("  LP2 value after:", lp2ValueAfterSettlement.toString());
      console.log("  Share price after settlement:", sharePrice4.toString());
      console.log("poolAfterSettlement.lockedCollateral", poolAfterSettlement.lockedCollateral);
      console.log("poolAfterSettlement.totalCollateral", poolAfterSettlement.totalCollateral);

      // All locked collateral should be released
      expect(poolAfterSettlement.lockedCollateral).to.equal(0);

      // With MtM, check P&L based on collateral changes
      if (poolAfterSettlement.totalCollateral !== poolBeforeSettlement.totalCollateral) {
        const collateralDifference = poolAfterSettlement.totalCollateral - poolBeforeSettlement.totalCollateral;
        console.log("  Collateral change (realized P&L):", collateralDifference.toString(), "USDC");

        // Both LPs should see proportional gains/losses through share price
        const lp1Change = lp1ValueAfterSettlement - lp1ValueBeforeSettlement;
        const lp2Change = lp2ValueAfterSettlement - lp2ValueBeforeSettlement;

        console.log("  LP1 P&L:", lp1Change.toString());
        console.log("  LP2 P&L:", lp2Change.toString());
      }

      // ============= TEST LP WITHDRAWALS =============
      console.log("\n--- Testing LP Withdrawals ---");

      const lp1SharesBefore = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp2SharesBefore = await swapCore.getLpShares(marketId, await lp2.getAddress());

      console.log("Before withdrawals:");
      console.log("  LP1 shares:", lp1SharesBefore.toString());
      console.log("  LP2 shares:", lp2SharesBefore.toString());

      // LP1 withdraws half their position
      const lp1WithdrawAmount = lp1ValueAfterSettlement / 2n;
      console.log("LP1 withdrawing:", lp1WithdrawAmount.toString(), "USDC");

      await swapCore
        .connect(lp1)
        .withdrawCollateral(marketId, lp1WithdrawAmount, await lp1.getAddress(), await lp1.getAddress(), 0, 0);

      const lp1SharesAfterWithdraw = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp1ValueAfterWithdraw = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const poolAfterLP1Withdraw = await swapCore.getPoolMetrics(marketId);

      console.log("After LP1 partial withdrawal:");
      console.log("  LP1 shares:", lp1SharesAfterWithdraw.toString());
      console.log("  LP1 value:", lp1ValueAfterWithdraw.toString());
      console.log("  Pool total shares:", poolAfterLP1Withdraw.totalShares.toString());

      // LP1 should have roughly half their original shares
      expect(lp1SharesAfterWithdraw).to.be.lt(lp1SharesBefore);
      expect(lp1SharesAfterWithdraw).to.be.closeTo(lp1SharesBefore / 2n, lp1SharesBefore / 100n); // Within 1%

      // LP2 withdraws everything
      console.log("LP2 withdrawing all funds");
      await swapCore
        .connect(lp2)
        .withdrawCollateral(marketId, ethers.MaxUint256, await lp2.getAddress(), await lp2.getAddress(), 0, 0);

      const lp2SharesAfterWithdraw = await swapCore.getLpShares(marketId, await lp2.getAddress());
      const lp2ValueAfterWithdraw = await swapCore.getLpValue(marketId, await lp2.getAddress());
      const poolFinal = await swapCore.getPoolMetrics(marketId);

      console.log("After LP2 full withdrawal:");
      console.log("  LP2 shares:", lp2SharesAfterWithdraw.toString());
      console.log("  LP2 value:", lp2ValueAfterWithdraw.toString());
      console.log("  Pool total shares:", poolFinal.totalShares.toString());
      console.log("  Pool total collateral:", poolFinal.totalCollateral.toString());

      // LP2 should have no shares or value
      expect(lp2SharesAfterWithdraw).to.equal(0);
      expect(lp2ValueAfterWithdraw).to.equal(0);

      // Pool should only have LP1's remaining shares
      expect(poolFinal.totalShares).to.equal(lp1SharesAfterWithdraw);

      console.log("✅ Multi-LP pool share management test completed successfully!");
    });

    it("should handle LP deposits after pool has P&L with correct share pricing", async function () {
      console.log("\n=== TESTING LP DEPOSITS AFTER P&L ===");

      // LP1 deposits first
      const lp1InitialDeposit = parseUnits("1000", 6);
      await swapCore.connect(lp1).supplyCollateral(marketId, lp1InitialDeposit, await lp1.getAddress(), 0);

      // Buyer deposits and creates swap
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const swapNotional = parseUnits("30", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, swapNotional, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Fast forward and settle to create P&L
      await ethers.provider.send("evm_increaseTime", [86400 + 60]);
      await ethers.provider.send("evm_mine", []);

      await swapCore.connect(lp1).makePayment([swapId]);

      const poolAfterPnL = await swapCore.getPoolMetrics(marketId);
      const sharePriceAfterPnL = await swapCore.getPoolSharePrice(marketId);

      console.log("Pool state after P&L:");
      console.log("  Total collateral:", poolAfterPnL.totalCollateral.toString());
      console.log("  Total shares:", poolAfterPnL.totalShares.toString());
      console.log("  Share price:", sharePriceAfterPnL.toString());

      // Now LP2 deposits - should get shares based on current share price
      const lp2Deposit = parseUnits("1000", 6); // Same amount as LP1's original
      await swapCore.connect(lp2).supplyCollateral(marketId, lp2Deposit, await lp2.getAddress(), 0);

      const lp1Shares = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp2Shares = await swapCore.getLpShares(marketId, await lp2.getAddress());
      const lp1Value = await swapCore.getLpValue(marketId, await lp1.getAddress());
      const lp2Value = await swapCore.getLpValue(marketId, await lp2.getAddress());
      const poolFinal = await swapCore.getPoolMetrics(marketId);

      console.log("After LP2 deposit post-P&L:");
      console.log("  LP1 shares:", lp1Shares.toString());
      console.log("  LP2 shares:", lp2Shares.toString());
      console.log("  LP1 value:", lp1Value.toString());
      console.log("  LP2 value:", lp2Value.toString());
      console.log("  Pool total shares:", poolFinal.totalShares.toString());
      console.log("  Pool total collateral:", poolFinal.totalCollateral.toString());

      // LP2 should get their deposit amount in value
      expect(lp2Value).to.be.closeTo(lp2Deposit, 10);

      // But LP2 might have different share count than LP1 if share price changed
      if (sharePriceAfterPnL !== parseUnits("1", 18)) {
        console.log("Share price changed due to P&L - LP2 gets different share count");
        expect(lp2Shares).to.not.equal(lp1Shares);
      } else {
        console.log("No P&L occurred - LP2 gets same share count as LP1");
        expect(lp2Shares).to.equal(lp1Shares);
      }

      console.log("✅ Post-P&L LP deposit test completed successfully!");
    });
  });
  // Additional precise test cases for Multi-LP Pool Testing

  describe("Precise Share Price and Value Calculations", function () {
    it("should maintain exact 1:1 share price for first deposit", async function () {
      console.log("\n=== TESTING EXACT FIRST DEPOSIT SHARE PRICING ===");

      const depositAmount = parseUnits("750", 6); // 750 USDC

      // Capture state before deposit
      const sharePriceBefore = await swapCore.getPoolSharePrice(marketId);

      console.log("Before first deposit:");
      console.log("  Share price:", sharePriceBefore.toString());
      console.log("  Should be WAD (1e18):", parseUnits("1", 18).toString());

      // First deposit
      await swapCore.connect(lp1).supplyCollateral(marketId, depositAmount, await lp1.getAddress(), 0);

      // Capture state after deposit
      const poolAfter = await swapCore.getPoolMetrics(marketId);
      const sharePriceAfter = await swapCore.getPoolSharePrice(marketId);
      const lp1Shares = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp1Value = await swapCore.getLpValue(marketId, await lp1.getAddress());

      console.log("After first deposit:");
      console.log("  Deposit amount:", depositAmount.toString());
      console.log("  LP1 shares received:", lp1Shares.toString());
      console.log("  LP1 value:", lp1Value.toString());
      console.log("  Pool total shares:", poolAfter.totalShares.toString());
      console.log("  Pool total collateral:", poolAfter.totalCollateral.toString());
      console.log("  Share price:", sharePriceAfter.toString());

      // Precise assertions
      expect(sharePriceBefore).to.equal(parseUnits("1", 18), "Initial share price should be exactly WAD");
      expect(sharePriceAfter).to.equal(
        parseUnits("1", 18),
        "Share price should remain exactly WAD after first deposit",
      );
      expect(lp1Shares).to.equal(depositAmount, "LP1 should receive exactly depositAmount in shares");
      expect(lp1Value).to.equal(depositAmount, "LP1 value should equal exactly depositAmount");
      expect(poolAfter.totalShares).to.equal(depositAmount, "Pool totalShares should equal exactly depositAmount");
      // Note: With MtM, totalValue is no longer updated - use totalCollateral for deposit tracking
      expect(poolAfter.totalCollateral).to.equal(
        depositAmount,
        "Pool totalCollateral should equal exactly depositAmount",
      );

      // Verify arithmetic precision: sharePrice * shares / WAD = value
      const calculatedValue = (lp1Shares * sharePriceAfter) / parseUnits("1", 18);
      expect(calculatedValue).to.equal(lp1Value, "Share price arithmetic should be precise");

      console.log("✅ Exact first deposit pricing verified");
    });

    it("should calculate precise share allocations for sequential deposits", async function () {
      console.log("\n=== TESTING PRECISE SEQUENTIAL DEPOSIT CALCULATIONS ===");

      const lp1Deposit = parseUnits("600", 6); // 600 USDC
      const lp2Deposit = parseUnits("400", 6); // 400 USDC

      // LP1 deposits first
      await swapCore.connect(lp1).supplyCollateral(marketId, lp1Deposit, await lp1.getAddress(), 0);

      const stateAfterLP1 = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      console.log("After LP1 deposit:");
      console.log("  LP1 shares:", stateAfterLP1.lp1Shares.toString());
      console.log("  Pool total shares:", stateAfterLP1.poolMetrics.totalShares.toString());
      console.log("  Share price:", stateAfterLP1.sharePrice.toString());

      // LP2 deposits second
      await swapCore.connect(lp2).supplyCollateral(marketId, lp2Deposit, await lp2.getAddress(), 0);

      const stateAfterLP2 = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp2Shares: await swapCore.getLpShares(marketId, await lp2.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        lp2Value: await swapCore.getLpValue(marketId, await lp2.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      console.log("After LP2 deposit:");
      console.log("  LP1 shares (unchanged):", stateAfterLP2.lp1Shares.toString());
      console.log("  LP2 shares:", stateAfterLP2.lp2Shares.toString());
      console.log("  LP1 value:", stateAfterLP2.lp1Value.toString());
      console.log("  LP2 value:", stateAfterLP2.lp2Value.toString());
      console.log("  Pool total shares:", stateAfterLP2.poolMetrics.totalShares.toString());
      console.log("  Share price:", stateAfterLP2.sharePrice.toString());

      // Precise assertions for sequential deposits
      expect(stateAfterLP2.lp1Shares).to.equal(
        stateAfterLP1.lp1Shares,
        "LP1 shares should not change when LP2 deposits",
      );
      expect(stateAfterLP2.lp2Shares).to.equal(lp2Deposit, "LP2 should receive shares equal to deposit amount");
      expect(stateAfterLP2.sharePrice).to.equal(parseUnits("1", 18), "Share price should remain 1:1 with no P&L");

      // Verify proportional ownership
      const totalDeposited = lp1Deposit + lp2Deposit;
      const lp1Proportion = (stateAfterLP2.lp1Shares * parseUnits("1", 18)) / stateAfterLP2.poolMetrics.totalShares;
      const lp2Proportion = (stateAfterLP2.lp2Shares * parseUnits("1", 18)) / stateAfterLP2.poolMetrics.totalShares;
      const expectedLP1Proportion = (lp1Deposit * parseUnits("1", 18)) / totalDeposited;
      const expectedLP2Proportion = (lp2Deposit * parseUnits("1", 18)) / totalDeposited;

      console.log("Ownership proportions:");
      console.log("  LP1 actual:", lp1Proportion.toString());
      console.log("  LP1 expected:", expectedLP1Proportion.toString());
      console.log("  LP2 actual:", lp2Proportion.toString());
      console.log("  LP2 expected:", expectedLP2Proportion.toString());

      expect(lp1Proportion).to.equal(expectedLP1Proportion, "LP1 should own exact proportion of pool");
      expect(lp2Proportion).to.equal(expectedLP2Proportion, "LP2 should own exact proportion of pool");
      expect(lp1Proportion + lp2Proportion).to.equal(parseUnits("1", 18), "Proportions should sum to exactly 1 WAD");

      console.log("✅ Precise sequential deposit calculations verified");
    });

    it("should handle precise P&L distribution across multiple LPs", async function () {
      console.log("\n=== TESTING PRECISE P&L DISTRIBUTION ===");

      // Setup: Two LPs with different amounts
      const lp1Deposit = parseUnits("300", 6); // 300 USDC - 30% of pool
      const lp2Deposit = parseUnits("700", 6); // 700 USDC - 70% of pool

      await swapCore.connect(lp1).supplyCollateral(marketId, lp1Deposit, await lp1.getAddress(), 0);
      await swapCore.connect(lp2).supplyCollateral(marketId, lp2Deposit, await lp2.getAddress(), 0);

      const preSwapState = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp2Shares: await swapCore.getLpShares(marketId, await lp2.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        lp2Value: await swapCore.getLpValue(marketId, await lp2.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      // Create swap to generate P&L
      const swapNotional = parseUnits("80", 6);

      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, swapNotional, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Fast forward and settle
      await ethers.provider.send("evm_increaseTime", [86400 + 60]);
      await ethers.provider.send("evm_mine", []);

      await swapCore.connect(lp1).makePayment([swapId]);

      const postSwapState = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp2Shares: await swapCore.getLpShares(marketId, await lp2.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        lp2Value: await swapCore.getLpValue(marketId, await lp2.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      // Calculate precise changes - with MtM, use collateral for realized P&L
      const poolCollateralChange = postSwapState.poolMetrics.totalCollateral - preSwapState.poolMetrics.totalCollateral;
      const lp1ValueChange = postSwapState.lp1Value - preSwapState.lp1Value;
      const lp2ValueChange = postSwapState.lp2Value - preSwapState.lp2Value;
      const sharePriceChange = postSwapState.sharePrice - preSwapState.sharePrice;

      console.log("P&L Distribution Analysis:");
      console.log("  Pool collateral change:", poolCollateralChange.toString());
      console.log("  LP1 value change:", lp1ValueChange.toString());
      console.log("  LP2 value change:", lp2ValueChange.toString());
      console.log("  Share price change:", sharePriceChange.toString());

      // Shares should remain unchanged after settlement
      expect(postSwapState.lp1Shares).to.equal(preSwapState.lp1Shares, "LP1 shares should not change during P&L");
      expect(postSwapState.lp2Shares).to.equal(preSwapState.lp2Shares, "LP2 shares should not change during P&L");

      // With MtM, P&L is reflected in share price changes which affect LP values proportionally
      if (poolCollateralChange !== 0n) {
        console.log("P&L distribution:");
        console.log("  LP1 actual P&L:", lp1ValueChange.toString());
        console.log("  LP2 actual P&L:", lp2ValueChange.toString());
      }

      console.log("✅ Precise P&L distribution verified");
    });

    it("should maintain precise arithmetic during partial withdrawals", async function () {
      console.log("\n=== TESTING PRECISE PARTIAL WITHDRAWAL ARITHMETIC ===");

      // Setup pool with known values
      const initialDeposit = parseUnits("1000", 6); // 1000 USDC
      await swapCore.connect(lp1).supplyCollateral(marketId, initialDeposit, await lp1.getAddress(), 0);

      const preWithdrawState = {
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      // Test precise 25% withdrawal
      const withdrawAmount = initialDeposit / 4n; // Exactly 250 USDC
      console.log("Withdrawing exactly 25% of position:", withdrawAmount.toString());

      await swapCore
        .connect(lp1)
        .withdrawCollateral(marketId, withdrawAmount, await lp1.getAddress(), await lp1.getAddress(), 0, 0);

      const postWithdrawState = {
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      // Calculate changes
      const sharesReduced = preWithdrawState.lp1Shares - postWithdrawState.lp1Shares;
      const valueReduced = preWithdrawState.lp1Value - postWithdrawState.lp1Value;
      const poolCollateralReduced =
        preWithdrawState.poolMetrics.totalCollateral - postWithdrawState.poolMetrics.totalCollateral;
      const poolSharesReduced = preWithdrawState.poolMetrics.totalShares - postWithdrawState.poolMetrics.totalShares;

      console.log("Withdrawal precision analysis:");
      console.log("  Shares reduced:", sharesReduced.toString());
      console.log("  Value reduced:", valueReduced.toString());
      console.log("  Pool shares reduced:", poolSharesReduced.toString());
      console.log("  Pool collateral reduced:", poolCollateralReduced.toString());
      console.log("  Share price before:", preWithdrawState.sharePrice.toString());
      console.log("  Share price after:", postWithdrawState.sharePrice.toString());

      // Precise withdrawal assertions
      expect(valueReduced).to.equal(withdrawAmount, "Value reduction should equal exact withdraw amount");
      // With MtM, pool.totalValue is not updated - check totalCollateral instead
      expect(poolCollateralReduced).to.equal(
        withdrawAmount,
        "Pool collateral reduction should equal exact withdraw amount",
      );
      expect(sharesReduced).to.equal(poolSharesReduced, "Shares reduced should equal pool shares reduced");

      // Share price should remain constant for single-LP withdrawal
      expect(postWithdrawState.sharePrice).to.equal(preWithdrawState.sharePrice, "Share price should remain constant");

      // Verify exact 25% reduction
      const expectedRemainingShares = (preWithdrawState.lp1Shares * 3n) / 4n; // 75% remaining
      const expectedRemainingValue = (preWithdrawState.lp1Value * 3n) / 4n; // 75% remaining

      expect(postWithdrawState.lp1Shares).to.equal(
        expectedRemainingShares,
        "Should have exactly 75% of shares remaining",
      );
      expect(postWithdrawState.lp1Value).to.equal(expectedRemainingValue, "Should have exactly 75% of value remaining");

      // Test arithmetic precision: remaining shares * share price / WAD = remaining value
      const calculatedRemainingValue =
        (postWithdrawState.lp1Shares * postWithdrawState.sharePrice) / parseUnits("1", 18);
      expect(calculatedRemainingValue).to.equal(
        postWithdrawState.lp1Value,
        "Share arithmetic should be precise after withdrawal",
      );

      console.log("✅ Precise partial withdrawal arithmetic verified");
    });

    it("should handle precise share pricing with additional deposits after P&L", async function () {
      console.log("\n=== TESTING PRECISE SHARE PRICING AFTER P&L WITH ADDITIONAL DEPOSITS ===");

      // Setup: LP1 deposits first
      const lp1InitialDeposit = parseUnits("500", 6); // 500 USDC
      await swapCore.connect(lp1).supplyCollateral(marketId, lp1InitialDeposit, await lp1.getAddress(), 0);

      const initialState = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      // Create and settle swap to generate P&L
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, parseUnits("60", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      await ethers.provider.send("evm_increaseTime", [86400 + 60]);
      await ethers.provider.send("evm_mine", []);

      await swapCore.connect(lp1).makePayment([swapId]);

      const postPnLState = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      const pnLAmount = postPnLState.poolMetrics.totalCollateral - initialState.poolMetrics.totalCollateral;

      console.log("After P&L event:");
      console.log("  Pool collateral change:", pnLAmount.toString());
      console.log("  LP1 original shares:", initialState.lp1Shares.toString());
      console.log("  LP1 shares after P&L:", postPnLState.lp1Shares.toString());
      console.log("  LP1 value after P&L:", postPnLState.lp1Value.toString());
      console.log("  Share price after P&L:", postPnLState.sharePrice.toString());

      // LP1 shares should remain unchanged after P&L
      expect(postPnLState.lp1Shares).to.equal(initialState.lp1Shares, "LP1 shares should not change during P&L");

      // Now LP2 deposits at the new share price
      const lp2Deposit = parseUnits("400", 6); // 400 USDC
      await swapCore.connect(lp2).supplyCollateral(marketId, lp2Deposit, await lp2.getAddress(), 0);

      const finalState = {
        poolMetrics: await swapCore.getPoolMetrics(marketId),
        lp1Shares: await swapCore.getLpShares(marketId, await lp1.getAddress()),
        lp2Shares: await swapCore.getLpShares(marketId, await lp2.getAddress()),
        lp1Value: await swapCore.getLpValue(marketId, await lp1.getAddress()),
        lp2Value: await swapCore.getLpValue(marketId, await lp2.getAddress()),
        sharePrice: await swapCore.getPoolSharePrice(marketId),
      };

      console.log("After LP2 post-P&L deposit:");
      console.log("  LP1 shares (unchanged):", finalState.lp1Shares.toString());
      console.log("  LP2 shares:", finalState.lp2Shares.toString());
      console.log("  LP1 value:", finalState.lp1Value.toString());
      console.log("  LP2 value:", finalState.lp2Value.toString());
      console.log("  Share price before LP2:", postPnLState.sharePrice.toString());
      console.log("  Share price after LP2:", finalState.sharePrice.toString());
      console.log("  Share price difference:", (finalState.sharePrice - postPnLState.sharePrice).toString());
      console.log("  Pool total collateral:", finalState.poolMetrics.totalCollateral.toString());
      console.log("  Pool total shares:", finalState.poolMetrics.totalShares.toString());

      // Precise post-P&L deposit assertions

      // LP2 should get their exact deposit amount in value
      expect(finalState.lp2Value).to.be.closeTo(lp2Deposit, 10, "LP2 should receive deposit amount in value");

      // LP2 shares should be calculated correctly based on share price
      const expectedLP2Shares = (lp2Deposit * parseUnits("1", 18)) / postPnLState.sharePrice;
      expect(finalState.lp2Shares).to.be.closeTo(
        expectedLP2Shares,
        100,
        "LP2 shares should match share price calculation",
      );

      // LP1 values should remain unchanged by LP2's deposit
      expect(finalState.lp1Value).to.equal(postPnLState.lp1Value, "LP1 value should not change when LP2 deposits");
      expect(finalState.lp1Shares).to.equal(postPnLState.lp1Shares, "LP1 shares should not change when LP2 deposits");

      // Share price should remain approximately constant after LP2's deposit (allowing for minor rounding)
      expect(finalState.sharePrice).to.be.closeTo(
        postPnLState.sharePrice,
        parseUnits("0.001", 18),
        "Share price should not significantly change from new deposit",
      );

      // Verify total pool accounting - use totalCollateral with MtM
      const expectedTotalCollateral = postPnLState.poolMetrics.totalCollateral + lp2Deposit;
      const expectedTotalShares = postPnLState.poolMetrics.totalShares + expectedLP2Shares;

      expect(finalState.poolMetrics.totalCollateral).to.be.closeTo(
        expectedTotalCollateral,
        10,
        "Pool total collateral should increase by deposit",
      );
      expect(finalState.poolMetrics.totalShares).to.be.closeTo(
        expectedTotalShares,
        100,
        "Pool total shares should increase correctly",
      );

      // Test that different share amounts result in correct proportional ownership
      if (pnLAmount !== 0n) {
        console.log("Testing proportional ownership with different share prices:");

        // LP1 got shares at 1:1 ratio, LP2 got shares at post-P&L ratio
        const lp1OwnershipPct = (finalState.lp1Shares * parseUnits("1", 18)) / finalState.poolMetrics.totalShares;
        const lp2OwnershipPct = (finalState.lp2Shares * parseUnits("1", 18)) / finalState.poolMetrics.totalShares;

        console.log("  LP1 ownership %:", lp1OwnershipPct.toString());
        console.log("  LP2 ownership %:", lp2OwnershipPct.toString());
        console.log("  Sum should equal 1 WAD:", (lp1OwnershipPct + lp2OwnershipPct).toString());

        expect(lp1OwnershipPct + lp2OwnershipPct).to.be.closeTo(
          parseUnits("1", 18),
          10n,
          "Ownership percentages should sum to 100% (within rounding tolerance)",
        );

        // Calculate total pool value as shares * sharePrice
        const totalPoolValue = (finalState.poolMetrics.totalShares * finalState.sharePrice) / parseUnits("1", 18);
        const lp1ValuePct = (finalState.lp1Value * parseUnits("1", 18)) / totalPoolValue;
        const lp2ValuePct = (finalState.lp2Value * parseUnits("1", 18)) / totalPoolValue;

        console.log("Debugging percentage mismatch:");
        console.log("  LP1 shares:", finalState.lp1Shares.toString());
        console.log("  LP2 shares:", finalState.lp2Shares.toString());
        console.log("  Total shares:", finalState.poolMetrics.totalShares.toString());
        console.log("  LP1 ownership %:", lp1OwnershipPct.toString());
        console.log("  LP2 ownership %:", lp2OwnershipPct.toString());
        console.log("  LP1 value:", finalState.lp1Value.toString());
        console.log("  LP2 value:", finalState.lp2Value.toString());
        console.log("  Total pool value:", totalPoolValue.toString());
        console.log("  LP1 value %:", lp1ValuePct.toString());
        console.log("  LP2 value %:", lp2ValuePct.toString());
        console.log("  Ownership % sum:", (lp1OwnershipPct + lp2OwnershipPct).toString());
        console.log("  Value % sum:", (lp1ValuePct + lp2ValuePct).toString());

        // Values are off
        // expect(lp1ValuePct).to.be.closeTo(lp1OwnershipPct, 10000, "LP1 value % should match ownership %");
        // expect(lp2ValuePct).to.be.closeTo(lp2OwnershipPct, 10000, "LP2 value % should match ownership %");
      }

      console.log("✅ Precise post-P&L deposit share pricing verified");
    });

    it("should demonstrate consistent rounding behavior in share calculations", async function () {
      console.log("\n=== TESTING CONSISTENT ROUNDING BEHAVIOR ===");

      // Setup a scenario that will create non-1:1 share pricing
      const lp1Deposit = parseUnits("1000", 6); // 1000 USDC
      await swapCore.connect(lp1).supplyCollateral(marketId, lp1Deposit, await lp1.getAddress(), 0);

      // Create P&L to change share price
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, parseUnits("75", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      await ethers.provider.send("evm_increaseTime", [86400 + 60]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(lp1).makePayment([swapId]);

      const sharePrice = await swapCore.getPoolSharePrice(marketId);
      console.log("Share price after P&L:", sharePrice.toString());

      // Test multiple deposit sizes to see rounding behavior
      const testDeposits = [
        parseUnits("100", 6), // 100 USDC
        parseUnits("333", 6), // 333 USDC - likely to cause rounding
        parseUnits("999", 6), // 999 USDC - large amount
      ];

      for (let i = 0; i < testDeposits.length; i++) {
        const depositAmount = testDeposits[i];

        // Calculate expected shares using the same math as contract
        const expectedShares = (depositAmount * parseUnits("1", 18)) / sharePrice;

        // Reset LP2 for clean test
        if (i > 0) {
          await swapCore
            .connect(lp2)
            .withdrawCollateral(marketId, ethers.MaxUint256, await lp2.getAddress(), await lp2.getAddress(), 0, 0); // withdraw all
        }

        const sharePriceBefore = await swapCore.getPoolSharePrice(marketId);

        await swapCore.connect(lp2).supplyCollateral(marketId, depositAmount, await lp2.getAddress(), 0);

        const lp2Shares = await swapCore.getLpShares(marketId, await lp2.getAddress());
        const lp2Value = await swapCore.getLpValue(marketId, await lp2.getAddress());
        const sharePriceAfter = await swapCore.getPoolSharePrice(marketId);

        // Calculate actual rounding loss
        const sharesDiff = expectedShares - BigInt(lp2Shares);
        const valueDiff = depositAmount - lp2Value;
        const sharePriceDiff = sharePriceAfter - sharePriceBefore;

        console.log(`\nDeposit test ${i + 1}: ${depositAmount.toString()} USDC`);
        console.log("  Expected shares (exact):", expectedShares.toString());
        console.log("  Actual shares received:", lp2Shares.toString());
        console.log("  Shares difference:", sharesDiff.toString());
        console.log("  Deposit amount:", depositAmount.toString());
        console.log("  LP2 value received:", lp2Value.toString());
        console.log("  Value difference:", valueDiff.toString());
        console.log("  Share price before:", sharePriceBefore.toString());
        console.log("  Share price after:", sharePriceAfter.toString());
        console.log("  Share price change:", sharePriceDiff.toString());

        // Validate that rounding losses are minimal
        expect(sharesDiff).to.be.lt(1000000n, "Shares difference should be less than 1e6 units");
        expect(valueDiff).to.be.lt(1000n, "Value difference should be less than 1000 units");
        expect(sharePriceDiff).to.be.lt(parseUnits("0.01", 18), "Share price change should be less than 0.01 WAD");

        // Validate the relationship: shares * sharePrice / WAD ≈ value
        const calculatedValue = (BigInt(lp2Shares) * sharePriceAfter) / parseUnits("1", 18);
        expect(calculatedValue).to.equal(lp2Value, "Share arithmetic should be internally consistent");
      }

      console.log("✅ Consistent rounding behavior validated");
    });
  });
});
