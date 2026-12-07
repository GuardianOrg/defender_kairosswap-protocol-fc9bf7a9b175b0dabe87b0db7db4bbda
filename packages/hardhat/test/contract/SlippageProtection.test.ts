import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt, getSwapPositionForTesting } from "../util";

const MAX_INT256 = 2n ** 255n - 1n;

describe("SwapCore - Slippage Protection (rateBound)", function () {
  let swapCore: SwapCore;
  let errors: Errors;
  let admin: Admin;
  let usdc: MockERC20;
  let owner: any;
  let lp: any;
  let buyer: any;
  let fixedMarketId: string;
  let floatingMarketId: string;
  let marketBaseSwapRateOracle: any;
  let floatingMarketBaseSwapRateOracle: any;
  let referenceRateOracle: any;
  let riskPremiumOracle: any;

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
    marketBaseSwapRateOracle = await MockOracle.deploy();
    floatingMarketBaseSwapRateOracle = await MockOracle.deploy();
    riskPremiumOracle = await MockOracle.deploy();

    // Set oracle values: 5% base rate, 5% reference rate, 0.1% risk premium
    await marketBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await marketBaseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingMarketBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0.001", 18));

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

    // Fund wallets
    await usdc.connect(owner).mint(await lp.getAddress(), parseUnits("10000", 6));
    await usdc.connect(owner).mint(await buyer.getAddress(), parseUnits("5000", 6));

    // Approve spending
    await usdc.connect(lp).approve(await swapCore.target, parseUnits("15000", 6));
    await usdc.connect(buyer).approve(await swapCore.target, parseUnits("10000", 6));

    // Create market (returns both fixed and floating market IDs)
    const tx = await swapCore.createMarket(
      await referenceRateOracle.target,
      await marketBaseSwapRateOracle.target, // fixedBaseSwapRateOracle
      await floatingMarketBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      await usdc.target,
      parseUnits("95", 16), // leverageMultiplier
      86400, // swapTerm: 1 day
      parseUnits("0.01", 18), // utilFeeSlopeWad
      parseUnits("0.9", 18), // kinkUtilization
      parseUnits("0.05", 18), // maxKinkFeeWad
      true, // earlyExitAllowed
      parseUnits("0", 18), // earlyExitFee
      parseUnits("0", 18), // liquidationIncentive
      25, // numBuckets
      14400, // bucketInterval (>= swapTerm/MAX_ACTIVE_WINDOWS = 6, E729)
      riskPremiumOracle.target, // fixedRiskPremiumOracle
      riskPremiumOracle.target, // floatingRiskPremiumOracle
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
    fixedMarketId = marketIds[0]; // BUY_FIXED
    floatingMarketId = marketIds[1]; // BUY_FLOATING

    // Supply LP collateral to both markets
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("2000", 6), await lp.getAddress(), 0);
    await swapCore.connect(lp).supplyCollateral(floatingMarketId, parseUnits("2000", 6), await lp.getAddress(), 0);
  });

  describe("BUY_FIXED: buySwap with rateBound (ceiling on swapRate)", function () {
    it("should succeed with type(int256).max (no limit)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
      expect(swap.notionalAmount).to.equal(notionalAmount);
    });

    it("should succeed when rateBound >= actual swapRate", async function () {
      const notionalAmount = parseUnits("100", 6);
      // Set a generous rateBound (100% — well above the ~5% expected rate)
      const rateBound = parseUnits("1", 18);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
      expect(swap.notionalAmount).to.equal(notionalAmount);
    });

    it("should revert with E510 when rateBound < actual swapRate", async function () {
      const notionalAmount = parseUnits("100", 6);
      // Set rateBound to 1% — below the ~5% base rate + fees
      const rateBound = parseUnits("0.01", 18);

      await expect(
        swapCore
          .connect(buyer)
          .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E510");
    });

    it("should succeed when rateBound is near actual swapRate", async function () {
      const notionalAmount = parseUnits("100", 6);

      // First, do a swap to discover the actual rate
      const tx1 = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);
      const receipt1 = await tx1.wait();
      const swapId1 = extractSwapIdFromReceipt(receipt1!, swapCore);
      const swap1 = await getSwapPositionForTesting(swapId1, swapCore);
      const actualSwapRate = swap1.swapRate;

      // Now buy another swap with rateBound set slightly above the actual rate
      // (small buffer for utilization change between swaps)
      const tx2 = await swapCore
        .connect(buyer)
        .buySwap(
          fixedMarketId,
          notionalAmount,
          await buyer.getAddress(),
          actualSwapRate + parseUnits("0.001", 18),
          0n,
          2n ** 256n - 1n,
        );
      const receipt2 = await tx2.wait();
      const swapId2 = extractSwapIdFromReceipt(receipt2!, swapCore);

      const swap2 = await getSwapPositionForTesting(swapId2, swapCore);
      expect(swap2.settled).to.equal(false);
    });

    it("should revert when rate increases between submission and execution", async function () {
      const notionalAmount = parseUnits("100", 6);

      // Buyer expects 5% rate, sets tight rateBound
      const rateBound = parseUnits("0.06", 18); // 6% ceiling

      // Oracle rate jumps to 10% before the swap executes
      await marketBaseSwapRateOracle.setValue(parseUnits("0.10", 18));
      await referenceRateOracle.setValue(parseUnits("0.10", 18));

      await expect(
        swapCore
          .connect(buyer)
          .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E510");
    });

    it("should handle zero rateBound", async function () {
      const notionalAmount = parseUnits("100", 6);
      // With a positive base rate (~5%), rateBound of 0 should revert
      await expect(
        swapCore
          .connect(buyer)
          .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), 0, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E510");
    });

    it("should handle negative rateBound", async function () {
      const notionalAmount = parseUnits("100", 6);
      // With a positive rate, a negative rateBound should always revert
      const negativeBound = parseUnits("-0.01", 18);

      await expect(
        swapCore
          .connect(buyer)
          .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), negativeBound, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E510");
    });
  });

  describe("supplyCollateral: minSharesOut slippage protection", function () {
    it("should succeed with minSharesOut = 0 (no slippage check)", async function () {
      const amount = parseUnits("100", 6);
      await usdc.connect(owner).mint(await buyer.getAddress(), amount);
      await usdc.connect(buyer).approve(await swapCore.target, amount);

      await expect(swapCore.connect(buyer).supplyCollateral(fixedMarketId, amount, await buyer.getAddress(), 0)).to.not
        .be.reverted;
    });

    it("should succeed when minSharesOut <= actual shares minted", async function () {
      const amount = parseUnits("100", 6);
      await usdc.connect(owner).mint(await buyer.getAddress(), amount);
      await usdc.connect(buyer).approve(await swapCore.target, amount);

      // Share price is ~1 WAD (initial supply with no swaps), so shares minted ≈ collateralAmount
      // Use a conservative minSharesOut well below what we'd get
      const minSharesOut = parseUnits("50", 6);

      await expect(
        swapCore.connect(buyer).supplyCollateral(fixedMarketId, amount, await buyer.getAddress(), minSharesOut),
      ).to.not.be.reverted;
    });

    it("should revert with E411 when minSharesOut > actual shares minted", async function () {
      const amount = parseUnits("100", 6);
      await usdc.connect(owner).mint(await buyer.getAddress(), amount);
      await usdc.connect(buyer).approve(await swapCore.target, amount);

      // Demand more shares than possible — share price is ~1 WAD so ~100 shares minted
      const minSharesOut = parseUnits("200", 6);

      await expect(
        swapCore.connect(buyer).supplyCollateral(fixedMarketId, amount, await buyer.getAddress(), minSharesOut),
      ).to.be.revertedWithCustomError(swapCore, "E411");
    });

    it("should succeed when minSharesOut equals exact shares minted", async function () {
      const amount = parseUnits("100", 6);
      await usdc.connect(owner).mint(await buyer.getAddress(), amount);
      await usdc.connect(buyer).approve(await swapCore.target, amount);

      // Get the current share price to calculate expected shares
      const sharePrice = await swapCore.getPoolSharePrice(fixedMarketId);
      // sharesToMint = collateralAmount * WAD / sharePrice
      const expectedShares = (amount * parseUnits("1", 18)) / sharePrice;

      await expect(
        swapCore.connect(buyer).supplyCollateral(fixedMarketId, amount, await buyer.getAddress(), expectedShares),
      ).to.not.be.reverted;
    });
  });

  describe("withdrawCollateral: minCollateralOut slippage protection", function () {
    it("should succeed with minCollateralOut = 0 (no slippage check)", async function () {
      // LP already has 2000 USDC supplied in beforeEach
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(fixedMarketId, parseUnits("100", 6), await lp.getAddress(), await lp.getAddress(), 0, 0),
      ).to.not.be.reverted;
    });

    it("should succeed with full withdrawal (MaxUint256) and minCollateralOut <= withdrawal amount", async function () {
      // LP has 2000 USDC supplied. With no swaps, share price ≈ 1 WAD, so full withdrawal ≈ 2000
      const minCollateralOut = parseUnits("1900", 6); // conservative
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(
            fixedMarketId,
            ethers.MaxUint256,
            await lp.getAddress(),
            await lp.getAddress(),
            minCollateralOut,
            0,
          ),
      ).to.not.be.reverted;
    });

    it("should revert with E412 when full withdrawal and minCollateralOut > withdrawal amount", async function () {
      // LP has 2000 USDC. Demand 3000 — more than possible
      const minCollateralOut = parseUnits("3000", 6);
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(
            fixedMarketId,
            ethers.MaxUint256,
            await lp.getAddress(),
            await lp.getAddress(),
            minCollateralOut,
            0,
          ),
      ).to.be.revertedWithCustomError(errors, "E412");
    });

    it("should succeed with partial withdrawal when minCollateralOut <= requested amount", async function () {
      const withdrawAmount = parseUnits("100", 6);
      // For partial withdrawals, withdrawalAmount = amount exactly, so minCollateralOut <= amount passes
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(
            fixedMarketId,
            withdrawAmount,
            await lp.getAddress(),
            await lp.getAddress(),
            withdrawAmount,
            0,
          ),
      ).to.not.be.reverted;
    });

    it("should revert E412 with partial withdrawal when minCollateralOut > requested amount", async function () {
      const withdrawAmount = parseUnits("100", 6);
      const minCollateralOut = parseUnits("200", 6);
      // For partial withdrawals, withdrawalAmount = amount = 100, but minCollateralOut = 200
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(
            fixedMarketId,
            withdrawAmount,
            await lp.getAddress(),
            await lp.getAddress(),
            minCollateralOut,
            0,
          ),
      ).to.be.revertedWithCustomError(errors, "E412");
    });
  });

  describe("BUY_FLOATING: buySwap with rateBound (floor on baseRate)", function () {
    it("should succeed with type(int256).max (no limit)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
      expect(swap.notionalAmount).to.equal(notionalAmount);
    });

    it("should succeed when rateBound <= baseRate", async function () {
      const notionalAmount = parseUnits("100", 6);
      // baseRate is 5%, set rateBound to 1% (floor below actual — favorable)
      const rateBound = parseUnits("0.01", 18);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
    });

    it("should revert with E510 when rateBound > baseRate", async function () {
      const notionalAmount = parseUnits("100", 6);
      // baseRate is 5%, set rateBound to 10% — floor above actual, unfavorable
      const rateBound = parseUnits("0.10", 18);

      await expect(
        swapCore
          .connect(buyer)
          .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E510");
    });

    it("should revert when baseRate drops below rateBound", async function () {
      const notionalAmount = parseUnits("100", 6);

      // Buyer expects 5% baseRate, sets rateBound at 4% floor
      const rateBound = parseUnits("0.04", 18);

      // Oracle baseRate drops to 2% before the swap executes — on the floating market's
      // own base oracle (the pair no longer shares one base oracle across sides).
      await floatingMarketBaseSwapRateOracle.setValue(parseUnits("0.02", 18));

      await expect(
        swapCore
          .connect(buyer)
          .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E510");
    });

    it("should succeed when rateBound equals baseRate exactly", async function () {
      const notionalAmount = parseUnits("100", 6);
      // baseRate is 5%, set rateBound to exactly 5%
      const rateBound = parseUnits("0.05", 18);

      const tx = await swapCore
        .connect(buyer)
        .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), rateBound, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
    });
  });

  describe("buySwap with maxMarkup (markup slippage protection)", function () {
    it("should succeed when maxMarkup is 0 (disabled)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);
      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
    });

    it("should succeed when markup is within maxMarkup bound (BUY_FIXED)", async function () {
      const notionalAmount = parseUnits("100", 6);
      // Set generous maxMarkup (10%) — well above actual utilFee + riskPremium
      const maxMarkup = parseUnits("0.10", 18);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, maxMarkup, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);
      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
    });

    it("should revert with E511 when markup exceeds maxMarkup (BUY_FIXED)", async function () {
      const notionalAmount = parseUnits("100", 6);
      // Set maxMarkup to 0.0001% — far below actual utilFee + riskPremium
      const maxMarkup = parseUnits("0.000001", 18);
      await expect(
        swapCore
          .connect(buyer)
          .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, maxMarkup, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E511");
    });

    it("should succeed when markup is within maxMarkup bound (BUY_FLOATING)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const maxMarkup = parseUnits("0.10", 18);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, maxMarkup, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);
      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
    });

    it("should revert with E511 when markup exceeds maxMarkup (BUY_FLOATING)", async function () {
      const notionalAmount = parseUnits("100", 6);
      const maxMarkup = parseUnits("0.000001", 18);
      await expect(
        swapCore
          .connect(buyer)
          .buySwap(floatingMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, maxMarkup, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E511");
    });

    it("should work with both rateBound and maxMarkup simultaneously", async function () {
      const notionalAmount = parseUnits("100", 6);
      // rateBound: generous ceiling for BUY_FIXED, maxMarkup: generous 10%
      const rateBound = parseUnits("1", 18);
      const maxMarkup = parseUnits("0.10", 18);
      const tx = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), rateBound, maxMarkup, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      const swapId = extractSwapIdFromReceipt(receipt!, swapCore);
      const swap = await getSwapPositionForTesting(swapId, swapCore);
      expect(swap.settled).to.equal(false);
    });

    it("should revert E511 when risk premium increases beyond maxMarkup", async function () {
      const notionalAmount = parseUnits("100", 6);

      // First buy to discover actual markup
      const tx1 = await swapCore
        .connect(buyer)
        .buySwap(fixedMarketId, notionalAmount, await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);
      const receipt1 = await tx1.wait();
      const swapId1 = extractSwapIdFromReceipt(receipt1!, swapCore);
      const swap1 = await getSwapPositionForTesting(swapId1, swapCore);
      const originalMarkup = swap1.utilFee + swap1.riskPremium;

      // Set maxMarkup to just above original markup
      const tightMaxMarkup = originalMarkup + parseUnits("0.0001", 18);

      // Jump risk premium oracle to 10%
      await riskPremiumOracle.setValue(parseUnits("0.10", 18));

      // Should revert because new markup exceeds tight maxMarkup
      await expect(
        swapCore
          .connect(buyer)
          .buySwap(
            fixedMarketId,
            notionalAmount,
            await buyer.getAddress(),
            MAX_INT256,
            tightMaxMarkup,
            2n ** 256n - 1n,
          ),
      ).to.be.revertedWithCustomError(swapCore, "E511");
    });
  });
});
