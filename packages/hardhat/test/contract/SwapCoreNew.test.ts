import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { Views } from "../../typechain-types/contracts/lib/Views";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { parseUnits } from "ethers";
// import { formatUnits } from "ethers";
import { network } from "hardhat";
import { getSwapPositionForTesting, extractSwapIdFromReceipt, extractPaymentSettledEvent } from "../util";

describe("SwapCore", function () {
  let swapCore: SwapCore;
  let views: Views;
  let admin: Admin;
  //   let weth: MockERC20;
  let usdc: MockERC20;
  let errors: Errors;
  let marketId: string;
  let owner: any;
  let wallet1: any;
  let wallet2: any;
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;
  let SwapFormulasLib: any;

  // Helper to advance time and refresh oracle timestamp to prevent stale price errors

  before(async function () {
    // Get signers
    const signers = await ethers.getSigners();
    console.log(
      "SIGNERS:",
      await Promise.all(signers.map(async s => ((await s.getAddress) ? await s.getAddress() : s.address))),
    );
    owner = signers[0];
    wallet1 = signers[1];
    wallet2 = signers[2];
  });

  beforeEach(async function () {
    // Deploy mock tokens
    // const WETH = await ethers.getContractFactory("MockERC20");
    // weth = await WETH.deploy("Wrapped Ether", "WETH", 18);
    // await weth.waitForDeployment();

    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    const referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% in WAD (5 * 10^16)
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% in WAD
    await riskPremiumOracle.setValue(parseUnits("0.001", 18)); // 1% risk premium in WAD

    // Kinked utilization fee model parameters
    const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
    const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
    const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
    const earlyExitFee = parseUnits("0", 18); // 0% fee

    // Deploy Errors library
    const ErrorsLib = await ethers.deployContract("Errors");
    await ErrorsLib.waitForDeployment();
    errors = ErrorsLib as any as Errors;

    // Deploy SwapFormulas library first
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

    // Deploy Views contract
    const ViewsFactory = await ethers.getContractFactory("Views", {
      libraries: {
        SwapFormulas: await SwapFormulasLib.target,
        Utils: await UtilsLib.target,
      },
    });
    views = await ViewsFactory.deploy(await swapCore.getAddress());
    await views.waitForDeployment();

    // Create a market
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = 86400;
    const liquidationIncentive = parseUnits("0", 18);

    // Bucket params: interval = swapTerm / MAX_ACTIVE_WINDOWS (10), numBuckets = 25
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
    const currentFloatingRate = BigInt(30000);
    // const marketAfterCreation = await swapCore.markets(marketId);
    console.log("lastFloatingRate after creation:", currentFloatingRate.toString());
    console.log("Oracle rate check:", await referenceRateOracle.latestRoundData());
    console.log("Base swap rate check:", await baseSwapRateOracle.latestRoundData());

    // Fund wallets with USDCv
    const usdcAmount = parseUnits("1000", 6); // 1000 USDC
    console.log("Minting USDC to wallet1...");
    console.log("wallet1 defined:", !!wallet1, "address:", await wallet1.getAddress());
    await usdc.connect(owner).mint(await wallet1.getAddress(), usdcAmount);
    console.log("Minting USDC to wallet2...");
    await usdc.connect(owner).mint(await wallet2.getAddress(), usdcAmount);
    console.log("Minted USDC to both wallets.");

    // Verify USDC balances
    const bal1 = await usdc.balanceOf(await wallet1.getAddress());
    const bal2 = await usdc.balanceOf(await wallet2.getAddress());
    console.log("USDC balance wallet1:", bal1.toString());
    console.log("USDC balance wallet2:", bal2.toString());
    expect(bal1).to.equal(usdcAmount);
    expect(bal2).to.equal(usdcAmount);
  });

  it("bare bones: LP can supply collateral and read back position", async function () {
    const lpCollateralAmount = parseUnits("100", 6);
    const approvalAmount = parseUnits("100", 6);
    await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
    await swapCore.connect(wallet1).supplyCollateral(marketId, lpCollateralAmount, await wallet1.getAddress(), 0);
    const lpPosition = await swapCore.getLpValue(marketId, await wallet1.getAddress());
    expect(lpPosition).to.equal(lpCollateralAmount);
  });

  describe("withdrawCollateral", function () {
    describe("LP withdrawals", function () {
      it("should withdraw LP collateral successfully", async function () {
        const supplyAmount = parseUnits("100", 6); // 100 USDC
        const withdrawAmount = parseUnits("50", 6); // 50 USDC
        const approvalAmount = parseUnits("200", 6); // 200 USDC approval

        // Approve and supply collateral first
        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await swapCore.connect(wallet1).supplyCollateral(marketId, supplyAmount, await wallet1.getAddress(), 0);

        // Get initial market liquidity
        const initialLiquidity = await views.getCalculatedAvailableLiquidity(marketId);

        // Get initial wallet balance
        const initialWalletBalance = await usdc.balanceOf(await wallet1.getAddress());

        // Withdraw collateral
        await swapCore
          .connect(wallet1)
          .withdrawCollateral(marketId, withdrawAmount, await wallet1.getAddress(), await wallet1.getAddress(), 0, 0);

        // Verify position balance decreased
        const expectedPositionBalance = parseUnits("50", 6); // 100 - 50 = 50
        expect(await swapCore.getLpValue(marketId, await wallet1.getAddress())).to.equal(expectedPositionBalance);

        // Verify total LP available collateral tracking decreased (stored in WAD)
        const expectedTotalLPCollateral = parseUnits("50", 6);
        const poolMetrics = await swapCore.getPoolMetrics(marketId);
        expect(poolMetrics.totalCollateral - poolMetrics.lockedCollateral).to.equal(expectedTotalLPCollateral);

        // Verify market liquidity decreased (LP withdrawals should reduce available liquidity)
        const currentLiquidity = await views.getCalculatedAvailableLiquidity(marketId);
        console.log("currentLiquidity tk", currentLiquidity, initialLiquidity);
        expect(currentLiquidity).to.be.lt(initialLiquidity);

        // Verify USDC balance increased back to wallet
        const finalWalletBalance = await usdc.balanceOf(await wallet1.getAddress());
        const expectedWalletBalance = initialWalletBalance + withdrawAmount;
        expect(finalWalletBalance).to.equal(expectedWalletBalance);
      });

      it("should withdraw full LP collateral when using max sentinel", async function () {
        const supplyAmount = parseUnits("100", 6); // 100 USDC

        // Approve and supply collateral first
        await usdc.connect(wallet1).approve(await swapCore.target, parseUnits("200", 6));
        await swapCore.connect(wallet1).supplyCollateral(marketId, supplyAmount, await wallet1.getAddress(), 0);

        // Get initial wallet balance
        const initialWalletBalance = await usdc.balanceOf(await wallet1.getAddress());

        // Withdraw full amount
        await swapCore
          .connect(wallet1)
          .withdrawCollateral(
            marketId,
            ethers.MaxUint256,
            await wallet1.getAddress(),
            await wallet1.getAddress(),
            0,
            0,
          );

        // Verify position balance is now zero
        expect(await swapCore.getLpValue(marketId, await wallet1.getAddress())).to.equal(0);

        // Verify total LP available collateral tracking is zero
        const poolMetrics = await swapCore.getPoolMetrics(marketId);
        console.log("poolMetrics tk", poolMetrics);
        expect(poolMetrics.totalCollateral - poolMetrics.lockedCollateral).to.equal(0);

        // Verify market liquidity is zero (all LP collateral withdrawn)
        const marketAfterAvailableLiquidity = await views.getCalculatedAvailableLiquidity(marketId);
        console.log("marketAfter.availableLiquidity tk", marketAfterAvailableLiquidity);
        expect(marketAfterAvailableLiquidity).to.equal(0);

        // Verify USDC balance increased by full supply amount
        const expectedWalletBalance = initialWalletBalance + supplyAmount;
        expect(await usdc.balanceOf(await wallet1.getAddress())).to.equal(expectedWalletBalance);
      });

      it("withdrawing more than available caps at the LP's full position (permissive full-withdrawal)", async function () {
        const supplyAmount = parseUnits("100", 6); // 100 USDC
        const withdrawAmount = parseUnits("150", 6); // 150 USDC (more than supplied)

        await usdc.connect(wallet1).approve(await swapCore.target, parseUnits("200", 6));
        await swapCore.connect(wallet1).supplyCollateral(marketId, supplyAmount, await wallet1.getAddress(), 0);

        const balanceBefore = await usdc.balanceOf(await wallet1.getAddress());

        // Passing more than the LP's position value returns their full balance, not a revert.
        await swapCore
          .connect(wallet1)
          .withdrawCollateral(marketId, withdrawAmount, await wallet1.getAddress(), await wallet1.getAddress(), 0, 0);

        const balanceAfter = await usdc.balanceOf(await wallet1.getAddress());
        expect(balanceAfter - balanceBefore).to.equal(supplyAmount);

        // LP position fully drained.
        expect(await swapCore.getLpShares(marketId, await wallet1.getAddress())).to.equal(0n);
      });
    });
  });

  describe("Buy Swap Function", function () {
    beforeEach(async function () {
      // Setup: Approve and supply LP collateral
      // Note: Buyers no longer pre-supply collateral - they supply directly in buySwap via safeTransferFrom
      const lpCollateralAmount = parseUnits("1000", 6); // 1000 USDC for LP
      const approvalAmount = parseUnits("2000", 6); // Approve more than needed

      // Approve USDC spending for both wallets
      await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
      await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

      // Supply LP collateral (wallet1)
      await swapCore.connect(wallet1).supplyCollateral(marketId, lpCollateralAmount, await wallet1.getAddress(), 0); // role 0 = LP

      // Buyers no longer call supplyCollateral - buySwap transfers collateral directly

      // Debug: Verify positions after supply
      const lpCollateral = await swapCore.getLpValue(marketId, await wallet1.getAddress());
      console.log("LP collateral after supply:", ethers.formatUnits(lpCollateral, 6), "USDC");

      // Use the correct function for available liquidity
      const availableLiquidity = await views.getCalculatedAvailableLiquidity(marketId);
      console.log("Available liquidity:", ethers.formatUnits(availableLiquidity, 6), "USDC");
    });

    it("should successfully execute buySwap", async function () {
      // Get market state before swap
      const availableLiquidityCorrect = await views.getCalculatedAvailableLiquidity(marketId);
      console.log("Market initial available liquidity:", availableLiquidityCorrect, "USDC");
      expect(availableLiquidityCorrect).to.be.gt(0);
      expect(availableLiquidityCorrect).to.be.equal(6935000000000);

      // Get available liquidity in USDC terms
      const availableLiquidity = await views.getCalculatedAvailableLiquidity(marketId);
      console.log("Calculated available liquidity:", ethers.formatUnits(availableLiquidity, 6), "USDC");

      // Use USDC-denominated notional amount
      let notionalAmount = parseUnits("10", 6); // 10 USDC notional
      if (availableLiquidity < notionalAmount) {
        notionalAmount = availableLiquidity;
      }
      console.log("Using notional amount:", ethers.formatUnits(notionalAmount, 6), "USDC");
      expect(availableLiquidity).to.be.gte(notionalAmount);

      // Check buyer wallet balance before swap (buyers now supply collateral directly in buySwap)
      const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());
      console.log("Buyer wallet before swap:", ethers.formatUnits(buyerWalletBefore, 6), "USDC");

      console.log("market total liq supplied:", availableLiquidity);

      // const [baseRate, poolFee, feeSpread, swapRate] = await swapCore.getSwapRateComponentsForTesting(
      //   marketId,
      //   notionalAmount,
      // );

      // // Test what calculateLPCollateral returns
      // const calculatedLpCollateral = await swapCore.calculateLPCollateralForTesting(
      //   notionalAmount,
      //   baseRate,
      //   market.swapTerm,
      //   market.leverageMultiplier,
      // );
      // console.log("Calculated LP collateral:", calculatedLpCollateral);
      const poolMetricsBefore = await swapCore.getPoolMetrics(marketId);

      // Execute buySwap
      const buySwapTx = await swapCore
        .connect(wallet2)
        .buySwap(marketId, notionalAmount, await wallet2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      /// Get pool metrics before and after swap
      console.log("poolMetricsBefore", poolMetricsBefore);

      // Verify buyer wallet balance was deducted (collateral transferred directly in buySwap)
      const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());

      const poolMetricsAfter = await swapCore.getPoolMetrics(marketId);
      console.log("poolMetricsAfter", poolMetricsAfter);
      const lockedCollateralSwap = poolMetricsAfter[2]; // lockedCollateral is now at index 2
      console.log("poolMetrics Collat", poolMetricsAfter[2]);
      console.log("lockedCollateralSwap", lockedCollateralSwap);

      console.log("Buyer wallet after swap:", ethers.formatUnits(buyerWalletAfter, 6), "USDC");
      expect(buyerWalletAfter).to.be.lt(buyerWalletBefore); // Buyer paid collateral + protocol fee

      // Verify pool collateral movements
      const expectedLpCollateralRequired = lockedCollateralSwap;
      /* calculate expected LP collateral backing this swap */
      expect(poolMetricsAfter.lockedCollateral).to.equal(
        poolMetricsBefore.lockedCollateral + expectedLpCollateralRequired,
      );
      expect(poolMetricsAfter.totalCollateral).to.equal(poolMetricsBefore.totalCollateral); // Should remain unchanged

      // Test LP market shares after buySwap
      //   const lpMarketShare = await swapCore.getLpMarketShare(marketId, await wallet1.getAddress());
      //   console.log("LP market share:", lpMarketShare);
      //   expect(lpMarketShare).to.be.equal(notionalAmount);

      // Check that available liquidity was reduced
      const availableLiquidityAfter = await views.getCalculatedAvailableLiquidity(marketId);
      expect(availableLiquidityAfter).to.be.lt(availableLiquidity);

      // console.log(
      //   "Base rate:",
      //   ethers.formatUnits(baseRate, 18),
      //   "(",
      //   (Number(ethers.formatUnits(baseRate, 18)) * 100).toFixed(2),
      //   "%)",
      // );
      // console.log("Pool fee:", poolFee, "(", (Number(ethers.formatUnits(poolFee, 18)) * 100).toFixed(2), "%)");
      // console.log(
      //   "Fee spread:",
      //   ethers.formatUnits(feeSpread, 18),
      //   "(",
      //   (Number(ethers.formatUnits(feeSpread, 18)) * 100).toFixed(2),
      //   "%)",
      // );
      // console.log("Final swap rate:", swapRate, "(", (Number(ethers.formatUnits(swapRate, 18)) * 100).toFixed(2), "%)");
      // swapId was captured from buySwap receipt above

      // Test swap position values
      // const [id, mktId, user, collateral, notional, rate, entryTimestamp, lpBacking] =
      //   await swapCore.getSwapPositionForTesting(swapId);
      const {
        marketId: mktId,
        userAddress: user,
        collateralBalance: collateral,
        notionalAmount: notional,
        swapRate: rate,
        entryTimestamp: entryTimestamp,
        poolCollateralBacking: lpBacking,
      } = await getSwapPositionForTesting(swapId, swapCore);

      console.log("swap values hello", swapId, mktId, user, collateral, notional, rate, lpBacking);
      expect(notional).to.equal(notionalAmount);
      // expect(rate).to.equal(swapRate); // From your earlier rate calculation
      expect(mktId).to.equal(marketId);
      // expect(collateral).to.be.equal(1470n);
      // LP collateral is rounded UP (ceiling) so split positions can't capture per-swap rounding
      // loss; the exact requirement here is fractional, so this is 1442 rather than the old floor 1441.
      expect(lpBacking).to.be.equal(1442n);
      console.log("Swap ID:", swapId, entryTimestamp);
      console.log("Swap collateral:", ethers.formatUnits(collateral, 6), "USDC");
    });

    it("should fail buySwap with insufficient buyer collateral", async function () {
      // Reset buyer approval to 0 to trigger allowance error
      await usdc.connect(wallet2).approve(await swapCore.target, 0);

      // Any swap that requires collateral will fail with insufficient allowance
      const notional = parseUnits("100", 6); // 100 USDC notional

      console.log("Attempting swap with zero approval - should fail");

      // Should fail due to insufficient allowance (safeTransferFrom reverts)
      // With the new flow, buySwap transfers collateral directly via safeTransferFrom
      await expect(
        swapCore
          .connect(wallet2)
          .buySwap(marketId, notional, await wallet2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(usdc, "ERC20InsufficientAllowance");
    });

    it("should fail buySwap with insufficient liquidity", async function () {
      const availableLiquidity = await views.getCalculatedAvailableLiquidity(marketId);
      console.log("Available liquidity:", ethers.formatUnits(availableLiquidity, 6), "USDC");

      // Try to swap more than available liquidity
      const excessiveNotional = availableLiquidity + parseUnits("1", 6); // 1 USDC more than available
      console.log("Attempting swap with notional:", ethers.formatUnits(excessiveNotional, 6), "USDC");

      // Should fail due to insufficient liquidity
      await expect(
        swapCore
          .connect(wallet2)
          .buySwap(marketId, excessiveNotional, await wallet2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(errors, "E508");
    });
  });
  describe("Post swap expiration collateral release, buyer owes", function () {
    let swapId: string;

    beforeEach(async function () {
      // Setup: LP supplies collateral, buyer supplies directly in buySwap
      const lpCollateralAmount = parseUnits("1000", 6); // 1000 USDC for LP
      const approvalAmount = parseUnits("2000", 6); // Approve more than needed

      // Approve USDC spending
      await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
      await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

      // LP supplies collateral
      await swapCore.connect(wallet1).supplyCollateral(marketId, lpCollateralAmount, await wallet1.getAddress(), 0); // LP

      // Buyer buys swap - collateral is transferred directly via safeTransferFrom
      const notionalAmount = parseUnits("10", 6); // 10 USDC notional
      const buySwapTx = await swapCore
        .connect(wallet2)
        .buySwap(marketId, notionalAmount, await wallet2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);
    });

    it("should allow LP to claim released collateral after payment", async function () {
      // Advance time past swap expiry
      await ethers.provider.send("evm_increaseTime", [86400]);
      await ethers.provider.send("evm_mine", []); // Just past 1 day

      // const [count1, expired1, obligations1] = await swapCore.debugCollateralReleaseLoopForTesting(
      //   marketId,
      //   await wallet1.getAddress(),
      // );
      // const [count2, expired2, obligations2] = await swapCore.debugCollateralReleaseLoopForTesting(
      //   marketId,
      //   await wallet2.getAddress(),
      // );

      // console.log("LP (wallet1) swaps:", count1, "expired:", expired1, "obligations:", obligations1);
      // console.log("Buyer (wallet2) swaps:", count2, "expired:", expired2, "obligations:", obligations2);

      // swapId is set in beforeEach

      // const [, , , , notionalSize, rate, ,] = await swapCore.getSwapPositionForTesting(swapId);
      const { notionalAmount: notionalSize, swapRate: rate } = await getSwapPositionForTesting(swapId, swapCore);

      // Check obligations before payment
      const buyerObligationBefore = await SwapFormulasLib.calculateSwapPayment(notionalSize, rate, BigInt(86400), 0, 0);
      const lpBalanceBefore = await swapCore.getLpValue(marketId, await wallet1.getAddress());
      // Buyer position via getPosition is always 0 now - collateral is held in swap positions
      // Track buyer wallet balance instead to verify funds are returned after settlement
      const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());

      console.log("Buyer obligation before:", buyerObligationBefore);
      console.log("LP balance before:", ethers.formatUnits(lpBalanceBefore, 6), "USDC");
      console.log("Buyer wallet before:", ethers.formatUnits(buyerWalletBefore, 6), "USDC");

      // Ensure buyer has enough USDC for payment
      const buyerBalance = await usdc.balanceOf(await wallet2.getAddress());
      if (buyerBalance < buyerObligationBefore) {
        const additionalNeeded = buyerObligationBefore - buyerBalance + parseUnits("10", 6);
        await usdc.connect(owner).mint(await wallet2.getAddress(), additionalNeeded);
      }
      // const [
      //   idBefore,
      //   mktIdBefore,
      //   userBefore,
      //   swapCollateralBefore,
      //   notionalBefore,
      //   rateBefore,
      //   entryTimestampBefore,
      //   lpBackingBefore,
      // ] = await swapCore.getSwapPositionForTesting(swapId);
      const {
        swapId: idBefore,
        marketId: mktIdBefore,
        userAddress: userBefore,
        collateralBalance: swapCollateralBefore,
        notionalAmount: notionalBefore,
        swapRate: rateBefore,
        entryTimestamp: entryTimestampBefore,
        poolCollateralBacking: lpBackingBefore,
      } = await getSwapPositionForTesting(swapId, swapCore);

      console.log(
        "swapPosValue before",
        idBefore,
        mktIdBefore,
        userBefore,
        swapCollateralBefore,
        notionalBefore,
        rateBefore,
        entryTimestampBefore,
        lpBackingBefore,
      );

      // Get pool metrics before and after settlement
      const poolMetricsBefore = await swapCore.getPoolMetrics(marketId);

      // Approve and make payment
      const paymentTx = await swapCore.connect(wallet2).makePayment([swapId]);
      const paymentReceipt = await paymentTx.wait();
      const paymentEvent = extractPaymentSettledEvent(paymentReceipt!, swapCore);

      console.log("SwapClosed event:");
      console.log("  floatingPayment:", paymentEvent.floatingPayment.toString());
      console.log("  fixedPayment:", paymentEvent.fixedPayment.toString());
      console.log("  amountSettled:", paymentEvent.amountSettled.toString());

      // Capture market state AFTER payment
      const {
        swapId: id,
        marketId: mktId,
        userAddress: user,
        collateralBalance: swapCollateral,
        notionalAmount: notional,
        swapRate: swapRate,
        entryTimestamp: entryTimestamp,
        poolCollateralBacking: lpBacking,
        entryFloatingIndex,
      } = await getSwapPositionForTesting(swapId, swapCore);

      // These fields come from the SwapClosed event, not the swap position
      const totalPaymentsMade = paymentEvent.totalPaymentsMade;
      const netRecipient = paymentEvent.netRecipient;

      console.log("DEBUG - Before collateral release:");
      // console.log("  swap.lpCollateralReleased:", await swapCore.getSwapLpCollateralReleasedForTesting(swapId));
      console.log("  swap.totalLpCollateralBacking > 0:", lpBacking > 0);
      console.log("  isLp:", true); // You're calling as LP (wallet1)

      console.log("DEBUG - After makePayment:");
      console.log("  swap.lpCollateralReleased:" /* need getter for this */);
      console.log("  swap.totalLpCollateralBacking:", lpBacking);

      console.log("DEBUG - Expiry check:");
      const currentBlockTime = (await ethers.provider.getBlock("latest"))!.timestamp;
      console.log("  currentTime (blockchain):", currentBlockTime);
      console.log("  currentTime >= swapExpiry (blockchain):", currentBlockTime >= Number(entryTimestamp) + 86400);
      console.log("  swapExpiry:", entryTimestamp + BigInt(86400));
      console.log(
        "  currentTime >= swapExpiry (javascript):",
        Math.floor(Date.now() / 1000) >= Number(entryTimestamp + BigInt(86400)),
      );

      console.log(
        "Seconds elapsed expected: 86460",
        id,
        mktId,
        user,
        swapCollateral,
        notional,
        swapRate,
        entryTimestamp,
      );

      console.log("SECONDS_IN_YEAR:", 31536000);

      // Check obligations after payment

      // Check LP obligation shares after payment

      console.log("entryFloatingIndex", entryFloatingIndex);

      // Check final balances
      const lpBalanceAfter = await swapCore.getLpValue(marketId, await wallet1.getAddress());
      // Buyer wallet balance after settlement (collateral returned directly to wallet)
      const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());

      const poolMetricsAfter = await swapCore.getPoolMetrics(marketId);

      console.log("totalPaymentsMade and netRecipient", totalPaymentsMade, netRecipient);
      expect(netRecipient).to.be.equal(0);

      const lpClaimAmount = totalPaymentsMade;
      const newLpBalance = lpBalanceBefore + lpBackingBefore + totalPaymentsMade;
      // Buyer's wallet receives their collateral minus net payment owed
      const expectedBuyerWalletChange = swapCollateralBefore - totalPaymentsMade;

      console.log("=== ACTUAL CHANGES ===");
      console.log("LP balance change:", lpBalanceAfter - lpBalanceBefore, "USDC");
      console.log("Buyer wallet change:", buyerWalletAfter - buyerWalletBefore, "USDC");
      console.log("Net payment amount:", totalPaymentsMade, "USDC");

      console.log("LP balance after:", lpBalanceAfter, totalPaymentsMade, swapCollateralBefore, "USDC");
      console.log("buyer wallet check", buyerWalletBefore, buyerWalletAfter, expectedBuyerWalletChange);
      console.log("Actual claimed amount:", lpClaimAmount, lpBalanceAfter, newLpBalance);

      // Pool metrics tests - verify collateral release and pool value changes
      expect(poolMetricsAfter.lockedCollateral).to.equal(poolMetricsBefore.lockedCollateral - lpBackingBefore);
      console.log("Net amount:", totalPaymentsMade, "USDC");

      expect(poolMetricsAfter.lockedCollateral).to.equal(0); // All collateral should be released

      // Position and payment tests
      // expect(buyerObligationBefore).to.be.equal(1397n);
      // Buyer's wallet should have received collateral minus net payment
      expect(buyerWalletAfter - buyerWalletBefore).to.be.equal(expectedBuyerWalletChange);
    });
  });

  describe("Negative Rate Support", function () {
    let negativeRateMarketId: string;
    let negativeReferenceRateOracle: any;
    let negativeBaseSwapRateOracle: any;

    beforeEach(async function () {
      // Deploy oracles with negative rates
      const MockOracle = await ethers.getContractFactory("MockOracle");
      negativeReferenceRateOracle = await MockOracle.deploy();
      negativeBaseSwapRateOracle = await MockOracle.deploy();
      const riskPremiumOracle = await MockOracle.deploy();

      // Set negative rates: -2% in WAD
      await negativeBaseSwapRateOracle.setValue(parseUnits("-0.02", 18)); // -2% in WAD
      await negativeReferenceRateOracle.setValue(parseUnits("-0.02", 18)); // -2% in WAD
      await riskPremiumOracle.setValue(parseUnits("0", 18)); // 0% risk premium

      // Fee values
      const utilFeeSlopeWad = parseUnits("0.01", 18);
      const kinkUtilization = parseUnits("0.9", 18);
      const maxKinkFeeWad = parseUnits("0.05", 18);
      const earlyExitFee = parseUnits("0", 18);

      // Create market with negative rates
      const leverageMultiplier = parseUnits("95", 16);
      const swapTerm = 86400;
      const liquidationIncentive = parseUnits("0", 18);
      const numBuckets = 25;
      const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

      const tx = await swapCore.createMarket(
        negativeReferenceRateOracle.target,
        negativeBaseSwapRateOracle.target, // fixedBaseSwapRateOracle
        negativeBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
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
        2, // rateConvention (SpotCompoundRate) — permits the negative floating index to decrease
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
            negativeRateMarketId = parsed.args.marketId;
            break;
          }
        } catch {}
      }
      if (!negativeRateMarketId) throw new Error("MarketCreated event not found for negative rate market");

      // Setup: LP supplies collateral, buyer supplies directly in buySwap
      const lpCollateralAmount = parseUnits("1000", 6);
      const approvalAmount = parseUnits("2000", 6);

      await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
      await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

      await swapCore
        .connect(wallet1)
        .supplyCollateral(negativeRateMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
    });

    it("should successfully create a swap with negative base rate", async function () {
      const notionalAmount = parseUnits("10", 6); // 10 USDC notional

      // Execute buySwap with negative rates
      const buySwapTx = await swapCore
        .connect(wallet2)
        .buySwap(
          negativeRateMarketId,
          notionalAmount,
          await wallet2.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get swap position details
      const swapPosition = await getSwapPositionForTesting(swapId, swapCore);

      console.log("Negative rate swap - Base Rate:", swapPosition.baseRate.toString());
      console.log("Negative rate swap - Swap Rate:", swapPosition.swapRate.toString());

      // Verify the base rate is negative
      expect(swapPosition.baseRate).to.be.lt(0);
      // Swap rate = base rate + fees, so may still be positive if fees > |base rate|
      // but should be less than the fees alone
      expect(swapPosition.notionalAmount).to.equal(notionalAmount);
    });

    it("should correctly settle swap with negative floating rate (LP owes buyer)", async function () {
      const notionalAmount = parseUnits("10", 6);

      // Execute buySwap
      const buySwapTx = await swapCore
        .connect(wallet2)
        .buySwap(
          negativeRateMarketId,
          notionalAmount,
          await wallet2.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get initial positions
      const lpBalanceBefore = await swapCore.getLpValue(negativeRateMarketId, await wallet1.getAddress());
      // Buyer balance is tracked via wallet, not getPosition (which returns 0 for buyers)
      const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());

      console.log("LP balance before settlement:", ethers.formatUnits(lpBalanceBefore, 6), "USDC");
      console.log("Buyer wallet before settlement:", ethers.formatUnits(buyerWalletBefore, 6), "USDC");

      // Advance time past swap expiry
      await ethers.provider.send("evm_increaseTime", [86400]);
      await ethers.provider.send("evm_mine", []);

      // Get swap details before settlement
      const swapBefore = await getSwapPositionForTesting(swapId, swapCore);

      console.log("Swap rate (should include fees):", swapBefore.swapRate.toString());

      // Make payment to settle
      const negTx = await swapCore.connect(wallet2).makePayment([swapId]);
      const negReceipt = await negTx.wait();
      const negEvent = extractPaymentSettledEvent(negReceipt!, swapCore);

      // Get swap after settlement
      const swapAfter = await getSwapPositionForTesting(swapId, swapCore);

      console.log("Net recipient:", negEvent.netRecipient.toString()); // 0 = LP, 1 = Buyer
      console.log("Total payments made:", negEvent.totalPaymentsMade.toString());
      console.log("Fixed payment:", negEvent.fixedPayment.toString());
      console.log("Floating payment:", negEvent.floatingPayment.toString());

      // Get final positions
      const lpBalanceAfter = await swapCore.getLpValue(negativeRateMarketId, await wallet1.getAddress());
      // Buyer receives collateral directly to wallet after settlement
      const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());

      console.log("LP balance after settlement:", ethers.formatUnits(lpBalanceAfter, 6), "USDC");
      console.log("Buyer wallet after settlement:", ethers.formatUnits(buyerWalletAfter, 6), "USDC");

      // The swap should have settled properly
      expect(swapAfter.settled).to.equal(true);
    });

    it("should calculate payments correctly with negative rates", async function () {
      const notionalAmount = parseUnits("10", 6); // 10 USDC

      // Execute buySwap
      const buySwapTx = await swapCore
        .connect(wallet2)
        .buySwap(
          negativeRateMarketId,
          notionalAmount,
          await wallet2.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const buySwapReceipt = await buySwapTx.wait();
      const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Get swap details
      const swapBefore = await getSwapPositionForTesting(swapId, swapCore);

      // Store the swap rate for calculation verification
      const swapRate = swapBefore.swapRate;
      console.log("Swap rate:", swapRate.toString());

      // Advance time past swap expiry (1 day = 86400 seconds)
      const timeElapsed = 86400;
      await ethers.provider.send("evm_increaseTime", [timeElapsed]);
      await ethers.provider.send("evm_mine", []);

      // Make payment to settle
      const calcTx = await swapCore.connect(wallet2).makePayment([swapId]);
      const calcReceipt = await calcTx.wait();
      const calcEvent = extractPaymentSettledEvent(calcReceipt!, swapCore);

      console.log("Floating payment:", calcEvent.floatingPayment.toString());

      // Calculate expected fixed payment using SwapFormulas logic:
      // payment = notional * rate * timeElapsed / (SECONDS_IN_YEAR * WAD)
      // For negative rate, this should be negative
      const SECONDS_IN_YEAR = 31536000n;
      const WAD = BigInt(1e18);

      // Fixed payment calculation (rate can be negative)
      const expectedFixedPayment =
        (BigInt(notionalAmount) * BigInt(swapRate) * BigInt(timeElapsed)) / (SECONDS_IN_YEAR * WAD);

      console.log("Expected fixed payment (signed):", expectedFixedPayment.toString());
      console.log("Actual fixed payment (from event):", calcEvent.fixedPayment.toString());

      // Fixed payment magnitude should match expected (within rounding)
      // expectedFixedPayment is signed; fixedPayment from event is absolute
      const expectedFixedAbs = expectedFixedPayment < 0n ? -expectedFixedPayment : expectedFixedPayment;
      expect(calcEvent.fixedPayment).to.be.closeTo(expectedFixedAbs, 2);

      // Verify net obligation calculation (from event, not swap position)
      const totalPaymentsMade = calcEvent.totalPaymentsMade;
      console.log("Total payments made (net obligation):", totalPaymentsMade.toString());

      // Total payments should be non-negative (it's the absolute value of net)
      expect(totalPaymentsMade).to.be.gte(0);
    });

    it("should calculate correct collateral requirements with negative rates (using absolute value)", async function () {
      // Test that collateral calculation works correctly with negative rates
      // Collateral should be based on absolute value of rate

      const availableLiquidity = await views.getCalculatedAvailableLiquidity(negativeRateMarketId);
      console.log("Available liquidity with negative rate:", ethers.formatUnits(availableLiquidity, 6), "USDC");

      // Liquidity should be positive and calculated based on |rate|
      expect(availableLiquidity).to.be.gt(0);

      // Execute a swap to verify collateral requirements work
      const notionalAmount = parseUnits("10", 6);
      // Track wallet balance to see how much collateral was transferred in buySwap
      const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());

      await swapCore
        .connect(wallet2)
        .buySwap(
          negativeRateMarketId,
          notionalAmount,
          await wallet2.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );

      const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());
      const collateralUsed = buyerWalletBefore - buyerWalletAfter;

      console.log("Buyer collateral used:", ethers.formatUnits(collateralUsed, 6), "USDC");

      // Collateral should be positive (based on |rate|)
      expect(collateralUsed).to.be.gt(0);
    });

    it("should handle rate index decrease with negative floating rate", async function () {
      // This tests that the floating rate index can decrease (but stay positive)
      // when the reference rate is negative

      // Execute a swap to capture the oracle index at entry
      const notionalAmount = parseUnits("10", 6);
      const tx1 = await swapCore
        .connect(wallet2)
        .buySwap(
          negativeRateMarketId,
          notionalAmount,
          await wallet2.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt1 = await tx1.wait();
      const swap1Id = extractSwapIdFromReceipt(receipt1!, swapCore);
      const swap1 = await getSwapPositionForTesting(swap1Id, swapCore);
      const indexBefore = swap1.entryFloatingIndex;
      console.log("Floating index before:", indexBefore.toString());

      // Advance time
      await ethers.provider.send("evm_increaseTime", [43200]);
      await ethers.provider.send("evm_mine", []); // 12 hours

      // Buy a second swap to capture the updated oracle index
      const tx2 = await swapCore
        .connect(wallet2)
        .buySwap(
          negativeRateMarketId,
          notionalAmount,
          await wallet2.getAddress(),
          2n ** 255n - 1n,
          0n,
          2n ** 256n - 1n,
        );
      const receipt2 = await tx2.wait();
      const swap2Id = extractSwapIdFromReceipt(receipt2!, swapCore);
      const swap2 = await getSwapPositionForTesting(swap2Id, swapCore);
      const indexAfter = swap2.entryFloatingIndex;
      console.log("Floating index after:", indexAfter.toString());

      // With negative rates, index should decrease
      expect(indexAfter).to.be.lt(indexBefore);
      // But index should still be positive
      expect(indexAfter).to.be.gt(0);
    });
  });

  describe("Rate Symmetry: Inverse Negative Rate Tests", function () {
    // Helper function to assert symmetric values within tolerance
    function assertSymmetricValues(
      positiveValue: bigint,
      negativeValue: bigint,
      tolerance: bigint,
      description: string,
    ): void {
      const diff = positiveValue > negativeValue ? positiveValue - negativeValue : negativeValue - positiveValue;
      expect(diff).to.be.lte(
        tolerance,
        `${description}: Expected symmetric values within tolerance ${tolerance}, got diff ${diff}`,
      );
    }

    // Helper function to create paired markets with +R and -R rates
    async function createPairedMarkets(baseRate: bigint): Promise<{
      positiveMarketId: string;
      negativeMarketId: string;
      positiveRefOracle: any;
      positiveBaseOracle: any;
      negativeRefOracle: any;
      negativeBaseOracle: any;
    }> {
      const MockOracle = await ethers.getContractFactory("MockOracle");
      const riskPremiumOracle = await MockOracle.deploy();
      await riskPremiumOracle.setValue(parseUnits("0", 18));

      // Create positive rate oracles
      const positiveRefOracle = await MockOracle.deploy();
      const positiveBaseOracle = await MockOracle.deploy();
      await positiveRefOracle.setValue(baseRate);
      await positiveBaseOracle.setValue(baseRate);

      // Create negative rate oracles
      const negativeRefOracle = await MockOracle.deploy();
      const negativeBaseOracle = await MockOracle.deploy();
      await negativeRefOracle.setValue(-baseRate);
      await negativeBaseOracle.setValue(-baseRate);

      // Market parameters (identical for both)
      const utilFeeSlopeWad = parseUnits("0.01", 18);
      const kinkUtilization = parseUnits("0.9", 18);
      const maxKinkFeeWad = parseUnits("0.05", 18);
      const earlyExitFee = parseUnits("0", 18);
      const leverageMultiplier = parseUnits("95", 16);
      const swapTerm = 86400;
      const liquidationIncentive = parseUnits("0", 18);
      const numBuckets = 25;
      const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

      // Create positive rate market
      const posTx = await swapCore.createMarket(
        positiveRefOracle.target,
        positiveBaseOracle.target, // fixedBaseSwapRateOracle
        positiveBaseOracle.target, // floatingBaseSwapRateOracle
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
        false,
        1, // minCollateral
        2, // rateConvention (SpotCompoundRate) — permits the negative floating index to decrease
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        ethers.ZeroAddress, // expectedFeeToken
        0, // maxFeeAmount
        ethers.MaxUint256, // deadline
      );
      const posReceipt = await posTx.wait();
      let positiveMarketId = "";
      for (const log of posReceipt!.logs) {
        try {
          const parsed = swapCore.interface.parseLog(log);
          if (parsed && parsed.name === "MarketCreated") {
            positiveMarketId = parsed.args.marketId;
            break;
          }
        } catch {}
      }

      // Create negative rate market
      const negTx = await swapCore.createMarket(
        negativeRefOracle.target,
        negativeBaseOracle.target, // fixedBaseSwapRateOracle
        negativeBaseOracle.target, // floatingBaseSwapRateOracle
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
        false,
        1, // minCollateral
        2, // rateConvention (SpotCompoundRate) — permits the negative floating index to decrease
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        ethers.ZeroAddress, // expectedFeeToken
        0, // maxFeeAmount
        ethers.MaxUint256, // deadline
      );
      const negReceipt = await negTx.wait();
      let negativeMarketId = "";
      for (const log of negReceipt!.logs) {
        try {
          const parsed = swapCore.interface.parseLog(log);
          if (parsed && parsed.name === "MarketCreated") {
            negativeMarketId = parsed.args.marketId;
            break;
          }
        } catch {}
      }

      return {
        positiveMarketId,
        negativeMarketId,
        positiveRefOracle,
        positiveBaseOracle,
        negativeRefOracle,
        negativeBaseOracle,
      };
    }

    // Helper function to execute symmetric swap pair
    async function executeSymmetricSwapPair(
      positiveMarketId: string,
      negativeMarketId: string,
      notionalAmount: bigint,
      buyer: any,
    ): Promise<{ positiveSwapId: string; negativeSwapId: string }> {
      // Age the seeded liquidity a full seasoning window so both buys price at the seasoned
      // utilization fee; an unseasoned fee is asymmetric across the +R/-R pair (swapRate = rate + fee)
      await ethers.provider.send("evm_increaseTime", [3601]);
      await ethers.provider.send("evm_mine", []);

      const positiveTx = await swapCore
        .connect(buyer)
        .buySwap(positiveMarketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const positiveReceipt = await positiveTx.wait();
      const positiveSwapId = extractSwapIdFromReceipt(positiveReceipt!, swapCore);

      const negativeTx = await swapCore
        .connect(buyer)
        .buySwap(negativeMarketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const negativeReceipt = await negativeTx.wait();
      const negativeSwapId = extractSwapIdFromReceipt(negativeReceipt!, swapCore);

      return { positiveSwapId, negativeSwapId };
    }

    describe("Payment Calculations", function () {
      it("should calculate equal fixed payment magnitudes for +R and -R rates", async function () {
        const testRate = parseUnits("0.05", 18); // 5%
        const notionalAmount = parseUnits("100", 6); // 100 USDC

        // Create paired markets
        const markets = await createPairedMarkets(testRate);

        // Setup: LP supplies collateral to both markets
        const lpCollateralAmount = parseUnits("100", 6);
        const approvalAmount = parseUnits("500", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.positiveMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.negativeMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);

        // Execute swaps
        const swaps = await executeSymmetricSwapPair(
          markets.positiveMarketId,
          markets.negativeMarketId,
          notionalAmount,
          wallet2,
        );

        // Advance time by 1 day (full swap term)
        await ethers.provider.send("evm_increaseTime", [86400]);
        await ethers.provider.send("evm_mine", []);

        // Settle both swaps
        const posTx1 = await swapCore.makePayment([swaps.positiveSwapId]);
        const posReceipt1 = await posTx1.wait();
        const posEvent1 = extractPaymentSettledEvent(posReceipt1!, swapCore);

        const negTx1 = await swapCore.makePayment([swaps.negativeSwapId]);
        const negReceipt1 = await negTx1.wait();
        const negEvent1 = extractPaymentSettledEvent(negReceipt1!, swapCore);

        console.log("\n=== Payment Magnitude Symmetry Test ===");
        console.log("Comparing two separate swaps with inverted rates:");
        console.log("\n+5% Rate Swap:");
        console.log("  Net Recipient:    ", posEvent1.netRecipient === 0 ? "LP receives" : "Buyer receives");
        console.log("  Total Paid:       ", posEvent1.totalPaymentsMade.toString());
        console.log("  Fixed Payment:    ", posEvent1.fixedPayment.toString());
        console.log("  Floating Payment: ", posEvent1.floatingPayment.toString());

        console.log("\n-5% Rate Swap:");
        console.log("  Net Recipient:    ", negEvent1.netRecipient === 0 ? "LP receives" : "Buyer receives");
        console.log("  Total Paid:       ", negEvent1.totalPaymentsMade.toString());
        console.log("  Fixed Payment:    ", negEvent1.fixedPayment.toString());
        console.log("  Floating Payment: ", negEvent1.floatingPayment.toString());

        console.log("\n✓ Payment magnitudes are EQUAL, but direction is INVERTED");

        // Assert: Total payment magnitudes should be equal (within rounding tolerance)
        assertSymmetricValues(posEvent1.totalPaymentsMade, negEvent1.totalPaymentsMade, 2n, "Total payment magnitudes");

        // Assert: Fixed payment magnitudes should be symmetric
        assertSymmetricValues(posEvent1.fixedPayment, negEvent1.fixedPayment, 2n, "Fixed payment magnitudes");

        // Assert: Floating payment magnitudes should be symmetric
        assertSymmetricValues(posEvent1.floatingPayment, negEvent1.floatingPayment, 2n, "Floating payment magnitudes");
      });

      it("should invert net recipient when rates are inverted", async function () {
        const testRate = parseUnits("0.05", 18); // 5%
        const notionalAmount = parseUnits("100", 6); // 100 USDC

        // Create paired markets
        const markets = await createPairedMarkets(testRate);

        // Setup: LP supplies collateral to both markets
        const lpCollateralAmount = parseUnits("100", 6);
        const approvalAmount = parseUnits("500", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.positiveMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.negativeMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);

        // Execute swaps
        const swaps = await executeSymmetricSwapPair(
          markets.positiveMarketId,
          markets.negativeMarketId,
          notionalAmount,
          wallet2,
        );

        // Move oracle rates to 0 so floating diverges from fixed
        // +5% fixed payer now pays more than receives → LP receives
        // -5% fixed payer now receives more than pays → Buyer receives
        await markets.positiveRefOracle.setValue(0);
        await markets.negativeRefOracle.setValue(0);

        // Advance time by 1 day
        await ethers.provider.send("evm_increaseTime", [86400]);
        await ethers.provider.send("evm_mine", []);

        // Settle both swaps and capture events
        const posInvertTx = await swapCore.makePayment([swaps.positiveSwapId]);
        const posInvertReceipt = await posInvertTx.wait();
        const posInvertEvent = extractPaymentSettledEvent(posInvertReceipt!, swapCore);

        const negInvertTx = await swapCore.makePayment([swaps.negativeSwapId]);
        const negInvertReceipt = await negInvertTx.wait();
        const negInvertEvent = extractPaymentSettledEvent(negInvertReceipt!, swapCore);

        console.log("\n=== Net Recipient Inversion Test ===");
        console.log("Two swaps with same notional, inverted rates:\n");

        const posNet = posInvertEvent.netRecipient === 0;
        const negNet = negInvertEvent.netRecipient === 0;

        console.log("+5% Rate Swap → Net Payment:", posInvertEvent.totalPaymentsMade.toString());
        console.log("  Direction:", posNet ? "Buyer pays → LP" : "LP pays → Buyer");

        console.log("\n-5% Rate Swap → Net Payment:", negInvertEvent.totalPaymentsMade.toString());
        console.log("  Direction:", negNet ? "Buyer pays → LP" : "LP pays → Buyer");

        console.log(
          "\n✓ Payment magnitudes equal, direction INVERTED:",
          posNet !== negNet ? "YES" : "NO (fees dominate)",
        );

        // Assert: Net recipients should be different (inverted)
        expect(posInvertEvent.netRecipient).to.not.equal(
          negInvertEvent.netRecipient,
          "Net recipients should be inverted",
        );

        // Assert: Total payments made should have similar magnitudes (within tolerance)
        assertSymmetricValues(
          posInvertEvent.totalPaymentsMade,
          negInvertEvent.totalPaymentsMade,
          2n, // Slightly larger tolerance for total
          "Total payments made magnitudes",
        );
      });
    });

    describe("Collateral Requirements", function () {
      it("should require identical buyer collateral for +R and -R (uses abs(rate))", async function () {
        const testRate = parseUnits("0.05", 18); // 5%
        const notionalAmount = parseUnits("100", 6); // 100 USDC

        // Create paired markets
        const markets = await createPairedMarkets(testRate);

        // Setup: LP supplies collateral to both markets
        const lpCollateralAmount = parseUnits("100", 6);
        const approvalAmount = parseUnits("500", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.positiveMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.negativeMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);

        // Age both deposits a full seasoning window so both buys price at the same seasoned
        // utilization fee (partially-seasoned pools would charge each side a slightly different fee)
        await ethers.provider.send("evm_increaseTime", [3601]);
        await ethers.provider.send("evm_mine", []);

        // Track buyer balance before swaps
        const buyerBalanceBefore = await usdc.balanceOf(await wallet2.getAddress());

        // Execute positive rate swap
        const positiveTx = await swapCore
          .connect(wallet2)
          .buySwap(
            markets.positiveMarketId,
            notionalAmount,
            await wallet2.getAddress(),
            2n ** 255n - 1n,
            0n,
            2n ** 256n - 1n,
          );
        await positiveTx.wait();

        const buyerBalanceAfterPositive = await usdc.balanceOf(await wallet2.getAddress());
        const positiveCollateralUsed = buyerBalanceBefore - buyerBalanceAfterPositive;

        // Execute negative rate swap
        const negativeTx = await swapCore
          .connect(wallet2)
          .buySwap(
            markets.negativeMarketId,
            notionalAmount,
            await wallet2.getAddress(),
            2n ** 255n - 1n,
            0n,
            2n ** 256n - 1n,
          );
        await negativeTx.wait();

        const buyerBalanceAfterNegative = await usdc.balanceOf(await wallet2.getAddress());
        const negativeCollateralUsed = buyerBalanceAfterPositive - buyerBalanceAfterNegative;

        console.log("\n=== Collateral Symmetry Test ===");
        console.log("Positive Rate Collateral Used:", positiveCollateralUsed.toString());
        console.log("Negative Rate Collateral Used:", negativeCollateralUsed.toString());

        // Assert: Collateral used should be identical (effectiveRate uses abs)
        expect(positiveCollateralUsed).to.equal(negativeCollateralUsed, "Buyer collateral should be identical for ±R");
      });
    });

    describe("Index Mechanics", function () {
      it("should move index up for +R and down for -R symmetrically", async function () {
        const testRate = parseUnits("0.05", 18); // 5%
        const notionalAmount = parseUnits("100", 6);

        // Create paired markets
        const markets = await createPairedMarkets(testRate);

        // Setup: LP supplies collateral to both markets
        const lpCollateralAmount = parseUnits("100", 6);
        const approvalAmount = parseUnits("500", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.positiveMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.negativeMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);

        // Execute swaps to capture initial index
        const swaps = await executeSymmetricSwapPair(
          markets.positiveMarketId,
          markets.negativeMarketId,
          notionalAmount,
          wallet2,
        );

        // Get initial indices
        const positiveSwapInitial = await getSwapPositionForTesting(swaps.positiveSwapId, swapCore);
        const negativeSwapInitial = await getSwapPositionForTesting(swaps.negativeSwapId, swapCore);

        const initialIndexPositive = positiveSwapInitial.entryFloatingIndex;
        const initialIndexNegative = negativeSwapInitial.entryFloatingIndex;

        console.log("\n=== Index Movement Symmetry Test ===");
        console.log("Initial Index (Positive Market):", initialIndexPositive.toString());
        console.log("Initial Index (Negative Market):", initialIndexNegative.toString());

        // Advance time by 1 day
        await ethers.provider.send("evm_increaseTime", [86400]);
        await ethers.provider.send("evm_mine", []);

        // Create new swaps to capture updated index
        const swaps2 = await executeSymmetricSwapPair(
          markets.positiveMarketId,
          markets.negativeMarketId,
          notionalAmount,
          wallet2,
        );

        const positiveSwapFinal = await getSwapPositionForTesting(swaps2.positiveSwapId, swapCore);
        const negativeSwapFinal = await getSwapPositionForTesting(swaps2.negativeSwapId, swapCore);

        const finalIndexPositive = positiveSwapFinal.entryFloatingIndex;
        const finalIndexNegative = negativeSwapFinal.entryFloatingIndex;

        console.log("Final Index (Positive Market):", finalIndexPositive.toString());
        console.log("Final Index (Negative Market):", finalIndexNegative.toString());

        // Calculate index changes
        const indexIncreasePositive = finalIndexPositive - initialIndexPositive;
        const indexDecreaseNegative = initialIndexNegative - finalIndexNegative;

        console.log("\n--- Index Changes ---");
        console.log(
          "Positive Rate: Index INCREASED from",
          initialIndexPositive.toString(),
          "to",
          finalIndexPositive.toString(),
        );
        console.log("  → Change: +", indexIncreasePositive.toString());
        console.log(
          "Negative Rate: Index DECREASED from",
          initialIndexNegative.toString(),
          "to",
          finalIndexNegative.toString(),
        );
        console.log("  → Change: -", indexDecreaseNegative.toString());
        console.log(
          "Magnitude Difference:",
          (indexIncreasePositive > indexDecreaseNegative
            ? indexIncreasePositive - indexDecreaseNegative
            : indexDecreaseNegative - indexIncreasePositive
          ).toString(),
        );

        // Assert: Index should increase for positive rate
        expect(finalIndexPositive).to.be.gt(initialIndexPositive, "Index should increase with positive rate");

        // Assert: Index should decrease for negative rate
        expect(finalIndexNegative).to.be.lt(initialIndexNegative, "Index should decrease with negative rate");

        // Assert: Magnitude of changes should be symmetric (within tolerance)
        // Note: Index calculations involve compound interest over time, so we need larger tolerance
        const indexTolerance = (indexIncreasePositive * 1n) / 1000n; // 0.1% tolerance
        assertSymmetricValues(
          indexIncreasePositive,
          indexDecreaseNegative,
          indexTolerance,
          "Index movement magnitudes",
        );
      });
    });

    describe("Full Lifecycle Symmetry", function () {
      it("should demonstrate complete inverse behavior across full swap lifecycle", async function () {
        const testRate = parseUnits("0.05", 18); // 5%
        const notionalAmount = parseUnits("100", 6);

        // Create paired markets
        const markets = await createPairedMarkets(testRate);

        // Setup: LP supplies collateral to both markets
        const lpCollateralAmount = parseUnits("100", 6);
        const approvalAmount = parseUnits("500", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.positiveMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        await swapCore
          .connect(wallet1)
          .supplyCollateral(markets.negativeMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);

        // Execute swaps
        const swaps = await executeSymmetricSwapPair(
          markets.positiveMarketId,
          markets.negativeMarketId,
          notionalAmount,
          wallet2,
        );

        // Move oracle rates to 0 so floating diverges from fixed
        // +5% fixed payer now pays more than receives → LP receives
        // -5% fixed payer now receives more than pays → Buyer receives
        await markets.positiveRefOracle.setValue(0);
        await markets.negativeRefOracle.setValue(0);

        // Advance time by full swap term
        await ethers.provider.send("evm_increaseTime", [86400]);
        await ethers.provider.send("evm_mine", []);

        // Settle both swaps
        const posTx2 = await swapCore.makePayment([swaps.positiveSwapId]);
        const posReceipt2 = await posTx2.wait();
        const posEvent2 = extractPaymentSettledEvent(posReceipt2!, swapCore);

        const negTx2 = await swapCore.makePayment([swaps.negativeSwapId]);
        const negReceipt2 = await negTx2.wait();
        const negEvent2 = extractPaymentSettledEvent(negReceipt2!, swapCore);

        // Get final swap positions
        const positiveSwap = await getSwapPositionForTesting(swaps.positiveSwapId, swapCore);
        const negativeSwap = await getSwapPositionForTesting(swaps.negativeSwapId, swapCore);

        console.log("\n=== Full Lifecycle Symmetry Test ===");
        console.log("--- Positive Rate Scenario ---");
        console.log("Base Rate:", positiveSwap.baseRate.toString());
        console.log("Swap Rate:", positiveSwap.swapRate.toString());
        console.log("Net Recipient:", posEvent2.netRecipient === 0 ? "LP" : "Buyer");
        console.log("Total Payments Made:", posEvent2.totalPaymentsMade.toString());
        console.log("Fixed Payment:", posEvent2.fixedPayment.toString());
        console.log("Floating Payment:", posEvent2.floatingPayment.toString());
        console.log("Settled:", positiveSwap.settled);

        console.log("\n--- Negative Rate Scenario ---");
        console.log("Base Rate:", negativeSwap.baseRate.toString());
        console.log("Swap Rate:", negativeSwap.swapRate.toString());
        console.log("Net Recipient:", negEvent2.netRecipient === 0 ? "LP" : "Buyer");
        console.log("Total Payments Made:", negEvent2.totalPaymentsMade.toString());
        console.log("Fixed Payment:", negEvent2.fixedPayment.toString());
        console.log("Floating Payment:", negEvent2.floatingPayment.toString());
        console.log("Settled:", negativeSwap.settled);

        // Comprehensive assertions
        // 1. Base rates should be opposite signs
        expect(positiveSwap.baseRate).to.be.gt(0, "Positive market base rate should be positive");
        expect(negativeSwap.baseRate).to.be.lt(0, "Negative market base rate should be negative");

        // 2. Net recipients should be inverted
        expect(posEvent2.netRecipient).to.not.equal(negEvent2.netRecipient, "Net recipients should be inverted");

        // 4. Both swaps should be settled
        expect(positiveSwap.settled).to.equal(true);
        expect(negativeSwap.settled).to.equal(true);

        // 5. Total payments should have similar magnitudes
        assertSymmetricValues(
          posEvent2.totalPaymentsMade,
          negEvent2.totalPaymentsMade,
          2n,
          "Total payments magnitudes",
        );

        // 6. Fixed payment magnitudes should be symmetric
        assertSymmetricValues(posEvent2.fixedPayment, negEvent2.fixedPayment, 2n, "Fixed payment magnitudes");

        // 7. Floating payment magnitudes should be symmetric
        assertSymmetricValues(posEvent2.floatingPayment, negEvent2.floatingPayment, 2n, "Floating payment magnitudes");
      });
    });

    describe("Edge Cases: Multiple Rate Magnitudes", function () {
      const testRates = [
        { rate: parseUnits("0.01", 18), label: "±1%" },
        { rate: parseUnits("0.05", 18), label: "±5%" },
        { rate: parseUnits("0.10", 18), label: "±10%" },
      ];

      testRates.forEach(({ rate, label }) => {
        it(`should maintain payment symmetry for ${label} rate`, async function () {
          // Mint fresh USDC for this test iteration
          const mintAmount = parseUnits("1000", 6);
          await usdc.connect(owner).mint(await wallet1.getAddress(), mintAmount);
          await usdc.connect(owner).mint(await wallet2.getAddress(), mintAmount);

          const notionalAmount = parseUnits("100", 6);

          // Create paired markets
          const markets = await createPairedMarkets(rate);

          // Setup: LP supplies collateral to both markets
          const lpCollateralAmount = parseUnits("100", 6);
          const approvalAmount = parseUnits("500", 6);

          await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
          await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

          await swapCore
            .connect(wallet1)
            .supplyCollateral(markets.positiveMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
          await swapCore
            .connect(wallet1)
            .supplyCollateral(markets.negativeMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);

          // Execute swaps
          const swaps = await executeSymmetricSwapPair(
            markets.positiveMarketId,
            markets.negativeMarketId,
            notionalAmount,
            wallet2,
          );

          // Advance time
          await ethers.provider.send("evm_increaseTime", [86400]);
          await ethers.provider.send("evm_mine", []);

          // Settle both swaps
          const posTx3 = await swapCore.makePayment([swaps.positiveSwapId]);
          const posReceipt3 = await posTx3.wait();
          const posEvent3 = extractPaymentSettledEvent(posReceipt3!, swapCore);

          const negTx3 = await swapCore.makePayment([swaps.negativeSwapId]);
          const negReceipt3 = await negTx3.wait();
          const negEvent3 = extractPaymentSettledEvent(negReceipt3!, swapCore);

          // Higher rates may have slightly larger rounding differences
          console.log(`\n=== Rate Magnitude Test: ${label} ===`);
          console.log("Positive Total Payments:", posEvent3.totalPaymentsMade.toString());
          console.log("Negative Total Payments:", negEvent3.totalPaymentsMade.toString());
          console.log("Positive Fixed Payment:", posEvent3.fixedPayment.toString());
          console.log("Negative Fixed Payment:", negEvent3.fixedPayment.toString());

          // Assert symmetry for this rate magnitude
          assertSymmetricValues(
            posEvent3.totalPaymentsMade,
            negEvent3.totalPaymentsMade,
            2n,
            `Total payment magnitudes for ${label}`,
          );

          // Assert fixed payment symmetry
          assertSymmetricValues(
            posEvent3.fixedPayment,
            negEvent3.fixedPayment,
            2n,
            `Fixed payment magnitudes for ${label}`,
          );

          // Note: Net recipient inversion might not occur for very low rates
          // where fees dominate the payment calculation. This is expected behavior.
        });
      });
    });
  });

  describe("Zero Rate Support", function () {
    describe("Zero Swap Rate", function () {
      let zeroSwapRateMarketId: string;
      let zeroBaseSwapRateOracle: any;

      beforeEach(async function () {
        // Deploy oracles with zero base swap rate
        const MockOracle = await ethers.getContractFactory("MockOracle");
        const referenceRateOracle = await MockOracle.deploy();
        zeroBaseSwapRateOracle = await MockOracle.deploy();
        const zeroFloatingBaseSwapRateOracle = await MockOracle.deploy();
        const riskPremiumOracle = await MockOracle.deploy();

        // Set zero base swap rate, positive reference rate
        await zeroBaseSwapRateOracle.setValue(parseUnits("0", 18)); // 0% in WAD
        await zeroBaseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
        await zeroFloatingBaseSwapRateOracle.setValue(parseUnits("0", 18)); // 0% in WAD
        await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% reference rate
        await riskPremiumOracle.setValue(parseUnits("0", 18)); // 0% risk premium

        // Fee values
        const utilFeeSlopeWad = parseUnits("0.01", 18);
        const kinkUtilization = parseUnits("0.9", 18);
        const maxKinkFeeWad = parseUnits("0.05", 18);
        const earlyExitFee = parseUnits("0", 18);

        // Create market with zero swap rate
        const leverageMultiplier = parseUnits("95", 16);
        const swapTerm = 86400;
        const liquidationIncentive = parseUnits("0", 18);
        const numBuckets = 25;
        const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

        const tx = await swapCore.createMarket(
          referenceRateOracle.target,
          zeroBaseSwapRateOracle.target, // fixedBaseSwapRateOracle
          zeroFloatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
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

        // Parse MarketCreated event to get marketId
        const iface = swapCore.interface;
        for (const log of receipt.logs) {
          try {
            const parsed = iface.parseLog(log);
            if (parsed && parsed.name === "MarketCreated") {
              zeroSwapRateMarketId = parsed.args.marketId;
              break;
            }
          } catch {}
        }
        if (!zeroSwapRateMarketId) throw new Error("MarketCreated event not found for zero swap rate market");

        console.log("new commit");

        // Setup: LP supplies collateral, buyer supplies directly in buySwap
        const lpCollateralAmount = parseUnits("1000", 6);
        const approvalAmount = parseUnits("2000", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(zeroSwapRateMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      });

      it("should successfully create and settle a swap with zero base swap rate", async function () {
        const notionalAmount = parseUnits("10", 6); // 10 USDC notional

        // Execute buySwap with zero base rate
        const buySwapTx = await swapCore
          .connect(wallet2)
          .buySwap(
            zeroSwapRateMarketId,
            notionalAmount,
            await wallet2.getAddress(),
            2n ** 255n - 1n,
            0n,
            2n ** 256n - 1n,
          );
        const buySwapReceipt = await buySwapTx.wait();
        const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

        // Get swap position details
        const swapPosition = await getSwapPositionForTesting(swapId, swapCore);

        console.log("Zero swap rate - Base Rate:", swapPosition.baseRate.toString());
        console.log("Zero swap rate - Swap Rate:", swapPosition.swapRate.toString());

        // Verify the base rate is zero
        expect(swapPosition.baseRate).to.equal(0);
        // Swap rate may include fees, so it could be slightly positive
        expect(swapPosition.notionalAmount).to.equal(notionalAmount);

        // Get initial positions
        const lpBalanceBefore = await swapCore.getLpValue(zeroSwapRateMarketId, await wallet1.getAddress());
        // Buyer balance tracked via wallet (getPosition returns 0 for buyers)
        const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());

        console.log("LP balance before settlement:", ethers.formatUnits(lpBalanceBefore, 6), "USDC");
        console.log("Buyer wallet before settlement:", ethers.formatUnits(buyerWalletBefore, 6), "USDC");

        // Advance time past swap expiry
        await network.provider.send("evm_increaseTime", [86400]);
        await network.provider.send("evm_mine");

        // Make payment to settle
        const zeroSwapTx = await swapCore.connect(wallet2).makePayment([swapId]);
        const zeroSwapReceipt = await zeroSwapTx.wait();
        const zeroSwapEvent = extractPaymentSettledEvent(zeroSwapReceipt!, swapCore);

        // Get swap after settlement
        const swapAfter = await getSwapPositionForTesting(swapId, swapCore);

        console.log("Net recipient:", zeroSwapEvent.netRecipient.toString());
        console.log("Total payments made:", zeroSwapEvent.totalPaymentsMade.toString());
        console.log("Floating payment:", zeroSwapEvent.floatingPayment.toString());
        console.log("Fixed payment:", zeroSwapEvent.fixedPayment.toString());

        // With zero swap rate, floating payment should still be positive (5% reference rate)
        expect(zeroSwapEvent.floatingPayment).to.be.gt(0);

        // Get final positions
        const lpBalanceAfter = await swapCore.getLpValue(zeroSwapRateMarketId, await wallet1.getAddress());
        // Buyer receives collateral directly to wallet after settlement
        const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());

        console.log("LP balance after settlement:", ethers.formatUnits(lpBalanceAfter, 6), "USDC");
        console.log("Buyer wallet after settlement:", ethers.formatUnits(buyerWalletAfter, 6), "USDC");

        // The swap should have settled properly
        expect(swapAfter.settled).to.equal(true);
      });
    });

    describe("Zero Floating Rate", function () {
      let zeroFloatingRateMarketId: string;
      let zeroReferenceRateOracle: any;

      beforeEach(async function () {
        // Deploy oracles with zero reference rate (floating rate LP pays)
        const MockOracle = await ethers.getContractFactory("MockOracle");
        zeroReferenceRateOracle = await MockOracle.deploy();
        const baseSwapRateOracle = await MockOracle.deploy();
        const riskPremiumOracle = await MockOracle.deploy();

        // Set positive base swap rate, zero reference rate
        await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% base swap rate
        await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
        await zeroReferenceRateOracle.setValue(parseUnits("0", 18)); // 0% reference rate
        await riskPremiumOracle.setValue(parseUnits("0", 18)); // 0% risk premium

        // Fee values
        const utilFeeSlopeWad = parseUnits("0.01", 18);
        const kinkUtilization = parseUnits("0.9", 18);
        const maxKinkFeeWad = parseUnits("0.05", 18);
        const earlyExitFee = parseUnits("0", 18);

        // Create market with zero floating rate
        const leverageMultiplier = parseUnits("95", 16);
        const swapTerm = 86400;
        const liquidationIncentive = parseUnits("0", 18);
        const numBuckets = 25;
        const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

        const tx = await swapCore.createMarket(
          zeroReferenceRateOracle.target,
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

        // Parse MarketCreated event to get marketId
        const iface = swapCore.interface;
        for (const log of receipt.logs) {
          try {
            const parsed = iface.parseLog(log);
            if (parsed && parsed.name === "MarketCreated") {
              zeroFloatingRateMarketId = parsed.args.marketId;
              break;
            }
          } catch {}
        }
        if (!zeroFloatingRateMarketId) throw new Error("MarketCreated event not found for zero floating rate market");

        // Setup: LP supplies collateral, buyer supplies directly in buySwap
        const lpCollateralAmount = parseUnits("1000", 6);
        const approvalAmount = parseUnits("2000", 6);

        await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
        await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

        await swapCore
          .connect(wallet1)
          .supplyCollateral(zeroFloatingRateMarketId, lpCollateralAmount, await wallet1.getAddress(), 0);
        // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
      });

      it("should successfully create and settle a swap with zero floating rate (LP pays)", async function () {
        const notionalAmount = parseUnits("10", 6); // 10 USDC notional

        // Execute buySwap
        const buySwapTx = await swapCore
          .connect(wallet2)
          .buySwap(
            zeroFloatingRateMarketId,
            notionalAmount,
            await wallet2.getAddress(),
            2n ** 255n - 1n,
            0n,
            2n ** 256n - 1n,
          );
        const buySwapReceipt = await buySwapTx.wait();
        const swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

        // Get swap position details
        const swapPosition = await getSwapPositionForTesting(swapId, swapCore);

        console.log("Zero floating rate - Base Rate:", swapPosition.baseRate.toString());
        console.log("Zero floating rate - Swap Rate:", swapPosition.swapRate.toString());

        // Verify the swap was created with positive swap rate
        expect(swapPosition.swapRate).to.be.gt(0);
        expect(swapPosition.notionalAmount).to.equal(notionalAmount);

        // Get initial positions
        const lpBalanceBefore = await swapCore.getLpValue(zeroFloatingRateMarketId, await wallet1.getAddress());
        // Buyer balance tracked via wallet (getPosition returns 0 for buyers)
        const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());

        console.log("LP balance before settlement:", ethers.formatUnits(lpBalanceBefore, 6), "USDC");
        console.log("Buyer wallet before settlement:", ethers.formatUnits(buyerWalletBefore, 6), "USDC");

        // Advance time past swap expiry
        await network.provider.send("evm_increaseTime", [86400]);
        await network.provider.send("evm_mine");

        // Make payment to settle
        const zeroFloatTx = await swapCore.connect(wallet2).makePayment([swapId]);
        const zeroFloatReceipt = await zeroFloatTx.wait();
        const zeroFloatEvent = extractPaymentSettledEvent(zeroFloatReceipt!, swapCore);

        // Get swap after settlement
        const swapAfter = await getSwapPositionForTesting(swapId, swapCore);

        console.log("Net recipient:", zeroFloatEvent.netRecipient.toString());
        console.log("Total payments made:", zeroFloatEvent.totalPaymentsMade.toString());
        console.log("Floating payment:", zeroFloatEvent.floatingPayment.toString());
        console.log("Fixed payment:", zeroFloatEvent.fixedPayment.toString());

        // With zero floating rate, floating payment should be zero
        expect(zeroFloatEvent.floatingPayment).to.equal(0);
        // Fixed payment should be positive (5% swap rate)
        expect(zeroFloatEvent.fixedPayment).to.be.gt(0);

        // Get final positions
        const lpBalanceAfter = await swapCore.getLpValue(zeroFloatingRateMarketId, await wallet1.getAddress());
        // Buyer receives collateral directly to wallet after settlement
        const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());

        console.log("LP balance after settlement:", ethers.formatUnits(lpBalanceAfter, 6), "USDC");
        console.log("Buyer wallet after settlement:", ethers.formatUnits(buyerWalletAfter, 6), "USDC");

        // The swap should have settled properly
        expect(swapAfter.settled).to.equal(true);

        // With zero floating rate and positive fixed rate (5%), buyer owes LP
        // Net recipient should be LP (0) since buyer owes
        expect(zeroFloatEvent.netRecipient).to.equal(0);
      });
    });
  });
});
