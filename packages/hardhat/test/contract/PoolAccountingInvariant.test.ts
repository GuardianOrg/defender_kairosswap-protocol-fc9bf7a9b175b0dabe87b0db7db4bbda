import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt } from "../util";

describe("SwapCore - Pool Accounting Invariant Tests", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let errors: Errors;
  let marketId: string;
  let lp: any;
  let buyer: any;
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;

  const USDC_DECIMALS = 6;

  // Helper to advance time and refresh oracle timestamp to prevent stale price errors

  before(async function () {
    const signers = await ethers.getSigners();
    lp = signers[1];
    buyer = signers[2];
  });

  beforeEach(async function () {
    // Deploy mock USDC token
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", USDC_DECIMALS);
    await usdc.waitForDeployment();

    // Deploy Errors library
    const ErrorsLib = await ethers.deployContract("Errors");
    await ErrorsLib.waitForDeployment();
    errors = ErrorsLib as any as Errors;

    // Deploy SwapFormulas library
    const SwapFormulasLib = await ethers.deployContract("SwapFormulas");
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
        SwapFormulas: await SwapFormulasLib.getAddress(),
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
        SwapFormulas: await SwapFormulasLib.getAddress(),
        Utils: await UtilsLib.getAddress(),
        VirtualShareLib: await VirtualShareLibLib.getAddress(),
      },
    });
    swapCore = await SwapCoreFactory.deploy(await admin.getAddress());
    await swapCore.waitForDeployment();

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

    const liquidationIncentive = parseUnits("0", 18);

    // Bucket params: interval = swapTerm / MAX_ACTIVE_WINDOWS (10), numBuckets = 25
    const swapTerm = 86400;
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    // Create market
    const createMarketTx = await swapCore.createMarket(
      await referenceRateOracle.getAddress(),
      await baseSwapRateOracle.getAddress(), // fixedBaseSwapRateOracle
      await floatingBaseSwapRateOracle.getAddress(), // floatingBaseSwapRateOracle
      await usdc.getAddress(),
      parseUnits("0.95", 18), // 95% liquidation threshold
      swapTerm, // 1 day swap term
      parseUnits("0.01", 18), // utilFeeSlopeWad - 1% per unit utilization
      parseUnits("0.9", 18), // kinkUtilization - 90% kink point
      parseUnits("0.05", 18), // maxKinkFeeWad - 5% max additional fee
      true, // earlyExitAllowed
      parseUnits("0.01", 18), // 1% early exit fee
      liquidationIncentive,
      numBuckets,
      bucketInterval,
      await riskPremiumOracle.getAddress(),
      await riskPremiumOracle.getAddress(),
      false, // lpWhitelistEnabled
      1, // minCollateral
      0, // rateConvention (Cumulative)
      0, // buyRateLimitWad
      false, // capEarlyExitGain
      ethers.ZeroAddress, // expectedFeeToken
      0, // maxFeeAmount
      ethers.MaxUint256, // deadline
    );

    const receipt = await createMarketTx.wait();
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

    // Mint and approve tokens
    await usdc.mint(lp.address, parseUnits("10000", USDC_DECIMALS));
    await usdc.mint(buyer.address, parseUnits("10000", USDC_DECIMALS));
    await usdc.connect(lp).approve(await swapCore.getAddress(), parseUnits("10000", USDC_DECIMALS));
    await usdc.connect(buyer).approve(await swapCore.getAddress(), parseUnits("10000", USDC_DECIMALS));
  });

  // Helper function to check pool accounting invariant
  // swapIds: array of known swap IDs to check (since getOpenSwapIds was removed)
  async function checkPoolAccountingInvariant(marketId: string, description: string, swapIds: string[] = []) {
    console.log(`\n=== Checking Pool Accounting Invariant: ${description} ===`);

    const poolMetrics = await swapCore.getPoolMetrics(marketId);
    const actualLockedCollateral = poolMetrics.lockedCollateral;

    console.log(`Pool.lockedCollateral: ${ethers.formatUnits(actualLockedCollateral, USDC_DECIMALS)}`);

    // Calculate expected locked collateral from provided swapIds
    let expectedLockedCollateral = 0n;
    let swapCount = 0;

    for (const swapId of swapIds) {
      const swap = await swapCore.swapPositions(swapId);
      if (swap.marketId === marketId && !swap.settled) {
        expectedLockedCollateral += swap.poolCollateralBacking;
        swapCount++;
        console.log(`  Swap ${swapCount}: backing = ${ethers.formatUnits(swap.poolCollateralBacking, USDC_DECIMALS)}`);
      }
    }

    console.log(
      `Expected locked collateral (sum of swap backings): ${ethers.formatUnits(expectedLockedCollateral, USDC_DECIMALS)}`,
    );
    console.log(`Actual pool.lockedCollateral: ${ethers.formatUnits(actualLockedCollateral, USDC_DECIMALS)}`);
    console.log(`Difference: ${ethers.formatUnits(expectedLockedCollateral - actualLockedCollateral, USDC_DECIMALS)}`);

    // The invariant: pool.lockedCollateral should equal sum of all active swap.poolCollateralBacking
    expect(actualLockedCollateral).to.equal(
      expectedLockedCollateral,
      `Pool accounting invariant violated: expected ${ethers.formatUnits(expectedLockedCollateral, USDC_DECIMALS)}, got ${ethers.formatUnits(actualLockedCollateral, USDC_DECIMALS)}`,
    );
  }

  describe("Basic Pool Accounting Invariant", function () {
    it("should maintain invariant: pool.lockedCollateral == sum(swap.poolCollateralBacking) - single swap", async function () {
      // Step 1: LP supplies collateral
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      await checkPoolAccountingInvariant(marketId, "After collateral supply, before swap", []);

      // Step 3: Buyer creates swap
      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("500", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      await checkPoolAccountingInvariant(marketId, "After single swap creation", [swapId]);

      // Step 4: Fast forward time and settle
      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []); // 1 day + 1 second

      await swapCore.connect(buyer).makePayment([swapId]);

      await checkPoolAccountingInvariant(marketId, "After swap settlement", [swapId]);
    });

    it("should maintain invariant: pool.lockedCollateral == sum(swap.poolCollateralBacking) - multiple swaps", async function () {
      // Step 1: LP supplies collateral
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("2000", USDC_DECIMALS), await lp.getAddress(), 0);

      await checkPoolAccountingInvariant(marketId, "Initial state", []);

      // Step 2: Create first swap
      const tx1 = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("300", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt1 = await tx1.wait();
      const swapId1 = extractSwapIdFromReceipt(receipt1!, swapCore);

      await checkPoolAccountingInvariant(marketId, "After first swap", [swapId1]);

      // Step 3: Create second swap
      const tx2 = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("200", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt2 = await tx2.wait();
      const swapId2 = extractSwapIdFromReceipt(receipt2!, swapCore);

      await checkPoolAccountingInvariant(marketId, "After second swap", [swapId1, swapId2]);

      // Step 4: Settle both swaps
      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);

      await swapCore.connect(buyer).makePayment([swapId1]);
      await swapCore.connect(buyer).makePayment([swapId2]);

      await checkPoolAccountingInvariant(marketId, "After settlement of both swaps", [swapId1, swapId2]);
    });
  });

  describe("LP Withdrawal Constraint Tests", function () {
    it("should prevent LP withdrawal that would violate locked collateral constraint", async function () {
      // Setup: LP supplies collateral, buyer creates swap
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("500", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      await checkPoolAccountingInvariant(marketId, "After swap creation", [swapId]);

      const poolMetrics = await swapCore.getPoolMetrics(marketId);
      const totalCollateral = poolMetrics.totalCollateral;
      const lockedCollateral = poolMetrics.lockedCollateral;
      const availableCollateral = totalCollateral - lockedCollateral;

      console.log(`Total collateral: ${ethers.formatUnits(totalCollateral, USDC_DECIMALS)}`);
      console.log(`Locked collateral: ${ethers.formatUnits(lockedCollateral, USDC_DECIMALS)}`);
      console.log(`Available collateral: ${ethers.formatUnits(availableCollateral, USDC_DECIMALS)}`);

      // Both constraints should prevent excessive withdrawal
      // This should fail with E405 "Insufficient available collateral" (the first constraint)
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0),
      ).to.be.revertedWithCustomError(errors, "E405");

      // Verify invariant still holds after failed withdrawal attempt
      await checkPoolAccountingInvariant(marketId, "After failed excessive withdrawal", [swapId]);
    });

    it("should allow LP withdrawal up to available collateral", async function () {
      // Setup: LP supplies collateral, buyer creates swap
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("500", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const poolMetrics = await swapCore.getPoolMetrics(marketId);
      const availableCollateral = poolMetrics.totalCollateral - poolMetrics.lockedCollateral;

      // Withdraw exactly the available amount - should succeed
      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, availableCollateral, await lp.getAddress(), await lp.getAddress(), 0, 0);

      await checkPoolAccountingInvariant(marketId, "After maximum valid withdrawal", [swapId]);
    });
  });

  describe("Edge Cases and Stress Tests", function () {
    it("should handle sequential swap creation and settlement", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("2000", USDC_DECIMALS), await lp.getAddress(), 0);

      // Create swap 1
      const tx1 = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("200", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt1 = await tx1.wait();
      const swapId1 = extractSwapIdFromReceipt(receipt1!, swapCore);
      await checkPoolAccountingInvariant(marketId, "After swap 1", [swapId1]);

      // Settle swap 1
      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId1]);
      await checkPoolAccountingInvariant(marketId, "After swap 1 settlement", [swapId1]);

      // Create swap 2
      const tx2 = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("300", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt2 = await tx2.wait();
      const swapId2 = extractSwapIdFromReceipt(receipt2!, swapCore);
      await checkPoolAccountingInvariant(marketId, "After swap 2", [swapId1, swapId2]);

      // Settle swap 2
      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId2]);
      await checkPoolAccountingInvariant(marketId, "After swap 2 settlement", [swapId1, swapId2]);
    });

    it("should handle early exit scenarios", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("400", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);
      await checkPoolAccountingInvariant(marketId, "After swap creation", [swapId]);

      // Fast forward some time but not to expiry
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []); // 12 hours

      // Exit early
      await swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress());

      await checkPoolAccountingInvariant(marketId, "After early exit and settlement", [swapId]);
    });
  });

  describe("Detection of Existing Bugs", function () {
    it("should detect if pool.lockedCollateral exceeds sum of swap backings", async function () {
      // This test is designed to catch if there's already a bug in the system
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("500", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // This should pass if there's no bug, fail if there is
      await checkPoolAccountingInvariant(marketId, "Detecting existing accounting bugs", [swapId]);
    });

    it("should log detailed state when settlement occurs", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("500", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const poolBefore = await swapCore.getPoolMetrics(marketId);
      console.log("Before settlement:");
      console.log(`  Total collateral: ${ethers.formatUnits(poolBefore.totalCollateral, USDC_DECIMALS)}`);
      console.log(`  Locked collateral: ${ethers.formatUnits(poolBefore.lockedCollateral, USDC_DECIMALS)}`);

      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);

      // Settlement should trigger our underflow protection if there's a bug
      await swapCore.connect(buyer).makePayment([swapId]);

      const poolAfter = await swapCore.getPoolMetrics(marketId);
      console.log("After settlement:");
      console.log(`  Total collateral: ${ethers.formatUnits(poolAfter.totalCollateral, USDC_DECIMALS)}`);
      console.log(`  Locked collateral: ${ethers.formatUnits(poolAfter.lockedCollateral, USDC_DECIMALS)}`);

      await checkPoolAccountingInvariant(marketId, "After settlement with detailed logging", [swapId]);
    });
  });
});
