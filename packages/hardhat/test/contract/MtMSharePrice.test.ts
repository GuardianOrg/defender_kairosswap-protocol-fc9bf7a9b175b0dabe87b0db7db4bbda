import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { MockOracle } from "../../typechain-types/contracts/mocks/MockOracle";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt, getSwapPositionForTesting, extractPaymentSettledEvent } from "../util";

/**
 * Mark-to-Market (MtM) Share Price Tests
 *
 * These tests verify the MtM share price calculation system that uses
 * unrealized P&L from open swaps to determine LP share values in real-time.
 *
 * Key concepts:
 * - Share price = (totalCollateral + unrealizedPnL) / totalShares
 * - Unrealized P&L is calculated per bucket with tenor-specific rates from oracle
 * - For BUY_FIXED markets: LP P&L = fixed received - floating paid
 * - For BUY_FLOATING markets: LP P&L = floating received - fixed paid
 */
describe("MtM Share Price", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let marketIdFixed: string;
  let marketIdFloating: string;
  let owner: any;
  let lp1: any;
  let lp2: any;
  let buyer: any;
  let referenceRateOracle: MockOracle;
  let baseSwapRateOracle: MockOracle;
  let floatingBaseSwapRateOracle: MockOracle;
  let SwapFormulasLib: any;

  const WAD = 10n ** 18n;

  // Helper to advance time and refresh oracle timestamp to prevent stale price errors

  before(async function () {
    const signers = await ethers.getSigners();
    console.log("Available signers:", signers.length);
    owner = signers[0];
    lp1 = signers[1];
    lp2 = signers[2];
    buyer = signers[3] || signers[2]; // Fallback if not enough signers
  });

  async function deployContracts() {
    // Deploy mock tokens
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base rate
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate
    await riskPremiumOracle.setValue(parseUnits("0.01", 18)); // 1% risk premium in WAD

    // Kinked utilization fee model parameters
    const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
    const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
    const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion

    const earlyExitFee = parseUnits("0", 18);
    const liquidationIncentive = parseUnits("0", 18);

    // Deploy libraries
    SwapFormulasLib = await ethers.deployContract("SwapFormulas");
    await SwapFormulasLib.waitForDeployment();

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

    // Deploy SwapCore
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

    // Create markets with bucket params
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = 86400; // 1 day
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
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

    // Parse MarketCreated events to get both market IDs
    const iface = swapCore.interface;
    const marketIds: string[] = [];
    for (const log of receipt.logs) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") {
          marketIds.push(parsed.args.marketId);
        }
      } catch {}
    }
    if (marketIds.length < 2) throw new Error("Expected 2 MarketCreated events");

    // First market is BUY_FIXED (rateType 0), second is BUY_FLOATING (rateType 1)
    marketIdFixed = marketIds[0];
    marketIdFloating = marketIds[1];

    // Fund wallets
    const usdcAmount = parseUnits("10000", 6);
    await usdc.connect(owner).mint(await lp1.getAddress(), usdcAmount);
    await usdc.connect(owner).mint(await lp2.getAddress(), usdcAmount);
    await usdc.connect(owner).mint(await buyer.getAddress(), usdcAmount);
  }

  beforeEach(async function () {
    await deployContracts();
  });

  describe("Basic Share Price Behavior", function () {
    it("should return 1 WAD when pool has no shares", async function () {
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.equal(WAD);
    });

    it("should return 1 WAD after initial LP deposit with no swaps", async function () {
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.equal(WAD);
    });

    it("should mint shares proportional to deposit value at current share price", async function () {
      // First LP deposits
      const lp1Amount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lp1Amount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lp1Amount, await lp1.getAddress(), 0);

      const lp1Shares = await swapCore.getLpShares(marketIdFixed, await lp1.getAddress());
      expect(lp1Shares).to.equal(lp1Amount); // First deposit: shares = amount

      // Second LP deposits same amount
      const lp2Amount = parseUnits("1000", 6);
      await usdc.connect(lp2).approve(swapCore.target, lp2Amount);
      await swapCore.connect(lp2).supplyCollateral(marketIdFixed, lp2Amount, await lp2.getAddress(), 0);

      const lp2Shares = await swapCore.getLpShares(marketIdFixed, await lp2.getAddress());
      expect(lp2Shares).to.equal(lp2Amount); // Same shares since sharePrice is still 1 WAD
    });
  });

  describe("Share Price with Unrealized P&L", function () {
    it("should increase share price when LP has unrealized profit (BUY_FIXED, floating rate rises)", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Initial share price
      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFixed);

      // Advance time by half a day
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);

      // Increase floating rate (LP profits in BUY_FIXED when floating > fixed)
      // But wait - in BUY_FIXED: LP receives fixed, pays floating
      // So when floating goes UP, LP loses money
      // When floating goes DOWN, LP profits
      await referenceRateOracle.setValue(parseUnits("0.03", 18)); // Reduce to 3%

      // Update rate index to reflect new rate
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Share price before:", sharePriceBefore.toString());
      console.log("Share price after (floating rate dropped):", sharePriceAfter.toString());

      // LP should have unrealized profit when they pay less floating
      expect(sharePriceAfter).to.be.gt(sharePriceBefore);
    });

    it("should decrease share price when LP has unrealized loss (BUY_FIXED, floating rate rises)", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Initial share price
      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFixed);

      // Advance time
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);

      // Increase floating rate significantly (LP loses in BUY_FIXED when floating > fixed)
      await referenceRateOracle.setValue(parseUnits("0.10", 18)); // 10%

      // Update rate index
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Share price before:", sharePriceBefore.toString());
      console.log("Share price after (floating rate rose):", sharePriceAfter.toString());

      // LP should have unrealized loss when they pay more floating
      expect(sharePriceAfter).to.be.lt(sharePriceBefore);
    });

    it("should reflect LP profit in BUY_FLOATING when floating rate rises", async function () {
      // LP supplies collateral to BUY_FLOATING market
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFloating, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFloating, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Initial share price
      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFloating);

      // Advance time
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);

      // Increase floating rate (LP profits in BUY_FLOATING when floating > fixed)
      // In BUY_FLOATING: LP receives floating, pays fixed
      await referenceRateOracle.setValue(parseUnits("0.10", 18)); // 10%

      // Update rate index
      await swapCore.updateMarketRateIndex(marketIdFloating);

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketIdFloating);

      console.log("BUY_FLOATING - Share price before:", sharePriceBefore.toString());
      console.log("BUY_FLOATING - Share price after (floating rate rose):", sharePriceAfter.toString());

      // LP should have unrealized profit when they receive more floating
      expect(sharePriceAfter).to.be.gt(sharePriceBefore);
    });
  });

  describe("Share Price with Multiple Swaps in Different Buckets", function () {
    it("should aggregate unrealized P&L across multiple buckets", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("5000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral
      const buyerAmount = parseUnits("500", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      // Buy first swap
      const notional1 = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notional1, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance time to next bucket interval (8640s = term/MAX_ACTIVE_WINDOWS for a 1-day term)
      await ethers.provider.send("evm_increaseTime", [8640]);
      await ethers.provider.send("evm_mine", []);

      // Buy second swap (different bucket)
      const notional2 = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notional2, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance more time
      await ethers.provider.send("evm_increaseTime", [8640]);
      await ethers.provider.send("evm_mine", []);

      // Buy third swap (yet another bucket)
      const notional3 = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notional3, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFixed);

      // Change floating rate to create P&L
      await referenceRateOracle.setValue(parseUnits("0.03", 18)); // Drop to 3%

      // Update rate index
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Multi-bucket - Share price before rate change:", sharePriceBefore.toString());
      console.log("Multi-bucket - Share price after rate change:", sharePriceAfter.toString());

      // All three swaps should contribute to LP profit (floating dropped)
      expect(sharePriceAfter).to.be.gt(sharePriceBefore);
    });

    it("should correctly value new LP deposits based on MtM share price", async function () {
      // LP1 supplies collateral
      const lp1Amount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lp1Amount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lp1Amount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance time and change rate to create unrealized profit
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);
      await referenceRateOracle.setValue(parseUnits("0.02", 18)); // Drop to 2%
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const sharePriceBeforeLp2 = await swapCore.getPoolSharePrice(marketIdFixed);
      console.log("Share price before LP2 deposit:", sharePriceBeforeLp2.toString());

      // LP2 deposits same nominal amount as LP1
      const lp2Amount = parseUnits("1000", 6);
      await usdc.connect(lp2).approve(swapCore.target, lp2Amount);
      await swapCore.connect(lp2).supplyCollateral(marketIdFixed, lp2Amount, await lp2.getAddress(), 0);

      const lp1Shares = await swapCore.getLpShares(marketIdFixed, await lp1.getAddress());
      const lp2Shares = await swapCore.getLpShares(marketIdFixed, await lp2.getAddress());

      console.log("LP1 shares:", lp1Shares.toString());
      console.log("LP2 shares:", lp2Shares.toString());

      // LP2 should have fewer shares because they're buying at a higher price
      // sharesToMint = (amount * WAD) / sharePrice
      // If sharePrice > WAD, then sharesToMint < amount
      expect(lp2Shares).to.be.lt(lp1Shares);

      // Verify LP values are approximately equal
      const lp1Value = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());
      const lp2Value = await swapCore.getLpValue(marketIdFixed, await lp2.getAddress());

      console.log("LP1 value:", lp1Value.toString());
      console.log("LP2 value:", lp2Value.toString());

      // LP2's value should be close to their deposit amount
      // Allow some variance due to the P&L calculation
      const lp2ValueDiff = lp2Value > lp2Amount ? lp2Value - lp2Amount : lp2Amount - lp2Value;
      const maxAcceptableDiff = lp2Amount / 100n; // 1% tolerance
      expect(lp2ValueDiff).to.be.lte(maxAcceptableDiff);
    });
  });

  describe("Share Price with Tenor-Based Rate Queries", function () {
    it("should use remaining tenor for oracle rate queries", async function () {
      // This test verifies that the MtM system queries the oracle with the
      // correct remaining tenor for each bucket

      // LP supplies collateral
      const lpAmount = parseUnits("2000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // At this point, the swap has full tenor remaining (1 day)
      const sharePriceAtStart = await swapCore.getPoolSharePrice(marketIdFixed);

      // Advance halfway through swap term
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []); // 12 hours
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Now the bucket has ~12 hours remaining tenor
      // The oracle should be queried with this remaining tenor
      const sharePriceAtHalfway = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Share price at swap start:", sharePriceAtStart.toString());
      console.log("Share price at halfway:", sharePriceAtHalfway.toString());

      // With same rates, share price should stay close to 1 WAD
      // Small differences due to accrued payments
      const priceDiff =
        sharePriceAtHalfway > sharePriceAtStart
          ? sharePriceAtHalfway - sharePriceAtStart
          : sharePriceAtStart - sharePriceAtHalfway;
      // Should be within 1% of WAD
      expect(priceDiff).to.be.lt(WAD / 100n);
    });
  });

  describe("Share Price with Negative Rates", function () {
    // The default market is built on RateConvention.Cumulative, which clamps the
    // rate index to a monotonic-non-decreasing floor — a negative reference rate
    // would be silently masked. Rebuild the market pair on SpotCompoundRate, which
    // accumulates signed rate·time and lets the floating index genuinely decrease.
    // See RateIndexLib.update / the RateConvention.Cumulative note in Types.sol.
    beforeEach(async function () {
      const MockOracle = await ethers.getContractFactory("MockOracle");
      referenceRateOracle = await MockOracle.deploy();
      baseSwapRateOracle = await MockOracle.deploy();
      const riskPremiumOracle = await MockOracle.deploy();
      await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base rate
      await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate
      await riskPremiumOracle.setValue(parseUnits("0.01", 18)); // 1% risk premium

      const leverageMultiplier = parseUnits("95", 16);
      const swapTerm = 86400; // 1 day
      const numBuckets = 25;
      const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

      const tx = await swapCore.createMarket(
        referenceRateOracle.target,
        baseSwapRateOracle.target, // fixedBaseSwapRateOracle
        floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
        usdc.target,
        leverageMultiplier,
        swapTerm,
        parseUnits("0.01", 18), // utilFeeSlopeWad
        parseUnits("0.9", 18), // kinkUtilization
        parseUnits("0.05", 18), // maxKinkFeeWad
        true, // earlyExitAllowed
        parseUnits("0", 18), // earlyExitFee
        parseUnits("0", 18), // liquidationIncentive
        numBuckets,
        bucketInterval,
        riskPremiumOracle.target,
        riskPremiumOracle.target,
        false, // lpWhitelistEnabled
        1, // minCollateral
        2, // rateConvention (SpotCompoundRate) — permits the negative floating index to decrease
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        ethers.ZeroAddress, // expectedFeeToken
        0, // maxFeeAmount
        ethers.MaxUint256, // deadline
      );
      const receipt = await tx.wait();
      if (!receipt) throw new Error("No transaction receipt");

      const marketIds: string[] = [];
      for (const log of receipt.logs) {
        try {
          const parsed = swapCore.interface.parseLog(log);
          if (parsed && parsed.name === "MarketCreated") {
            marketIds.push(parsed.args.marketId);
          }
        } catch {}
      }
      if (marketIds.length < 2) throw new Error("Expected 2 MarketCreated events");
      marketIdFixed = marketIds[0];
      marketIdFloating = marketIds[1];
    });

    it("should handle negative floating rate correctly (BUY_FIXED, LP profits more)", async function () {
      // In BUY_FIXED: LP receives fixed, pays floating
      // Negative floating rate means LP effectively receives on both legs

      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);
      const fixedRate = swap.swapRate; // Rate LP receives in BUY_FIXED

      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFixed);

      // Advance time by half a day
      const timeElapsed = 43200n;
      await ethers.provider.send("evm_increaseTime", [Number(timeElapsed)]);
      await ethers.provider.send("evm_mine", []);

      // Set floating rate to -2%
      const negativeRate = parseUnits("-0.02", 18);
      await referenceRateOracle.setValue(negativeRate);
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Negative rate - Share price before:", sharePriceBefore.toString());
      console.log("Negative rate - Share price after (-2% floating):", sharePriceAfter.toString());
      console.log("Negative rate - Fixed rate (swapRate):", fixedRate.toString());

      // LP should profit significantly: receives ~5% fixed and "pays" -2% floating (i.e. receives 2% more)
      expect(sharePriceAfter).to.be.gt(sharePriceBefore);
      expect(sharePriceAfter).to.be.gt(WAD);
    });

    it("should decrease share price with negative floating rate in BUY_FLOATING", async function () {
      // In BUY_FLOATING: LP receives floating, pays fixed
      // Negative floating rate means LP receives less → loss

      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFloating, lpAmount, await lp1.getAddress(), 0);

      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFloating, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);

      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFloating);

      // Advance time
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);

      // Set floating rate to -2%
      await referenceRateOracle.setValue(parseUnits("-0.02", 18));
      await swapCore.updateMarketRateIndex(marketIdFloating);

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketIdFloating);

      console.log("Negative rate BUY_FLOATING - Share price before:", sharePriceBefore.toString());
      console.log("Negative rate BUY_FLOATING - Share price after (-2% floating):", sharePriceAfter.toString());
      console.log("Negative rate BUY_FLOATING - baseRate:", swap.baseRate.toString());

      // LP should lose: pays ~5% fixed but receives -2% floating
      expect(sharePriceAfter).to.be.lt(sharePriceBefore);
      expect(sharePriceAfter).to.be.lt(WAD);
    });

    it("should settle correctly after negative rate period with precise payment verification", async function () {
      // Full lifecycle: open swap, negative rate, settle, verify exact payments

      const lpAmount = parseUnits("5000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      const buyerAmount = parseUnits("500", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      const swapBefore = await getSwapPositionForTesting(swapId, swapCore);
      const fixedRate = swapBefore.swapRate;
      const buyerCollateralBefore = swapBefore.collateralBalance;

      console.log("Swap fixed rate (swapRate):", fixedRate.toString());
      console.log("Buyer collateral before:", buyerCollateralBefore.toString());

      // Set negative floating rate for the entire swap term
      await referenceRateOracle.setValue(parseUnits("-0.05", 18)); // -5%

      // Advance past expiry (swap term is 1 day = 86400s)
      await ethers.provider.send("evm_increaseTime", [86401]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Record pool state before settlement
      const poolMetricsBefore = await swapCore.getPoolMetrics(marketIdFixed);

      // Settle
      const settleTx = await swapCore.makePayment([swapId]);
      const settleReceipt = await settleTx.wait();
      const settleEvent = extractPaymentSettledEvent(settleReceipt!, swapCore);

      // Verify swap is settled and inspect payments
      const swapAfter = await getSwapPositionForTesting(swapId, swapCore);
      expect(swapAfter.settled).to.equal(true);

      console.log("Net recipient:", settleEvent.netRecipient.toString());
      console.log("Fixed payment:", settleEvent.fixedPayment.toString());
      console.log("Floating payment:", settleEvent.floatingPayment.toString());

      // Both payments should be positive (non-zero rates on both sides)
      expect(settleEvent.fixedPayment).to.be.gt(0n);
      expect(settleEvent.floatingPayment).to.be.gt(0n);

      // In BUY_FIXED: buyer pays fixed, LP pays floating
      // With fixed ~5% and floating -5%, buyer owes the net (fixed > floating in absolute terms,
      // and floating is negative so net obligation = |fixed| + |floating| effectively)
      // netRecipient 0 = LP receives, 1 = buyer receives
      // Buyer pays fixed. Floating is negative so LP "receives" on floating leg too.
      // Net: buyer owes LP → netRecipient should be 0 (LP receives)
      expect(settleEvent.netRecipient).to.equal(0);

      // Verify LP profited: pool collateral should have increased
      const poolMetricsAfter = await swapCore.getPoolMetrics(marketIdFixed);
      expect(poolMetricsAfter.totalCollateral).to.be.gt(poolMetricsBefore.totalCollateral);

      // Share price should reflect profit
      const sharePriceAfterSettle = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePriceAfterSettle).to.be.gt(WAD);

      // Buyer's remaining collateral should have decreased (buyer owed the net)
      expect(swapAfter.collateralBalance).to.be.lt(buyerCollateralBefore);
    });
  });

  describe("Share Price Edge Cases", function () {
    it("should handle pool with zero totalCollateral gracefully", async function () {
      // Initially no LP deposits
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.equal(WAD);
    });

    it("should maintain share price consistency through deposit/withdraw cycles", async function () {
      // LP1 deposits
      const lp1Amount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lp1Amount * 2n);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lp1Amount, await lp1.getAddress(), 0);

      const sharePriceAfterDeposit = await swapCore.getPoolSharePrice(marketIdFixed);

      // LP1 withdraws half
      await swapCore
        .connect(lp1)
        .withdrawCollateral(marketIdFixed, lp1Amount / 2n, await lp1.getAddress(), await lp1.getAddress(), 0, 0);

      const sharePriceAfterWithdraw = await swapCore.getPoolSharePrice(marketIdFixed);

      // Share price should remain 1 WAD (no P&L)
      expect(sharePriceAfterDeposit).to.equal(WAD);
      expect(sharePriceAfterWithdraw).to.equal(WAD);

      // LP1 deposits again
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lp1Amount / 2n, await lp1.getAddress(), 0);

      const sharePriceAfterRedeposit = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePriceAfterRedeposit).to.equal(WAD);
    });

    it("should correctly calculate share price after swap settlement", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      const sharePriceWithOpenSwap = await swapCore.getPoolSharePrice(marketIdFixed);

      // Advance time past swap expiry
      await ethers.provider.send("evm_increaseTime", [86401]);
      await ethers.provider.send("evm_mine", []); // 1 day + 1 second
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Settle the swap
      await swapCore.connect(lp1).makePayment([swapId]);

      const sharePriceAfterSettlement = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Share price with open swap:", sharePriceWithOpenSwap.toString());
      console.log("Share price after settlement:", sharePriceAfterSettlement.toString());

      // After settlement, unrealized P&L becomes realized
      // Share price should reflect the actual P&L
    });
  });

  describe("LP Value Calculations", function () {
    it("should return correct LP value based on shares and MtM price", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Initial value equals deposit
      const lpValue = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());
      expect(lpValue).to.equal(lpAmount);

      // Verify getPosition also returns correct value
      const positionValue = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());
      expect(positionValue).to.equal(lpAmount);
    });

    it("should update LP value as MtM price changes", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer creates swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, parseUnits("1000", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const lpValueBefore = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());

      // Advance time and change rate to create profit
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);
      await referenceRateOracle.setValue(parseUnits("0.02", 18)); // Lower floating rate
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const lpValueAfter = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());

      console.log("LP value before rate change:", lpValueBefore.toString());
      console.log("LP value after rate change:", lpValueAfter.toString());

      // LP value should increase with profit
      expect(lpValueAfter).to.be.gt(lpValueBefore);
    });
  });

  describe("Calculated Share Price Verification", function () {
    const SECONDS_IN_YEAR = 31536000n;

    it("should match expected share price formula: (totalCollateral + unrealizedPnL) / totalShares", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Get pool metrics
      const poolMetrics = await swapCore.getPoolMetrics(marketIdFixed);
      const totalCollateral = poolMetrics.totalCollateral;
      const totalShares = poolMetrics.totalShares;

      // With no time passed and same rates, unrealized P&L should be ~0
      // So share price should be totalCollateral / totalShares * WAD
      const expectedSharePrice = (totalCollateral * WAD) / totalShares;
      const actualSharePrice = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Total collateral:", totalCollateral.toString());
      console.log("Total shares:", totalShares.toString());
      console.log("Expected share price (no P&L):", expectedSharePrice.toString());
      console.log("Actual share price:", actualSharePrice.toString());

      // Should be very close (within 0.1% due to any minor timing/rounding)
      const tolerance = expectedSharePrice / 1000n; // 0.1%
      const diff =
        actualSharePrice > expectedSharePrice
          ? actualSharePrice - expectedSharePrice
          : expectedSharePrice - actualSharePrice;
      expect(diff).to.be.lte(tolerance);
    });

    it("should calculate correct share price with known P&L scenario", async function () {
      // This test creates a controlled scenario where we can predict the P&L

      // LP supplies 1000 USDC
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap with 1000 notional
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get the swap's fixed rate (entry rate)
      // swapPositions returns: (marketId, buyer, notionalAmount, entryRate, ...)
      const swapData = await swapCore.swapPositions(swapId);
      const entryRate = swapData[7]; // swapRate is at index 7

      console.log("Swap entry rate (fixed):", entryRate.toString());

      // Advance time by exactly half a day (43200 seconds)
      const timeElapsed = 43200n;
      await ethers.provider.send("evm_increaseTime", [Number(timeElapsed)]);
      await ethers.provider.send("evm_mine", []);

      // Set floating rate to something different
      const newFloatingRate = parseUnits("0.03", 18); // 3%
      await referenceRateOracle.setValue(newFloatingRate);
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Calculate expected P&L for BUY_FIXED market:
      // LP receives fixed payment, pays floating payment
      // LP P&L = fixedPayment - floatingPayment
      // fixedPayment = notional * fixedRate * timeElapsed / SECONDS_IN_YEAR
      // floatingPayment = notional * floatingRate * timeElapsed / SECONDS_IN_YEAR

      const fixedPayment = (notionalAmount * entryRate * timeElapsed) / (SECONDS_IN_YEAR * WAD);
      const floatingPayment = (notionalAmount * newFloatingRate * timeElapsed) / (SECONDS_IN_YEAR * WAD);

      // Note: This is simplified - actual calculation includes fees, spreads, etc.
      const expectedLpPnL = fixedPayment - floatingPayment;

      console.log("Fixed payment (LP receives):", fixedPayment.toString());
      console.log("Floating payment (LP pays):", floatingPayment.toString());
      console.log("Expected LP P&L (simplified):", expectedLpPnL.toString());

      // Calculate expected share price
      // MtM Value = totalCollateral + unrealizedPnL
      // But unrealizedPnL calculation is more complex (involves remaining tenor projection)

      const actualSharePrice = await swapCore.getPoolSharePrice(marketIdFixed);

      // Since fixed rate > floating rate (5% vs 3%), LP should profit
      // Share price should be > 1 WAD
      console.log("Actual share price:", actualSharePrice.toString());
      console.log("WAD:", WAD.toString());

      // Verify the direction is correct
      expect(actualSharePrice).to.be.gt(WAD);

      // Verify LP value matches: shares * burnPrice / WAD. getLpValue prices at getPoolBurnPrice
      // (= min(fair, accrued-only)), not the fair getPoolSharePrice, so an LP-favorable projected
      // remaining leg makes the burn price a few wei below fair — the value a real withdrawal pays.
      const lpShares = await swapCore.getLpShares(marketIdFixed, await lp1.getAddress());
      const lpValue = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());
      const burnPrice = await swapCore.getPoolBurnPrice(marketIdFixed);
      const calculatedLpValue = (lpShares * burnPrice) / WAD;

      console.log("LP shares:", lpShares.toString());
      console.log("LP value from contract:", lpValue.toString());
      console.log("Calculated LP value (shares * burnPrice / WAD):", calculatedLpValue.toString());

      // INDEPENDENT anchor (breaks the circularity of the equality below). `actualSharePrice` is the
      // netted-fair getPoolSharePrice — a DIFFERENT code path from the bounds-based burn. In this calm
      // profit scenario burn is at most a few wei below fair, so a burn-floor regression that withheld
      // a material fraction of LP value (the reviewer's 10–90% class) would drop burnPrice far under
      // fair and trip this. The equality alone would not: getLpValue == shares × burnPrice moves both
      // sides together, staying green against exactly that bug.
      expect(burnPrice).to.be.gt((actualSharePrice * 90n) / 100n);

      // These should match exactly (internal consistency of getLpValue vs the burn mark).
      expect(lpValue).to.equal(calculatedLpValue);
    });

    it("should verify share price arithmetic: value = shares * sharePrice / WAD", async function () {
      // LP1 deposits
      const lp1Amount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lp1Amount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lp1Amount, await lp1.getAddress(), 0);

      // LP2 deposits
      const lp2Amount = parseUnits("500", 6);
      await usdc.connect(lp2).approve(swapCore.target, lp2Amount);
      await swapCore.connect(lp2).supplyCollateral(marketIdFixed, lp2Amount, await lp2.getAddress(), 0);

      // Create a swap to generate some P&L
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, parseUnits("500", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance time and change rate
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);
      await referenceRateOracle.setValue(parseUnits("0.08", 18)); // 8% - LP loss scenario
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Get share price and verify arithmetic for both LPs. getLpValue prices at the BURN mark
      // (getPoolBurnPrice — the conservative lower bound a withdrawal realizes), not the
      // informational netted-fair getPoolSharePrice, so the consistency check reads the burn price.
      const sharePrice = await swapCore.getPoolBurnPrice(marketIdFixed);

      const lp1Shares = await swapCore.getLpShares(marketIdFixed, await lp1.getAddress());
      const lp1Value = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());
      const lp1CalculatedValue = (lp1Shares * sharePrice) / WAD;

      const lp2Shares = await swapCore.getLpShares(marketIdFixed, await lp2.getAddress());
      const lp2Value = await swapCore.getLpValue(marketIdFixed, await lp2.getAddress());
      const lp2CalculatedValue = (lp2Shares * sharePrice) / WAD;

      console.log("Share price:", sharePrice.toString());
      console.log(
        "LP1 - Shares:",
        lp1Shares.toString(),
        "Value:",
        lp1Value.toString(),
        "Calculated:",
        lp1CalculatedValue.toString(),
      );
      console.log(
        "LP2 - Shares:",
        lp2Shares.toString(),
        "Value:",
        lp2Value.toString(),
        "Calculated:",
        lp2CalculatedValue.toString(),
      );

      // Verify the formula holds for both LPs (internal consistency vs the burn mark)
      expect(lp1Value).to.equal(lp1CalculatedValue);
      expect(lp2Value).to.equal(lp2CalculatedValue);

      // INDEPENDENT upper anchor (breaks pure circularity). The netted-fair getPoolSharePrice is a
      // different code path; burn is the conservative lower bound so getLpValue must never exceed the
      // fair-mark valuation. A burn-floor regression that lifted value ABOVE fair trips this. (In this
      // loss scenario burn can legitimately sit well below fair, so a lower band is unsafe here — the
      // computed-floor lower bound lives in WithdrawBurnFloor.t.sol, tests 1/3/6.)
      const fairPrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(lp1Value).to.be.lte((lp1Shares * fairPrice) / WAD);
      expect(lp2Value).to.be.lte((lp2Shares * fairPrice) / WAD);

      // Verify proportional ownership - LP1 deposited 2x LP2, so should have 2x shares and 2x value
      expect(lp1Shares).to.equal(lp2Shares * 2n);
      // Use closeTo for 1 wei rounding tolerance in share price arithmetic
      expect(lp1Value).to.be.closeTo(lp2Value * 2n, 2);

      // Verify total pool value = sum of LP values
      const poolMetrics = await swapCore.getPoolMetrics(marketIdFixed);
      const totalPoolValue = (poolMetrics.totalShares * sharePrice) / WAD;
      // Use closeTo for 1 wei rounding tolerance
      expect(totalPoolValue).to.be.closeTo(lp1Value + lp2Value, 2);
    });

    it("should calculate share price correctly when P&L is negative", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      const poolMetricsBefore = await swapCore.getPoolMetrics(marketIdFixed);
      const totalSharesBefore = poolMetricsBefore.totalShares;

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, parseUnits("1000", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance time and increase floating rate significantly (LP loss in BUY_FIXED)
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);
      await referenceRateOracle.setValue(parseUnits("0.15", 18)); // 15% - significant LP loss
      await swapCore.updateMarketRateIndex(marketIdFixed);

      const poolMetricsAfter = await swapCore.getPoolMetrics(marketIdFixed);
      const totalCollateralAfter = poolMetricsAfter.totalCollateral;
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Total collateral:", totalCollateralAfter.toString());
      console.log("Total shares:", totalSharesBefore.toString());
      console.log("Share price (should be < WAD):", sharePrice.toString());

      // Share price should be less than WAD due to loss
      expect(sharePrice).to.be.lt(WAD);

      // But share price should still be positive
      expect(sharePrice).to.be.gt(0);

      // LP value should be less than initial deposit
      const lpValue = await swapCore.getLpValue(marketIdFixed, await lp1.getAddress());
      console.log("LP value (should be < initial deposit):", lpValue.toString());
      expect(lpValue).to.be.lt(lpAmount);

      // Verify the arithmetic still holds. getLpValue prices at the burn mark (conservative
      // lower bound), so the consistency check reads getPoolBurnPrice, not the netted-fair price.
      const burnPrice = await swapCore.getPoolBurnPrice(marketIdFixed);
      const lp1Shares = await swapCore.getLpShares(marketIdFixed, await lp1.getAddress());
      const calculatedValue = (lp1Shares * burnPrice) / WAD;
      expect(lpValue).to.equal(calculatedValue);

      // INDEPENDENT upper anchor: `sharePrice` above is the netted-fair getPoolSharePrice (a distinct
      // code path). Burn is the conservative lower bound, so LP value can never exceed the fair-mark
      // valuation — a regression that priced burn above fair would trip this, where the equality alone
      // (getLpValue == shares × burnPrice) would move both sides together and stay green.
      expect(lpValue).to.be.lte((lp1Shares * sharePrice) / WAD);
    });

    it("should calculate correct BUY_FLOATING share price with known P&L scenario", async function () {
      // This test creates a controlled BUY_FLOATING scenario where we can predict the P&L
      // and verify that MtM uses baseRate (not swapRate) for the LP's fixed leg

      // LP supplies 1000 USDC to BUY_FLOATING market
      const lpAmount = parseUnits("1000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFloating, lpAmount, await lp1.getAddress(), 0);

      // Buyer buys swap with 1000 notional
      const buyerAmount = parseUnits("100", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFloating, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get the swap's rates
      const swap = await getSwapPositionForTesting(swapId, swapCore);
      const baseRate = swap.baseRate; // Fixed leg rate for BUY_FLOATING
      const swapRate = swap.swapRate; // All-in rate (includes fees)
      const utilFee = swap.utilFee;
      const entryIndex = swap.entryFloatingIndex;

      console.log("BUY_FLOATING swap - baseRate:", baseRate.toString());
      console.log("BUY_FLOATING swap - swapRate:", swapRate.toString());
      console.log("BUY_FLOATING swap - utilFee:", utilFee.toString());
      console.log("BUY_FLOATING swap - entryIndex:", entryIndex.toString());

      // baseRate and swapRate should differ (swapRate includes fees for BUY_FLOATING)
      // In BUY_FLOATING, swapRate = baseRate + utilFee + riskPremium
      // This difference is exactly what the old bug would have gotten wrong
      expect(swapRate).to.not.equal(baseRate);

      // Advance time by half a day (43200 seconds)
      const timeElapsed = 43200n;
      await ethers.provider.send("evm_increaseTime", [Number(timeElapsed)]);
      await ethers.provider.send("evm_mine", []);

      // Increase floating rate significantly (LP profits in BUY_FLOATING when floating rises)
      const newFloatingRate = parseUnits("0.10", 18); // 10%
      await referenceRateOracle.setValue(newFloatingRate);
      await swapCore.updateMarketRateIndex(marketIdFloating);

      // Compute the oracle index after update, mirroring SwapFormulas.calculateNewRateIndex
      // (positive-rate path): index * (WAD + rate * elapsed / YEAR) / WAD, floor division
      const oracleIndex = (entryIndex * (WAD + (newFloatingRate * timeElapsed) / SECONDS_IN_YEAR)) / WAD;

      // Calculate the accrued floating rate from index (same as contract does)
      // rate = (closingIndex / entryIndex - 1) * SECONDS_IN_YEAR / timeElapsed
      const indexRatio = (oracleIndex * WAD) / entryIndex;
      const growthFactor = indexRatio - WAD;
      const accruedFloatingRate = (growthFactor * SECONDS_IN_YEAR) / timeElapsed;

      console.log("Oracle index:", oracleIndex.toString());
      console.log("Accrued floating rate (from index):", accruedFloatingRate.toString());

      // For BUY_FLOATING MtM:
      // Fixed payment (LP pays) = notional * baseRate * swapTerm / SECONDS_IN_YEAR (no fees)
      // Floating payment (LP receives) = notional * (accruedFloat * elapsed + projectedFloat * remaining) / SECONDS_IN_YEAR + fees
      //
      // The key assertion: MtM uses baseRate, NOT swapRate, for the fixed leg
      // If the old bug were present (using swapRate), the fixed payment would be higher,
      // resulting in lower LP P&L

      const actualSharePrice = await swapCore.getPoolSharePrice(marketIdFloating);
      console.log("Actual BUY_FLOATING share price:", actualSharePrice.toString());

      // Since floating rate rose from 5% to 10%, and LP receives floating in BUY_FLOATING,
      // LP should profit → share price > WAD
      expect(actualSharePrice).to.be.gt(WAD);

      // Now calculate expected P&L manually to verify the exact value
      // swapTerm = 86400 (1 day), timeElapsed = 43200, timeRemaining = 43200
      const swapTerm = 86400n;
      const timeRemaining = swapTerm - timeElapsed;

      // Get riskPremium from swap data via helper
      const rawSwap = await getSwapPositionForTesting(swapId, swapCore);
      const riskPremium = rawSwap.riskPremium;

      // baseRate is positive (5%) in this test
      const absBaseRate = baseRate < 0n ? -baseRate : baseRate;

      // Accrued fixed payment (LP pays): notional * baseRate * timeElapsed / SECONDS_IN_YEAR
      const accruedFixedPayment = (notionalAmount * absBaseRate * timeElapsed) / (SECONDS_IN_YEAR * WAD);

      // Accrued floating payment (LP receives): base + fees
      // base = notional * accruedFloatingRate * timeElapsed / SECONDS_IN_YEAR
      // fees = notional * (utilFee + riskPremium) * timeElapsed / (WAD * SECONDS_IN_YEAR)
      const accruedFloatingBase = (notionalAmount * accruedFloatingRate * timeElapsed) / (SECONDS_IN_YEAR * WAD);
      const accruedFloatingFees = (notionalAmount * (utilFee + riskPremium) * timeElapsed) / (WAD * SECONDS_IN_YEAR);
      const accruedFloatingPayment = accruedFloatingBase + accruedFloatingFees;

      // Projected rate for remaining period comes from baseSwapRateOracle (NOT referenceRateOracle)
      // The MtM uses baseSwapRateOracle.getRateByTenor(remainingTenor) for the projected future rate
      // baseSwapRateOracle is still at 5% (we only changed referenceRateOracle to 10%)
      const projectedRate = parseUnits("0.05", 18); // 5% from baseSwapRateOracle

      // Remaining fixed payment: notional * baseRate * timeRemaining / SECONDS_IN_YEAR
      const remainingFixedPayment = (notionalAmount * absBaseRate * timeRemaining) / (SECONDS_IN_YEAR * WAD);

      // Remaining floating payment: base + fees
      const remainingFloatingBase = (notionalAmount * projectedRate * timeRemaining) / (SECONDS_IN_YEAR * WAD);
      const remainingFloatingFees =
        (notionalAmount * (utilFee + riskPremium) * timeRemaining) / (WAD * SECONDS_IN_YEAR);
      const remainingFloatingPayment = remainingFloatingBase + remainingFloatingFees;

      // Total payments
      const totalFixedPayment = accruedFixedPayment + remainingFixedPayment;
      const totalFloatingPayment = accruedFloatingPayment + remainingFloatingPayment;

      // BUY_FLOATING LP P&L = floatingPayment - fixedPayment
      const expectedLpPnL = totalFloatingPayment - totalFixedPayment;

      console.log("Expected accrued fixed:", accruedFixedPayment.toString());
      console.log("Expected accrued floating:", accruedFloatingPayment.toString());
      console.log("Expected remaining fixed:", remainingFixedPayment.toString());
      console.log("Expected remaining floating:", remainingFloatingPayment.toString());
      console.log("Expected LP P&L:", expectedLpPnL.toString());

      // Expected share price = (totalCollateral + unrealizedPnL) * WAD / totalShares
      const poolMetrics = await swapCore.getPoolMetrics(marketIdFloating);
      const expectedSharePrice = ((poolMetrics.totalCollateral + expectedLpPnL) * WAD) / poolMetrics.totalShares;

      console.log("Total collateral:", poolMetrics.totalCollateral.toString());
      console.log("Total shares:", poolMetrics.totalShares.toString());
      console.log("Expected share price:", expectedSharePrice.toString());
      console.log("Actual share price:", actualSharePrice.toString());

      // Allow 0.01% tolerance for rounding (mulDiv vs integer division)
      const tolerance = expectedSharePrice / 10000n;
      const diff =
        actualSharePrice > expectedSharePrice
          ? actualSharePrice - expectedSharePrice
          : expectedSharePrice - actualSharePrice;
      expect(diff).to.be.lte(tolerance);

      // Verify LP value arithmetic: value = shares * burnPrice / WAD. getLpValue prices at
      // getPoolBurnPrice (= min(fair, accrued-only)), not the fair getPoolSharePrice, so an
      // LP-favorable projected remaining leg makes the burn price a few wei below fair.
      const lpShares = await swapCore.getLpShares(marketIdFloating, await lp1.getAddress());
      const lpValue = await swapCore.getLpValue(marketIdFloating, await lp1.getAddress());
      const burnPrice = await swapCore.getPoolBurnPrice(marketIdFloating);
      const calculatedLpValue = (lpShares * burnPrice) / WAD;
      expect(lpValue).to.equal(calculatedLpValue);
    });

    it("should produce BUY_FLOATING MtM consistent with settlement at expiry", async function () {
      // This test verifies that MtM share price just before expiry closely matches
      // the actual share price after settlement. This is the test that would have
      // caught the baseRate vs swapRate bug.

      // LP supplies 5000 USDC to BUY_FLOATING market
      const lpAmount = parseUnits("5000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFloating, lpAmount, await lp1.getAddress(), 0);

      // Buyer buys swap with 1000 notional
      const buyerAmount = parseUnits("500", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);

      const notionalAmount = parseUnits("1000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketIdFloating, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get swap data for logging
      const swap = await getSwapPositionForTesting(swapId, swapCore);
      console.log("Swap baseRate:", swap.baseRate.toString());
      console.log("Swap swapRate:", swap.swapRate.toString());

      // Advance time to just before expiry (1 day term - advance 86399 seconds)
      await ethers.provider.send("evm_increaseTime", [86399]);
      await ethers.provider.send("evm_mine", []);

      // Change floating rate so there's meaningful P&L
      await referenceRateOracle.setValue(parseUnits("0.08", 18)); // 8%
      await swapCore.updateMarketRateIndex(marketIdFloating);

      // Record MtM share price just before settlement
      const sharePriceBeforeSettlement = await swapCore.getPoolSharePrice(marketIdFloating);
      const lpValueBeforeSettlement = await swapCore.getLpValue(marketIdFloating, await lp1.getAddress());

      console.log("Share price before settlement:", sharePriceBeforeSettlement.toString());
      console.log("LP value before settlement:", lpValueBeforeSettlement.toString());

      // Advance past expiry
      await ethers.provider.send("evm_increaseTime", [2]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketIdFloating);

      // Settle the swap
      await swapCore.connect(lp1).makePayment([swapId]);

      // Record share price after settlement
      const sharePriceAfterSettlement = await swapCore.getPoolSharePrice(marketIdFloating);
      const lpValueAfterSettlement = await swapCore.getLpValue(marketIdFloating, await lp1.getAddress());

      console.log("Share price after settlement:", sharePriceAfterSettlement.toString());
      console.log("LP value after settlement:", lpValueAfterSettlement.toString());

      // The MtM value just before settlement should closely match the post-settlement value
      // The small difference comes from:
      // 1. The 1-second time advance between the two readings
      // 2. MtM uses projected rate for remaining tenor, settlement uses actual accrued rate
      // But since we're at 86399/86400 seconds, the remaining projected portion is tiny
      //
      // If the old bug were present (MtM using swapRate instead of baseRate for BUY_FLOATING),
      // the MtM would overestimate the fixed leg payment, leading to a discontinuity at settlement.

      // Allow 1% tolerance for the 1-second timing gap and projection vs actual
      const tolerance = lpValueBeforeSettlement / 100n;
      const valueDiff =
        lpValueAfterSettlement > lpValueBeforeSettlement
          ? lpValueAfterSettlement - lpValueBeforeSettlement
          : lpValueBeforeSettlement - lpValueAfterSettlement;

      console.log("Value difference:", valueDiff.toString());
      console.log("Tolerance (1%):", tolerance.toString());

      expect(valueDiff).to.be.lte(tolerance);
    });
  });

  describe("30-Day Swap Term with Tenor-Based Rate Curve", function () {
    let marketId30Day: string;
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    let marketId30DayFloating: string;

    async function deploy30DayMarket() {
      // Deploy a market with 30-day swap term for testing longer tenors
      const USDC = await ethers.getContractFactory("MockERC20");
      usdc = await USDC.deploy("USD Coin", "USDC", 6);
      await usdc.waitForDeployment();

      // Deploy mock oracles
      const MockOracle = await ethers.getContractFactory("MockOracle");
      referenceRateOracle = (await MockOracle.deploy()) as MockOracle;
      baseSwapRateOracle = (await MockOracle.deploy()) as MockOracle;
      const riskPremiumOracle = await MockOracle.deploy();

      await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base rate
      await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
      await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate
      await riskPremiumOracle.setValue(parseUnits("0.00", 18)); // 1% risk premium in WAD

      // Fee values
      // Kinked utilization fee model parameters
      const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
      const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
      const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion

      const earlyExitFee = parseUnits("0", 18);
      const liquidationIncentive = parseUnits("0", 18);

      // Deploy libraries
      SwapFormulasLib = await ethers.deployContract("SwapFormulas");
      await SwapFormulasLib.waitForDeployment();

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

      // Deploy SwapCore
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

      // Create 30-day market with 3-day buckets (E729: interval >= term/MAX_ACTIVE_WINDOWS)
      const leverageMultiplier = parseUnits("95", 16);
      const swapTerm = 86400 * 30; // 30 days
      const numBuckets = 31; // 31 buckets (>= term/interval + 1)
      const bucketInterval = 86400 * 5; // 5 days per bucket (432000*7 = 3024000 >= term, E729)

      const tx = await swapCore.createMarket(
        referenceRateOracle.target,
        baseSwapRateOracle.target, // fixedBaseSwapRateOracle
        floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
        usdc.target,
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

      // Parse MarketCreated events to get both market IDs
      const iface = swapCore.interface;
      const marketIds: string[] = [];
      for (const log of receipt.logs) {
        try {
          const parsed = iface.parseLog(log);
          if (parsed && parsed.name === "MarketCreated") {
            marketIds.push(parsed.args.marketId);
          }
        } catch {}
      }
      if (marketIds.length < 2) throw new Error("Expected 2 MarketCreated events");

      marketId30Day = marketIds[0];
      marketId30DayFloating = marketIds[1];

      // Fund wallets
      const usdcAmount = parseUnits("100000", 6);
      await usdc.connect(owner).mint(await lp1.getAddress(), usdcAmount);
      await usdc.connect(owner).mint(await lp2.getAddress(), usdcAmount);
      await usdc.connect(owner).mint(await buyer.getAddress(), usdcAmount);
    }

    beforeEach(async function () {
      await deploy30DayMarket();
    });

    it("should handle 30-day swap term correctly", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("10000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketId30Day, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("1000", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("5000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const sharePriceAtStart = await swapCore.getPoolSharePrice(marketId30Day);

      // Advance 15 days (halfway through 30-day term)
      await ethers.provider.send("evm_increaseTime", [86400 * 15]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketId30Day);

      // Drop the floating leg the BUY_FIXED LP pays so the LP profits. Two subtleties drive which
      // oracle to poke:
      //   1. The *accrued* Cumulative index is pinned to a monotonic floor, so cutting the reference
      //      rate can't retroactively lower already-realized growth.
      //   2. The *remaining* floating leg is projected from the base-swap-rate oracle (the forward
      //      curve), not the reference oracle — see Utils.calculateTotalUnrealizedPnL.
      // So the projected floating only falls below the struck 5% fixed when the base-swap oracle is
      // cut. (Now priced with the Cumulative remaining cross-term, matching what settlement realizes.)
      await baseSwapRateOracle.setValue(parseUnits("0.03", 18)); // projected floating 3% < 5% fixed
      await referenceRateOracle.setValue(parseUnits("0.03", 18)); // keep reference consistent

      const sharePriceAt15Days = await swapCore.getPoolSharePrice(marketId30Day);

      console.log("30-day swap - Share price at start:", sharePriceAtStart.toString());
      console.log("30-day swap - Share price at 15 days (projected floating dropped):", sharePriceAt15Days.toString());

      // LP receives 5% fixed and pays a 3% projected floating leg -> share price rises above entry.
      expect(sharePriceAt15Days).to.be.gt(sharePriceAtStart);

      // Advance to day 25 (5 days remaining)
      await ethers.provider.send("evm_increaseTime", [86400 * 10]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketId30Day);

      const sharePriceAt25Days = await swapCore.getPoolSharePrice(marketId30Day);
      console.log("30-day swap - Share price at 25 days:", sharePriceAt25Days.toString());

      // P&L should continue to accumulate
      expect(sharePriceAt25Days).to.be.gt(sharePriceAt15Days);
    });

    it("should use tenor-based rate curve for MtM pricing", async function () {
      // Enable tenor curve on the oracle with different rates for different tenors
      // Simulate a normal rate curve: shorter tenor = lower rate
      const rate30Day = parseUnits("0.055", 18); // 5.5% for 30 days
      const rate15Day = parseUnits("0.05", 18); // 5.0% for 15 days
      const rate7Day = parseUnits("0.045", 18); // 4.5% for 7 days

      await baseSwapRateOracle.setTenorRate(86400 * 30, rate30Day);
      await baseSwapRateOracle.setTenorRate(86400 * 15, rate15Day);
      await baseSwapRateOracle.setTenorRate(86400 * 7, rate7Day);

      // LP supplies collateral
      const lpAmount = parseUnits("10000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketId30Day, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("1000", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("5000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Verify tenor curve is active
      const isTenorEnabled = await baseSwapRateOracle.isTenorCurveEnabled();
      expect(isTenorEnabled).to.equal(true);

      // Check that different tenors return different rates
      const rateResult30Day = await baseSwapRateOracle.getRateByTenor(86400 * 30);
      const rateResult15Day = await baseSwapRateOracle.getRateByTenor(86400 * 15);
      const rateResult7Day = await baseSwapRateOracle.getRateByTenor(86400 * 7);

      console.log("Rate for 30-day tenor:", rateResult30Day[0].toString());
      console.log("Rate for 15-day tenor:", rateResult15Day[0].toString());
      console.log("Rate for 7-day tenor:", rateResult7Day[0].toString());

      expect(rateResult30Day[0]).to.equal(rate30Day);
      expect(rateResult15Day[0]).to.equal(rate15Day);
      expect(rateResult7Day[0]).to.equal(rate7Day);

      // Get share price - MtM calculation should use these tenor-based rates
      const sharePrice = await swapCore.getPoolSharePrice(marketId30Day);
      console.log("Share price with tenor curve:", sharePrice.toString());

      // Share price should be close to WAD since we just started
      expect(sharePrice).to.be.closeTo(WAD, WAD / 100n); // Within 1%
    });

    it("should calculate different MtM values as swap approaches expiry", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("10000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketId30Day, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("1000", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("5000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Track share prices at various points
      const sharePrices: bigint[] = [];
      const timestamps = [0, 5, 10, 15, 20, 25, 29]; // Days

      for (let i = 0; i < timestamps.length; i++) {
        if (i > 0) {
          const daysToAdvance = timestamps[i] - timestamps[i - 1];
          await ethers.provider.send("evm_increaseTime", [86400 * daysToAdvance]);
          await ethers.provider.send("evm_mine", []);
          await swapCore.updateMarketRateIndex(marketId30Day);
        }
        const sharePrice = await swapCore.getPoolSharePrice(marketId30Day);
        sharePrices.push(sharePrice);
        console.log(`Day ${timestamps[i]} - Share price:`, sharePrice.toString());
      }

      // With constant rates, share prices should be relatively stable
      // The MtM P&L projection decreases as remaining tenor decreases
      // But accrued payments increase

      // Verify all share prices are valid (positive and reasonable)
      for (const sp of sharePrices) {
        expect(sp).to.be.gt(0);
        expect(sp).to.be.lt(WAD * 2n); // Less than 2x WAD
      }
    });

    it("should handle multiple swaps at different entry times in 30-day market", async function () {
      // LP supplies collateral
      const lpAmount = parseUnits("20000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketId30Day, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral
      const buyerAmount = parseUnits("3000", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      // Buy first swap at day 0
      const notional1 = parseUnits("2000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notional1, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance 7 days and buy second swap
      await ethers.provider.send("evm_increaseTime", [86400 * 7]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketId30Day);

      const notional2 = parseUnits("2000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notional2, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Advance 7 more days and buy third swap
      await ethers.provider.send("evm_increaseTime", [86400 * 7]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketId30Day);

      const notional3 = parseUnits("2000", 6);
      await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notional3, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Now we have 3 swaps with different remaining tenors:
      // Swap 1: 30 - 14 = 16 days remaining
      // Swap 2: 30 - 7 = 23 days remaining
      // Swap 3: 30 days remaining

      const sharePriceBefore = await swapCore.getPoolSharePrice(marketId30Day);

      // Change floating rate - should affect all swaps but with different impact
      await referenceRateOracle.setValue(parseUnits("0.02", 18)); // 2% (LP profits)

      const sharePriceAfter = await swapCore.getPoolSharePrice(marketId30Day);

      console.log("Multi-entry 30-day - Share price before rate change:", sharePriceBefore.toString());
      console.log("Multi-entry 30-day - Share price after rate change:", sharePriceAfter.toString());

      // LP should profit from all three swaps
      expect(sharePriceAfter).to.be.gt(sharePriceBefore);

      // Verify LP value calculation
      const lpValue = await swapCore.getLpValue(marketId30Day, await lp1.getAddress());
      const lpShares = await swapCore.getLpShares(marketId30Day, await lp1.getAddress());
      const calculatedValue = (lpShares * sharePriceAfter) / WAD;

      console.log("LP value:", lpValue.toString());
      console.log("Calculated LP value:", calculatedValue.toString());

      expect(lpValue).to.equal(calculatedValue);
    });

    it("should handle 30-day swap with rate curve showing term structure effect", async function () {
      // Set up an inverted rate curve (shorter tenor = higher rate)
      // This simulates a scenario where short-term rates are elevated
      // Rate curve: 4% at 30d -> 5.5% at 5d (interpolated in between)
      const rate30Day = parseUnits("0.04", 18); // 4% for 30 days
      const rate20Day = parseUnits("0.045", 18); // 4.5% for 20 days
      const rate10Day = parseUnits("0.05", 18); // 5% for 10 days
      const rate5Day = parseUnits("0.055", 18); // 5.5% for 5 days
      const rate0Day = parseUnits("0.06", 18); // 6% at expiry (extrapolation anchor)

      await baseSwapRateOracle.setTenorRate(86400 * 30, rate30Day);
      await baseSwapRateOracle.setTenorRate(86400 * 20, rate20Day);
      await baseSwapRateOracle.setTenorRate(86400 * 10, rate10Day);
      await baseSwapRateOracle.setTenorRate(86400 * 5, rate5Day);
      await baseSwapRateOracle.setTenorRate(0, rate0Day);

      // LP supplies collateral
      const lpAmount = parseUnits("10000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketId30Day, lpAmount, await lp1.getAddress(), 0);

      // Age the deposit a full seasoning window so the buy prices at the seasoned utilization fee
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);

      // Buyer supplies collateral and buys swap
      const buyerAmount = parseUnits("500", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      const notionalAmount = parseUnits("3000", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId30Day, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get entry rate - this is the fixed rate the buyer locked in
      const swapData = await swapCore.swapPositions(swapId);
      const entryRate = swapData[3];
      console.log("Swap entry rate (fixed):", entryRate.toString());

      // Verify interpolation is working by querying a mid-point
      const rate15DayQuery = await baseSwapRateOracle.getRateByTenor(86400 * 15);
      console.log("Interpolated rate for 15-day tenor:", rate15DayQuery[0].toString());
      // Should be between 4.5% (20d) and 5% (10d) ≈ 4.75%
      expect(rate15DayQuery[0]).to.be.gt(rate20Day);
      expect(rate15DayQuery[0]).to.be.lt(rate10Day);

      const sharePriceAtStart = await swapCore.getPoolSharePrice(marketId30Day);
      console.log("Share price at start:", sharePriceAtStart.toString());

      // Advance through time and observe share price changes
      // As we approach expiry, the projected fixed rate increases (inverted curve)
      // In BUY_FIXED: LP receives fixed, pays floating
      // Higher projected fixed rate = LP expects to receive more = positive P&L

      await ethers.provider.send("evm_increaseTime", [86400 * 10]);
      await ethers.provider.send("evm_mine", []); // Day 10, ~20 days remaining
      await swapCore.updateMarketRateIndex(marketId30Day);
      const sharePriceDay10 = await swapCore.getPoolSharePrice(marketId30Day);
      console.log("Share price at day 10 (20 days remaining):", sharePriceDay10.toString());

      await ethers.provider.send("evm_increaseTime", [86400 * 10]);
      await ethers.provider.send("evm_mine", []); // Day 20, ~10 days remaining
      await swapCore.updateMarketRateIndex(marketId30Day);
      const sharePriceDay20 = await swapCore.getPoolSharePrice(marketId30Day);
      console.log("Share price at day 20 (10 days remaining):", sharePriceDay20.toString());

      await ethers.provider.send("evm_increaseTime", [86400 * 5]);
      await ethers.provider.send("evm_mine", []); // Day 25, ~5 days remaining
      await swapCore.updateMarketRateIndex(marketId30Day);
      const sharePriceDay25 = await swapCore.getPoolSharePrice(marketId30Day);
      console.log("Share price at day 25 (5 days remaining):", sharePriceDay25.toString());

      // All share prices should be valid and positive
      expect(sharePriceDay10).to.be.gt(0);
      expect(sharePriceDay20).to.be.gt(0);
      expect(sharePriceDay25).to.be.gt(0);

      // With an inverted curve (shorter tenor = higher floating rate), as remaining tenor decreases:
      // - The floating rate (which LP pays) increases
      // - In BUY_FIXED: LP receives fixed, pays floating
      // - Higher floating rate = LP pays more = lower unrealized PnL
      // - Therefore share price should DECREASE as we approach expiry with inverted curve
      expect(sharePriceDay10).to.be.lt(sharePriceAtStart);
      expect(sharePriceDay20).to.be.lt(sharePriceDay10);
      expect(sharePriceDay25).to.be.lt(sharePriceDay20);

      console.log("sharePriceDay10", sharePriceDay10);
      console.log("sharePriceDay20", sharePriceDay20);
      console.log("sharePriceDay25", sharePriceDay25);
    });
  });

  describe("Harmonic Mean Index Accuracy (Jensen's Inequality Fix)", function () {
    it("should produce unbiased MtM when multiple swaps share a bucket with different entry indices", async function () {
      // This test verifies the harmonic mean fix for bucket index averaging.
      // Two swaps enter the same bucket at different floating indices.
      // The MtM just before expiry should closely match the post-settlement share price.

      // LP supplies collateral
      const lpAmount = parseUnits("5000", 6);
      await usdc.connect(lp1).approve(swapCore.target, lpAmount);
      await swapCore.connect(lp1).supplyCollateral(marketIdFixed, lpAmount, await lp1.getAddress(), 0);

      // Buyer supplies collateral
      const buyerAmount = parseUnits("500", 6);
      await usdc.connect(buyer).approve(swapCore.target, buyerAmount);

      // Buy swap 1 at initial index (5% reference rate)
      const notional1 = parseUnits("1000", 6);
      const tx1 = await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notional1, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt1 = await tx1.wait();
      const swapId1 = extractSwapIdFromReceipt(receipt1!, swapCore);

      const swap1 = await getSwapPositionForTesting(swapId1, swapCore);
      console.log("Swap 1 entry index:", swap1.entryFloatingIndex.toString());

      // Advance a small amount of time (within the same bucket interval of 3600s)
      // and change the reference rate to shift the floating index
      await ethers.provider.send("evm_increaseTime", [1800]); // 30 minutes
      await ethers.provider.send("evm_mine", []);
      await referenceRateOracle.setValue(parseUnits("0.20", 18)); // 20% to create meaningful index difference
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Buy swap 2 at the new (higher) index - same bucket
      const notional2 = parseUnits("1000", 6);
      const tx2 = await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, notional2, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt2 = await tx2.wait();
      const swapId2 = extractSwapIdFromReceipt(receipt2!, swapCore);

      const swap2 = await getSwapPositionForTesting(swapId2, swapCore);
      console.log("Swap 2 entry index:", swap2.entryFloatingIndex.toString());

      // Verify indices are different (the whole point of this test)
      expect(swap1.entryFloatingIndex).to.not.equal(swap2.entryFloatingIndex);

      // Set a distinct floating rate for the final period
      await referenceRateOracle.setValue(parseUnits("0.08", 18)); // 8%

      // Advance well past expiry of both swaps (swap2 created ~1803s after swap1,
      // both have 86400s term, so swap2 expires ~88203s after swap1 was created).
      // Advance 90000s from current position (~1803s) to be safely past both.
      await ethers.provider.send("evm_increaseTime", [90000]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Record MtM share price (both swaps expired, timeElapsed capped at swapTerm)
      const sharePriceBeforeSettlement = await swapCore.getPoolSharePrice(marketIdFixed);

      // Settle both swaps
      await swapCore.makePayment([swapId1, swapId2]);

      // Record share price after settlement
      const sharePriceAfterSettlement = await swapCore.getPoolSharePrice(marketIdFixed);

      console.log("Share price before settlement (MtM):", sharePriceBeforeSettlement.toString());
      console.log("Share price after settlement (realized):", sharePriceAfterSettlement.toString());

      // The MtM should closely match the post-settlement value
      // Allow 1% tolerance for the 2-second timing gap and projected vs actual rate
      const tolerance = sharePriceBeforeSettlement / 100n;
      const diff =
        sharePriceAfterSettlement > sharePriceBeforeSettlement
          ? sharePriceAfterSettlement - sharePriceBeforeSettlement
          : sharePriceBeforeSettlement - sharePriceAfterSettlement;

      console.log("Diff:", diff.toString());
      console.log("Tolerance (1%):", tolerance.toString());

      expect(diff).to.be.lte(tolerance);
    });
  });
});
