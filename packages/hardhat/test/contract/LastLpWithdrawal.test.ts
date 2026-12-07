import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt } from "../util";

describe("SwapCore - Last LP Withdrawal", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let errors: Errors;
  let marketId: string;
  let lp: any;
  let lp2: any;
  let buyer: any;
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;
  let referenceRateOracle: any;

  const USDC_DECIMALS = 6;

  beforeEach(async function () {
    const signers = await ethers.getSigners();
    lp = signers[1];
    buyer = signers[2];
    lp2 = signers[0]; // deployer/owner doubles as second LP

    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", USDC_DECIMALS);
    await usdc.waitForDeployment();

    const ErrorsLib = await ethers.deployContract("Errors");
    await ErrorsLib.waitForDeployment();
    errors = ErrorsLib as any as Errors;

    const SwapFormulasLib = await ethers.deployContract("SwapFormulas");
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

    const AdminFactory = await ethers.getContractFactory("Admin");
    admin = await AdminFactory.deploy(ethers.ZeroAddress, 0, ethers.ZeroAddress, 0);
    await admin.waitForDeployment();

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

    const MockOracle = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0.00", 18));

    const swapTerm = 86400;
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    const createMarketTx = await swapCore.createMarket(
      await referenceRateOracle.getAddress(),
      await baseSwapRateOracle.getAddress(), // fixedBaseSwapRateOracle
      await floatingBaseSwapRateOracle.getAddress(), // floatingBaseSwapRateOracle
      await usdc.getAddress(),
      parseUnits("0.95", 18),
      swapTerm,
      parseUnits("0.01", 18),
      parseUnits("0.9", 18),
      parseUnits("0.05", 18),
      true,
      parseUnits("0.01", 18),
      parseUnits("0", 18),
      numBuckets,
      bucketInterval,
      await riskPremiumOracle.getAddress(),
      await riskPremiumOracle.getAddress(),
      false,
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

    // Mint and approve tokens for all participants
    for (const user of [lp, buyer, lp2]) {
      await usdc.mint(user.address, parseUnits("100000", USDC_DECIMALS));
      await usdc.connect(user).approve(await swapCore.getAddress(), parseUnits("100000", USDC_DECIMALS));
    }
  });

  describe("Last LP full withdrawal with no active swaps", function () {
    it("should zero out pool.totalCollateral and pool.totalShares", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      // Mine a block to pass vesting
      await ethers.provider.send("evm_mine", []);

      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

      const poolMetrics = await swapCore.getPoolMetrics(marketId);
      expect(poolMetrics.totalCollateral).to.equal(0);
      expect(poolMetrics.totalShares).to.equal(0);
    });

    it("should sweep all collateral including dust after swap settlement", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      // Create and settle a swap to generate non-WAD share price
      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("100", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId]);

      const metricsAfterSettle = await swapCore.getPoolMetrics(marketId);
      expect(metricsAfterSettle.lockedCollateral).to.equal(0);

      // LP withdraws full amount — should sweep everything cleanly
      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

      const poolMetrics = await swapCore.getPoolMetrics(marketId);
      expect(poolMetrics.totalCollateral).to.equal(0, "totalCollateral should be zero after last LP exits");
      expect(poolMetrics.totalShares).to.equal(0, "totalShares should be zero after last LP exits");
    });
  });

  describe("Last LP full withdrawal with active swaps", function () {
    it("should revert with E405 when MtM exceeds available collateral", async function () {
      // When share price reflects full MtM (including locked portion), the withdrawal
      // amount exceeds availableCollateral — E405 prevents totalShares from reaching 0
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("100", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );

      const metricsBefore = await swapCore.getPoolMetrics(marketId);
      expect(metricsBefore.lockedCollateral).to.be.gt(0);

      // max sentinel should revert because MtM withdrawal > available collateral
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0),
      ).to.be.revertedWithCustomError(errors, "E405");
    });

    it("should retain 1 share when pool has unrealized losses", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      // Create a swap
      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("100", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Increase floating rate significantly to create unrealized losses for the pool
      // (pool pays floating, so higher floating rate = pool loses)
      await referenceRateOracle.setValue(parseUnits("0.50", 18)); // 50% reference rate

      // Advance time so the unrealized PnL has time to accrue
      await ethers.provider.send("evm_increaseTime", [43200]); // 12 hours
      await ethers.provider.send("evm_mine", []);

      // Check that share price has dropped due to unrealized losses
      const sharePrice = await swapCore.getPoolSharePrice(marketId);
      const WAD = parseUnits("1", 18);
      expect(sharePrice).to.be.lt(WAD, "share price should be below WAD due to losses");

      // Now the MtM withdrawal may fit within available collateral
      // Try full withdrawal — if it succeeds, verify 1 share is retained
      const metricsBefore = await swapCore.getPoolMetrics(marketId);
      const lpPos = await swapCore.getLpPosition(marketId, await lp.getAddress());
      const withdrawalEstimate = ((lpPos.shares - 1n) * sharePrice) / WAD;

      if (withdrawalEstimate <= metricsBefore.totalCollateral - metricsBefore.lockedCollateral) {
        // The retain-1-share path should be reachable
        await swapCore
          .connect(lp)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

        const poolMetrics = await swapCore.getPoolMetrics(marketId);
        expect(poolMetrics.totalShares).to.equal(1, "should retain exactly 1 share");
        expect(poolMetrics.totalCollateral).to.be.gt(0);
      } else {
        // Still blocked by E405 — that's also valid, pool is protected
        await expect(
          swapCore
            .connect(lp)
            .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0),
        ).to.be.revertedWithCustomError(errors, "E405");
      }

      // Either way, settle the swap so we can verify clean exit
      await ethers.provider.send("evm_increaseTime", [43200 + 1]); // remaining 12h + 1s
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId]);

      // After settlement, LP should be able to fully exit
      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

      const finalMetrics = await swapCore.getPoolMetrics(marketId);
      expect(finalMetrics.totalCollateral).to.equal(0, "totalCollateral should be zero after clean exit");
      expect(finalMetrics.totalShares).to.equal(0, "totalShares should be zero after clean exit");
    });
  });

  describe("E416 - last share locked with active swaps", function () {
    it("should revert when LP with 1 share tries full withdrawal while swaps active", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("100", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Move rates to create losses so we can reach the retain-1-share path
      await referenceRateOracle.setValue(parseUnits("0.50", 18));
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);

      // First full withdrawal should retain 1 share (if reachable past E405)
      const metricsBefore = await swapCore.getPoolMetrics(marketId);
      const sharePrice = await swapCore.getPoolSharePrice(marketId);
      const WAD = parseUnits("1", 18);
      const lpPos = await swapCore.getLpPosition(marketId, await lp.getAddress());
      const withdrawalEstimate = ((lpPos.shares - 1n) * sharePrice) / WAD;

      if (withdrawalEstimate <= metricsBefore.totalCollateral - metricsBefore.lockedCollateral) {
        // First withdrawal retains 1 share
        await swapCore
          .connect(lp)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

        const poolMetrics = await swapCore.getPoolMetrics(marketId);
        expect(poolMetrics.totalShares).to.equal(1);

        // Second withdrawal should hit E416
        await expect(
          swapCore
            .connect(lp)
            .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0),
        ).to.be.revertedWithCustomError(errors, "E416");
      }

      // Settle and clean up
      await ethers.provider.send("evm_increaseTime", [43200 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId]);
    });
  });

  describe("Partial withdrawal rounding into last shares with active swaps", function () {
    it("should retain 1 share when Ceil rounding burns all remaining shares", async function () {
      // Deposit a small amount so the LP has very few shares
      const depositAmount = parseUnits("3", USDC_DECIMALS); // 3 USDC → 3 shares at WAD price
      await swapCore.connect(lp).supplyCollateral(marketId, depositAmount, await lp.getAddress(), 0);

      // Create a small swap to lock collateral
      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("1", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const metricsBefore = await swapCore.getPoolMetrics(marketId);
      expect(metricsBefore.lockedCollateral).to.be.gt(0, "swap should lock collateral");

      const availableCollateral = metricsBefore.totalCollateral - metricsBefore.lockedCollateral;

      // Partial withdrawal of the full available amount — Ceil rounding may burn all shares
      // The unified guard should prevent totalShares from reaching 0
      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, availableCollateral, await lp.getAddress(), await lp.getAddress(), 0, 0);

      const metricsAfter = await swapCore.getPoolMetrics(marketId);
      expect(metricsAfter.totalShares).to.be.gte(1, "guard should prevent totalShares from reaching 0");
      expect(metricsAfter.lockedCollateral).to.be.gt(0, "swap still active");

      // Clean up: settle and fully exit
      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId]);

      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);
      const finalMetrics = await swapCore.getPoolMetrics(marketId);
      expect(finalMetrics.totalCollateral).to.equal(0);
      expect(finalMetrics.totalShares).to.equal(0);
    });

    it("should revert E416 when partial withdrawal rounds into last share with active swaps", async function () {
      // Deposit enough to open a swap, then reduce to exactly 1 share via retain-1-share path
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      // Create a swap to lock collateral
      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("100", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Move rates to create losses so full withdrawal can pass E405
      await referenceRateOracle.setValue(parseUnits("0.50", 18));
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []);

      // full withdrawal retains 1 share (if reachable past E405)
      const metricsBefore = await swapCore.getPoolMetrics(marketId);
      const sharePrice = await swapCore.getPoolSharePrice(marketId);
      const WAD = parseUnits("1", 18);
      const lpPos = await swapCore.getLpPosition(marketId, await lp.getAddress());
      const withdrawalEstimate = ((lpPos.shares - 1n) * sharePrice) / WAD;

      if (withdrawalEstimate <= metricsBefore.totalCollateral - metricsBefore.lockedCollateral) {
        await swapCore
          .connect(lp)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

        const metricsAfter = await swapCore.getPoolMetrics(marketId);
        expect(metricsAfter.totalShares).to.equal(1, "should have exactly 1 share remaining");

        // Now a partial withdrawal for any amount should Ceil-round to 1 share = all shares → E416
        await expect(
          swapCore.connect(lp).withdrawCollateral(marketId, 1, await lp.getAddress(), await lp.getAddress(), 0, 0),
        ).to.be.revertedWithCustomError(errors, "E416");
      }

      // Clean up
      await ethers.provider.send("evm_increaseTime", [43200 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId]);
    });
  });

  describe("Next depositor after clean exit", function () {
    it("should not receive windfall from previous LP's dust", async function () {
      await swapCore
        .connect(lp)
        .supplyCollateral(marketId, parseUnits("1000", USDC_DECIMALS), await lp.getAddress(), 0);

      // Create and settle a swap to move share price away from WAD
      const tx = await swapCore
        .connect(buyer)
        .buySwap(
          marketId,
          parseUnits("100", USDC_DECIMALS),
          await buyer.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      await ethers.provider.send("evm_increaseTime", [86400 + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer).makePayment([swapId]);

      // LP1 withdraws full amount
      await swapCore
        .connect(lp)
        .withdrawCollateral(marketId, ethers.MaxUint256, await lp.getAddress(), await lp.getAddress(), 0, 0);

      // Verify pool is clean
      const poolMetrics = await swapCore.getPoolMetrics(marketId);
      expect(poolMetrics.totalCollateral).to.equal(0, "no dust should remain");
      expect(poolMetrics.totalShares).to.equal(0);

      // LP2 deposits — should get exact 1:1 shares with no windfall
      const depositAmount = parseUnits("500", USDC_DECIMALS);
      await swapCore.connect(lp2).supplyCollateral(marketId, depositAmount, await lp2.getAddress(), 0);

      const lp2Pos = await swapCore.getLpPosition(marketId, await lp2.getAddress());
      expect(lp2Pos.shares).to.equal(depositAmount, "LP2 should get exact 1:1 shares");

      const newPoolMetrics = await swapCore.getPoolMetrics(marketId);
      expect(newPoolMetrics.totalCollateral).to.equal(depositAmount, "totalCollateral should equal deposit exactly");
    });
  });
});
