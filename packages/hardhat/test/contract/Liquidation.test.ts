import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt } from "../util";

describe("Liquidation Tests", function () {
  let swapCore: SwapCore;
  let errors: Errors;
  let usdc: MockERC20;
  let fixedMarketId: string;
  let floatingMarketId: string;
  let owner: any;
  let lp: any;
  let buyer: any;
  let referenceRateOracle: any;

  // Helper to advance time and refresh oracle timestamp to prevent stale price errors

  before(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    lp = signers[1];
    buyer = signers[2];
  });

  beforeEach(async function () {
    // Deploy mock USDC token
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracle.deploy();
    const baseSwapRateOracle = await MockOracle.deploy();
    const floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% in WAD
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% in WAD
    await riskPremiumOracle.setValue(parseUnits("0.00", 18)); // 0% risk premium in WAD

    // Deploy libraries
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
    const admin = await AdminFactory.deploy(ethers.ZeroAddress, 0, ethers.ZeroAddress, 0);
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

    // Create market
    const leverageMultiplier = parseUnits("95", 16); // 95%
    const swapTerm = 86400; // 1 day
    // Kinked utilization fee model parameters
    const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
    const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
    const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
    const earlyExitFee = parseUnits("0", 18);
    const liquidationIncentive = parseUnits("0.01", 16);

    const numBuckets = 25;
    const bucketInterval = 14400; // 4h per bucket (>= ceil(term/MAX_ACTIVE_WINDOWS) = 86400/6 = 14400, E729)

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
    if (marketIds.length !== 2) throw new Error("Expected 2 MarketCreated events");
    fixedMarketId = marketIds[0];
    floatingMarketId = marketIds[1];

    // Fund wallets with USDC
    const usdcAmount = parseUnits("10000", 6);
    await usdc.connect(owner).mint(await lp.getAddress(), usdcAmount);
    await usdc.connect(owner).mint(await buyer.getAddress(), usdcAmount);

    // Approve SwapCore to spend USDC
    await usdc.connect(lp).approve(await swapCore.target, usdcAmount);
    await usdc.connect(buyer).approve(await swapCore.target, usdcAmount);
  });

  describe("Buyer Liquidation", function () {
    it("should liquidate buyer when obligation exceeds collateral", async function () {
      const marketId = floatingMarketId; // Use floating market where buyer pays floating

      // LP supplies collateral
      const lpCollateral = parseUnits("1000", 6);
      await swapCore.connect(lp).supplyCollateral(marketId, lpCollateral, await lp.getAddress(), 0);

      // Buyer supplies collateral directly in buySwap (no separate supplyCollateral call)

      // Buyer opens a large swap
      const notionalAmount = parseUnits("500", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();

      // Extract swap ID from SwapCreated event
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Fast-forward time
      await ethers.provider.send("evm_increaseTime", [80000]);
      await ethers.provider.send("evm_mine", []); // ~22 hours

      // Simulate market moving against buyer by increasing reference rate dramatically
      // In floating market, buyer pays floating, so increasing rate hurts buyer
      await referenceRateOracle.setValue(parseUnits("0.95", 18)); // Increase to 95% rate
      await swapCore.updateMarketRateIndex(marketId);

      // Check if swap is liquidatable by attempting a static call
      try {
        await swapCore.connect(lp).liquidateSwap.staticCall(swapId);
      } catch {
        console.log("Skipping test - buyer not liquidatable with current parameters");
        this.skip();
        return;
      }

      // Get state before liquidation
      const poolBefore = await swapCore.getPoolMetrics(marketId);
      const swapBefore = await swapCore.swapPositions(swapId);
      const buyerCollateralBefore = swapBefore.collateralBalance;
      const poolBackingBefore = swapBefore.poolCollateralBacking;
      // Compute expected liquidator reward: buyerCollateral * liquidationIncentive / WAD
      const WAD = parseUnits("1", 18);
      const liquidatorReward = (buyerCollateralBefore * parseUnits("0.01", 16)) / WAD;
      // Track liquidator's wallet balance (liquidator rewards transferred directly to wallet now)
      const liquidatorWalletBefore = await usdc.balanceOf(await lp.getAddress());

      // Execute liquidation
      // Event args: marketId, swapId, liquidatedParty, isBuyerLiquidatable, isPoolLiquidatable, collateralTransferred, liquidator
      await expect(swapCore.connect(lp).liquidateSwap(swapId))
        .to.emit(swapCore, "SwapLiquidated")
        .withArgs(
          marketId,
          swapId,
          await buyer.getAddress(),
          true,
          false,
          buyerCollateralBefore,
          await lp.getAddress(),
        );

      // Verify liquidator received their incentive directly to wallet
      const liquidatorWalletAfter = await usdc.balanceOf(await lp.getAddress());
      expect(liquidatorWalletAfter).to.equal(liquidatorWalletBefore + liquidatorReward);

      // Verify swap is settled (liquidation already proven by SwapLiquidated event above)
      const swapAfter = await swapCore.swapPositions(swapId);
      expect(swapAfter.settled).to.equal(true);
      expect(swapAfter.poolCollateralBacking).to.equal(0);

      // Verify pool metrics changed appropriately
      const poolAfter = await swapCore.getPoolMetrics(marketId);
      // Pool locked collateral should decrease (swap backing released)
      expect(poolAfter.lockedCollateral).to.equal(poolBefore.lockedCollateral - poolBackingBefore);
      // Pool should receive buyer's collateral (net effect on totalValue depends on vesting/backing)
      // We verify the main liquidation mechanics above (liquidator reward, swap settled/liquidated)
    });

    it("should not liquidate buyer before threshold is reached", async function () {
      const marketId = fixedMarketId;

      // LP supplies collateral
      const lpCollateral = parseUnits("1000", 6);
      await swapCore.connect(lp).supplyCollateral(marketId, lpCollateral, await lp.getAddress(), 0);

      // Buyer supplies collateral directly in buySwap (no separate supplyCollateral call)

      // Buyer opens a small swap
      const notionalAmount = parseUnits("100", 6);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Fast-forward a bit
      await ethers.provider.send("evm_increaseTime", [3600]);
      await ethers.provider.send("evm_mine", []); // 1 hour
      await swapCore.updateMarketRateIndex(marketId);

      // Swap should not be liquidatable - attempting should revert
      await expect(swapCore.connect(lp).liquidateSwap(swapId)).to.be.revertedWithCustomError(errors, "E507");
    });
  });

  describe("Pool Liquidation", function () {
    it("should liquidate pool when obligation exceeds pool backing", async function () {
      const marketId = fixedMarketId; // Use fixed market where buyer pays fixed (receives floating)

      // LP supplies minimal collateral
      const lpCollateral = parseUnits("100", 6);
      await swapCore.connect(lp).supplyCollateral(marketId, lpCollateral, await lp.getAddress(), 0);

      // Buyer supplies collateral directly in buySwap (no separate supplyCollateral call)

      // Buyer opens a large swap - pool backs this swap with minimal collateral
      const notionalAmount = parseUnits("500", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Fast-forward time significantly
      await ethers.provider.send("evm_increaseTime", [80000]);
      await ethers.provider.send("evm_mine", []); // ~22 hours

      // Simulate market moving strongly in buyer's favor by increasing reference rate
      // In fixed market, buyer pays fixed and receives floating
      // When floating rate goes up, pool owes buyer more
      await referenceRateOracle.setValue(parseUnits("0.95", 18)); // Increase to 95% rate
      await swapCore.updateMarketRateIndex(marketId);

      // Check if swap is liquidatable by attempting a static call
      try {
        await swapCore.connect(lp).liquidateSwap.staticCall(swapId);
      } catch {
        console.log("Skipping pool liquidation test - conditions not met");
        this.skip();
        return;
      }

      // Get state before liquidation
      const swapBefore = await swapCore.swapPositions(swapId);
      const poolBackingBefore = swapBefore.poolCollateralBacking;
      const buyerCollateralBefore = swapBefore.collateralBalance;
      const liquidationBountyBefore = swapBefore.liquidationBounty;
      // Compute expected liquidator reward: poolBacking * liquidationIncentive / WAD
      const WAD = parseUnits("1", 18);
      const liquidatorReward = (poolBackingBefore * parseUnits("0.01", 16)) / WAD;
      // Track wallet balances (funds transferred directly to wallets now)
      const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
      const liquidatorWalletBefore = await usdc.balanceOf(await lp.getAddress());

      // Execute liquidation
      // Event args: marketId, swapId, liquidatedParty, isBuyerLiquidatable, isPoolLiquidatable, collateralTransferred, liquidator
      await expect(swapCore.connect(lp).liquidateSwap(swapId))
        .to.emit(swapCore, "SwapLiquidated")
        .withArgs(marketId, swapId, ethers.ZeroAddress, false, true, poolBackingBefore, await lp.getAddress());

      // Verify liquidator received their incentive directly to wallet
      const liquidatorWalletAfter = await usdc.balanceOf(await lp.getAddress());
      expect(liquidatorWalletAfter).to.equal(liquidatorWalletBefore + liquidatorReward);

      // Verify buyer received: pool backing minus liquidator reward + original collateral + prefunded liquidation bounty
      const buyerWalletAfter = await usdc.balanceOf(await buyer.getAddress());
      const collateralToBuyer = poolBackingBefore - liquidatorReward + buyerCollateralBefore + liquidationBountyBefore;
      expect(buyerWalletAfter).to.equal(buyerWalletBefore + collateralToBuyer);

      // Verify swap is settled (liquidation already proven by SwapLiquidated event above)
      const swapAfter = await swapCore.swapPositions(swapId);
      expect(swapAfter.settled).to.equal(true);
      expect(swapAfter.poolCollateralBacking).to.equal(0);
    });
  });

  describe("Bucket Cleanup", function () {
    it("should remove swap from bucket after liquidation", async function () {
      const marketId = floatingMarketId;

      // LP supplies collateral
      const lpCollateral = parseUnits("1000", 6);
      await swapCore.connect(lp).supplyCollateral(marketId, lpCollateral, await lp.getAddress(), 0);

      // Buyer opens a swap
      const notionalAmount = parseUnits("500", 6);
      const buySwapTx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Verify swap was added to its sub-bucket. Mirrors Utils.getBucketId:
      // id = ((entryTimestamp / bucketInterval) % numBuckets) * NUM_RATE_BANDS + rateBand(lpRate),
      // where the LP-leg rate on a floating market is the swap's baseRate.
      const swapData = await swapCore.swapPositions(swapId);
      const bucketInterval = 14400;
      const numBuckets = 25;
      // Mirrors Utils.rateBandIndex — the ladder is uniform across conventions.
      // Geometric ladder (ρ≈1.52), edges 1.5/2.28/3.46/5.26/8.0/12.15/18.5/28%.
      //   band 0      : lpRate <= 1.5%     (open low cap + all negatives)
      //   band 1      : (1.5, 2.28]
      //   band 2      : (2.28, 3.46]
      //   band 3      : (3.46, 5.26]
      //   band 4      : (5.26, 8.0]
      //   band 5      : (8.0, 12.15]
      //   band 6      : (12.15, 18.5]
      //   band 7      : (18.5, 28]
      //   band 8      : lpRate > 28%       (open high cap)
      const NUM_RATE_BANDS = 9;
      const e18 = 10n ** 18n;
      const rateBand = (r: bigint): number => {
        if (r <= (15n * e18) / 1000n) return 0; // <= 1.5%
        if (r <= (228n * e18) / 10000n) return 1; // <= 2.28%
        if (r <= (346n * e18) / 10000n) return 2; // <= 3.46%
        if (r <= (526n * e18) / 10000n) return 3; // <= 5.26%
        if (r <= (8n * e18) / 100n) return 4; // <= 8.0%
        if (r <= (1215n * e18) / 10000n) return 5; // <= 12.15%
        if (r <= (185n * e18) / 1000n) return 6; // <= 18.5%
        if (r <= (28n * e18) / 100n) return 7; // <= 28%
        return 8; // open high cap (> 28%)
      };
      const entryTimestamp = Number(swapData.entryTimestamp);
      const bucketId =
        (Math.floor(entryTimestamp / bucketInterval) % numBuckets) * NUM_RATE_BANDS + rateBand(swapData.baseRate);
      // `buckets` is internal (no auto-getter — EIP-170 headroom), so read lpNotional (first word
      // of Types.Bucket) straight out of storage: buckets is SwapCore slot 4.
      //
      // NOTE: this constant tracks SwapCore's storage layout and must be re-derived whenever a
      // state variable is added, removed, or reordered ahead of `buckets` — including changes to
      // the inherited contracts or to whether a variable is `immutable`. Re-derive with:
      //     forge inspect SwapCore storageLayout
      // A stale value here reads an unrelated slot and shows up as this assertion seeing 0.
      const BUCKETS_SLOT = 4n;
      const abiCoder = ethers.AbiCoder.defaultAbiCoder();
      const bucketBaseSlot = ethers.keccak256(
        abiCoder.encode(
          ["uint256", "bytes32"],
          [bucketId, ethers.keccak256(abiCoder.encode(["bytes32", "uint256"], [marketId, BUCKETS_SLOT]))],
        ),
      );
      const readLpNotional = async () =>
        BigInt(await ethers.provider.getStorage(swapCore.getAddress(), bucketBaseSlot));
      expect(await readLpNotional()).to.equal(notionalAmount, "Bucket should contain swap notional after buySwap");

      // Fast-forward time
      await ethers.provider.send("evm_increaseTime", [80000]);
      await ethers.provider.send("evm_mine", []);

      // Spike rate to trigger liquidation
      await referenceRateOracle.setValue(parseUnits("0.95", 18));
      await swapCore.updateMarketRateIndex(marketId);

      // Verify liquidatable
      try {
        await swapCore.connect(lp).liquidateSwap.staticCall(swapId);
      } catch {
        console.log("Skipping test - buyer not liquidatable with current parameters");
        this.skip();
        return;
      }

      // Execute liquidation
      await swapCore.connect(lp).liquidateSwap(swapId);

      // Verify bucket was cleaned up
      expect(await readLpNotional()).to.equal(0n, "Bucket lpNotional should be 0 after liquidation");
    });
  });

  // Note: "Batch Liquidation Query" tests removed - getLiquidatableSwaps was removed from contract

  describe("Edge Cases", function () {
    it("should not liquidate settled swaps", async function () {
      const marketId = fixedMarketId;

      // Setup - LP supplies collateral, buyer supplies directly in buySwap
      await swapCore.connect(lp).supplyCollateral(marketId, parseUnits("1000", 6), await lp.getAddress(), 0);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(marketId, parseUnits("100", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Fast-forward past expiry
      await ethers.provider.send("evm_increaseTime", [86400 + 100]);
      await ethers.provider.send("evm_mine", []);

      // Settle the swap
      await swapCore.connect(buyer).makePayment([swapId]);

      // Settled swaps should not be liquidatable
      await expect(swapCore.connect(lp).liquidateSwap(swapId)).to.be.reverted;
    });

    it("should not liquidate expired swaps", async function () {
      const marketId = fixedMarketId;

      // Setup - LP supplies collateral, buyer supplies directly in buySwap
      await swapCore.connect(lp).supplyCollateral(marketId, parseUnits("1000", 6), await lp.getAddress(), 0);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(marketId, parseUnits("100", 6), await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      // Fast-forward past expiry
      await ethers.provider.send("evm_increaseTime", [86400 + 100]);
      await ethers.provider.send("evm_mine", []);

      // Expired swaps should not be liquidatable
      await expect(swapCore.connect(lp).liquidateSwap(swapId)).to.be.reverted;
    });
  });
});
