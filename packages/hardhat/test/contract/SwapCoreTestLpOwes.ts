import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";
// import { formatUnits } from "ethers";
import { getSwapPositionForTesting, extractSwapIdFromReceipt, extractPaymentSettledEvent } from "../util";

describe("SwapCore", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  //   let weth: MockERC20;
  let usdc: MockERC20;
  let marketId: string;
  let floatingMarketId: string;
  let owner: any;
  let wallet1: any;
  let wallet2: any;
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;
  let referenceRateOracle: any;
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
    referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("2", 16)); // 2% in WAD - much lower than reference rate
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("2", 16));
    await referenceRateOracle.setValue(parseUnits("8", 16)); // 8% in WAD - much higher, so LP owes buyer
    await riskPremiumOracle.setValue(parseUnits("0.00", 18)); // 1% risk premium in WAD

    // Fee values
    // Kinked utilization fee model parameters
    const utilFeeSlopeWad = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
    const kinkUtilization = parseUnits("0.9", 18); // 90% kink point
    const maxKinkFeeWad = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
    const earlyExitFee = parseUnits("0", 18); // 0% fee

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

    // Create a market
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = 86400;
    const liquidationIncentive = parseUnits("0", 18);

    // Bucket params: interval = swapTerm / MAX_ACTIVE_WINDOWS (10), numBuckets = 25
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    // createMarket returns (fixedMarketId, floatingMarketId) - use these directly!
    const createMarketTx = await swapCore.createMarket(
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

    // Wait for transaction and get return values
    const receipt = await createMarketTx.wait();
    if (!receipt) throw new Error("No transaction receipt");

    // Actually, easier to parse from events
    const iface = swapCore.interface;
    const events = [];

    for (const log of receipt.logs) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") {
          events.push(parsed);
        }
      } catch {}
    }

    if (events.length !== 2) {
      throw new Error("Expected 2 MarketCreated events");
    }

    // Find which event is for fixed market (rateType 0) and which is floating (rateType 1)
    // Note: rateType comes back as BigInt, so compare with 0n and 1n
    const fixedEvent = events.find(e => e.args.rateType === 0n);
    const floatingEvent = events.find(e => e.args.rateType === 1n);

    if (!fixedEvent || !floatingEvent) {
      throw new Error("Could not find fixed and floating market events");
    }

    marketId = fixedEvent.args.marketId;
    floatingMarketId = floatingEvent.args.marketId;

    console.log("Fixed market ID:", marketId);
    console.log("Floating market ID:", floatingMarketId);

    // Verify the rate types are correct
    const fixedMarket = await swapCore.markets(marketId);
    const floatingMarket = await swapCore.markets(floatingMarketId);
    console.log("Fixed market rateType (should be 0):", fixedMarket.rateType);
    console.log("Floating market rateType (should be 1):", floatingMarket.rateType);
    console.log("Fixed market correspondingMarketId:", fixedMarket.correspondingMarketId);
    console.log("Floating market correspondingMarketId:", floatingMarket.correspondingMarketId);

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

  describe("Post swap expiration collateral release, LP owes buyer", function () {
    let swapId: string;

    beforeEach(async function () {
      // Setup: LP supplies collateral, buyer supplies directly in buySwap
      const lpCollateralAmount = parseUnits("1000", 6); // 1000 USDC for LP
      const approvalAmount = parseUnits("2000", 6);

      // Approve USDC spending
      await usdc.connect(wallet1).approve(await swapCore.target, approvalAmount);
      await usdc.connect(wallet2).approve(await swapCore.target, approvalAmount);

      // Supply collateral to fixed market (where we'll test)
      await swapCore.connect(wallet1).supplyCollateral(marketId, lpCollateralAmount, await wallet1.getAddress(), 0); // LP
      // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap

      // Supply minimal liquidity to floating market
      const minFloatingLiquidity = parseUnits("100", 6); // Just 100 USDC
      await usdc.connect(owner).mint(await owner.getAddress(), minFloatingLiquidity);
      await usdc.connect(owner).approve(await swapCore.target, minFloatingLiquidity);
      await swapCore
        .connect(owner)
        .supplyCollateral(floatingMarketId, minFloatingLiquidity, await owner.getAddress(), 0);

      // Supply EXTRA liquidity to the FIXED market
      // This creates imbalance: fixedLiquidity (6000) >> variableLiquidity (100)
      // standardizedRatio = fixedLiquidity / variableLiquidity = 60 > 1 → rate DECREASES in fixed market
      const extraLiquidity = parseUnits("5000", 6); // 5000 USDC extra for fixed market
      await usdc.connect(owner).mint(await owner.getAddress(), extraLiquidity);
      await usdc.connect(owner).approve(await swapCore.target, extraLiquidity);
      await swapCore.connect(owner).supplyCollateral(marketId, extraLiquidity, await owner.getAddress(), 0); // Supply to FIXED market

      // Verify liquidity amounts
      const fixedLiquidity = await swapCore.totalLPAvailableCollateral(marketId);
      const floatingLiquidity = await swapCore.totalLPAvailableCollateral(floatingMarketId);
      console.log("Fixed market LP collateral:", fixedLiquidity.toString());
      console.log("Floating market LP collateral:", floatingLiquidity.toString());
      console.log("Ratio (fixed/floating):", (Number(fixedLiquidity) / Number(floatingLiquidity)).toFixed(2));

      // Check what implied base rate will be used
      const notionalAmount = parseUnits("10", 6); // 10 USDC notional
      // const impliedRate = await swapCore.getBaseRate(floatingMarketId, notionalAmount);
      // console.log("Implied base rate:", impliedRate.toString());
      console.log("Reference rate for comparison: 8% =", parseUnits("8", 16).toString());

      // Buyer buys swap on fixed market
      const buySwapTx = await swapCore
        .connect(wallet2)
        .buySwap(marketId, notionalAmount, await wallet2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const buySwapReceipt = await buySwapTx.wait();
      swapId = extractSwapIdFromReceipt(buySwapReceipt!, swapCore);

      // Log the swap rate to verify it's lower than reference rate
      const swapInfo = await getSwapPositionForTesting(swapId, swapCore);
      console.log("SWAP CREATED - swapRate:", swapInfo.swapRate.toString());
      console.log("SWAP CREATED - Should be < 8% reference rate for LP to owe buyer");

      // Advance time past swap expiry
      await ethers.provider.send("evm_increaseTime", [86400]);
      await ethers.provider.send("evm_mine", []); // 1 day
    });

    it("should allow buyer to receive payment and LP collateral to be released", async function () {
      // swapId is set in beforeEach

      // Get initial states
      const lpBalanceBefore = await swapCore.getLpValue(marketId, await wallet1.getAddress());
      // Buyer wallet balance (getPosition returns 0 for buyers - collateral in swap positions)
      const buyerWalletBefore = await usdc.balanceOf(await wallet2.getAddress());
      // const [, , , swapCollateralBefore, , swapRate, , lpBackingBefore, , , buyerClaimedBefore] =
      //   await swapCore.getSwapPositionForTesting(swapId);

      const {
        collateralBalance: swapCollateralBefore,
        swapRate: swapRate,
        poolCollateralBacking: lpBackingBefore,
        settled: settledBefore,
      } = await getSwapPositionForTesting(swapId, swapCore);

      console.log("=== INITIAL STATE ===");
      console.log("lpBalanceBefore:", lpBalanceBefore.toString());
      console.log("buyerWalletBefore:", buyerWalletBefore.toString());
      console.log("swapCollateralBefore:", swapCollateralBefore.toString());
      console.log("lpBackingBefore:", lpBackingBefore.toString());
      console.log("swapRate (fixed rate):", swapRate.toString());
      console.log("settledBefore", settledBefore);
      expect(settledBefore).to.equal(false);

      console.log("=== BEFORE BUYER PAYMENT ===");
      console.log("Buyer swapId:", swapId);

      // Get pool metrics before and after settlement
      const poolMetricsBefore = await swapCore.getPoolMetrics(marketId);

      console.log("=== MAKING PAYMENT ===");
      console.log("wallet address", wallet1, wallet2);
      const tx = await swapCore.connect(wallet1).makePayment([swapId]);
      console.log("Transaction hash 1:", tx.hash);
      const receipt = await tx.wait();

      // Parse the SwapClosed event
      console.log("=== SETTLEMENT FUNCTION RESULTS (from event) ===");
      const paymentEvent = receipt?.logs.find(log => {
        try {
          const parsed = swapCore.interface.parseLog(log);
          return parsed && parsed.name === "SwapClosed";
        } catch {
          return false;
        }
      });
      // After each makePayment call, add this parsing
      const debugBeforeSettle1 = receipt?.logs.find(log => {
        try {
          const parsed = swapCore.interface.parseLog(log);
          return (
            parsed &&
            parsed.name === "DebugMakePayment" &&
            parsed.args.marketId === "0x00000000000000000000000000000000000000000000000000000000000003e7"
          ); // 999 in hex
        } catch {
          return false;
        }
      });

      if (debugBeforeSettle1) {
        const parsed = swapCore.interface.parseLog(debugBeforeSettle1);
        console.log("TX1 - User being passed to _settleUserObligations:", parsed?.args.user);
      } else {
        console.log("TX1 - Debug before settle event not found");
      }

      if (paymentEvent) {
        const parsed = swapCore.interface.parseLog(paymentEvent);
        console.log("buyerCollateralReleased:", parsed?.args.buyerCollateralReleased, "USDC");
        console.log("lpCollateralReleased:", parsed?.args.lpCollateralReleased, "USDC");
        console.log("amountSettled:", parsed?.args.amountSettled, "USDC");
        console.log("obligationBefore:", parsed?.args.obligationBefore, "USDC");
        console.log("obligationAfter:", parsed?.args.obligationAfter, "USDC");
        console.log("claimedAmount:", parsed?.args.claimedAmount, "USDC");
        console.log("totalCollateralReleased:", parsed?.args.totalCollateralReleased, "USDC");
      } else {
        console.log("SwapClosed event not found");
      }

      // ADD THIS NEW SECTION:
      console.log("=== BILATERAL SETTLEMENT DEBUG (from event) ===");

      const debugMakePaymentEvent = receipt?.logs.find(log => {
        try {
          const parsed = swapCore.interface.parseLog(log);
          return parsed && parsed.name === "DebugMakePayment";
        } catch {
          return false;
        }
      });

      if (debugMakePaymentEvent) {
        const parsed = swapCore.interface.parseLog(debugMakePaymentEvent);
        console.log("DebugMakePayment - User:", parsed?.args.user);
        console.log("DebugMakePayment - MarketId:", parsed?.args.marketId);
        console.log("Expected user (wallet1):", await wallet1.getAddress());
      } else {
        console.log("DebugMakePayment event not found");
      }
      console.log("=== AFTER BILATERAL SETTLEMENT (before collateral release) ===");

      console.log("=== CHECKING AFTER SETTLEMENT ===");
      // const settlementMessageAfter = await swapCore.debugBilateralSettlementExecuted();
      // console.log("Settlement debug message after:", settlementMessageAfter);

      // Check what bilateral settlement did
      // const [, , , swapCollateralAfterBilateral, , , , lpBackingAfterBilateral] =
      //   await swapCore.getSwapPositionForTesting(swapId);
      const { collateralBalance: swapCollateralAfterBilateral, poolCollateralBacking: lpBackingAfterBilateral } =
        await getSwapPositionForTesting(swapId, swapCore);

      console.log("=== AFTER BILATERAL SETTLEMENT (before collateral release) ===");
      console.log("swapCollateralAfterBilateral:", swapCollateralAfterBilateral.toString());
      console.log("lpBackingAfterBilateral:", lpBackingAfterBilateral.toString());
      console.log("swapCollateralBefore:", swapCollateralBefore.toString());
      console.log("lpBackingBefore:", lpBackingBefore.toString());

      // Check position balances (buyer position always 0 now - collateral in swap)
      const buyerWalletAfterSettlement = await usdc.balanceOf(await wallet2.getAddress());
      console.log("buyerWalletAfterSettlement:", buyerWalletAfterSettlement.toString());

      // Check state after buyer payment
      const buyerWalletAfterBuyerPayment = await usdc.balanceOf(await wallet2.getAddress());
      // const [, , , swapCollateralAfterBuyer, , , , lpBackingAfterBuyer] =
      //   await swapCore.getSwapPositionForTesting(swapId);
      const { collateralBalance: swapCollateralAfterBuyer, poolCollateralBacking: lpBackingAfterBuyer } =
        await getSwapPositionForTesting(swapId, swapCore);

      console.log("=== AFTER BUYER PAYMENT ===");
      console.log("buyerWalletAfterBuyerPayment:", buyerWalletAfterBuyerPayment.toString());
      console.log("swapCollateralAfterBuyer:", swapCollateralAfterBuyer.toString());
      console.log("lpBackingAfterBuyer:", lpBackingAfterBuyer.toString());

      // Verify a second payment call is now an idempotent no-op (swap already settled).
      // makePayment is permissionless, so re-settling a settled ID must not revert —
      // it would otherwise let a third party poison a keeper's batch.
      console.log("=== VERIFYING SECOND PAYMENT CALL IS IDEMPOTENT ===");
      const payoutBefore = await swapCore.settlementPayouts(swapId);
      await expect(swapCore.connect(wallet2).makePayment([swapId])).to.not.be.reverted;
      const payoutAfter = await swapCore.settlementPayouts(swapId);
      expect(payoutAfter).to.equal(payoutBefore);
      console.log("Second makePayment was a no-op (swap already settled)");

      // Check state after LP payment
      const lpBalanceAfterLpPayment = await swapCore.getLpValue(marketId, await wallet1.getAddress());
      // Buyer wallet balance (funds transferred directly to wallet)
      const buyerWalletAfterLpPayment = await usdc.balanceOf(await wallet2.getAddress());
      // const [, , , swapCollateralAfterLp, , , , lpBackingAfterLp, totalPaymentsMade, netRecipient, buyerClaimed] =
      //   await swapCore.getSwapPositionForTesting(swapId);
      const {
        collateralBalance: swapCollateralAfterLp,
        poolCollateralBacking: lpBackingAfterLp,
        settled: settledAfter,
      } = await getSwapPositionForTesting(swapId, swapCore);
      const settleEvent = extractPaymentSettledEvent(receipt!, swapCore, swapId);
      const totalPaymentsMade = settleEvent.totalPaymentsMade;
      const netRecipient = settleEvent.netRecipient;

      console.log("=== AFTER LP PAYMENT ===");
      console.log("lpBalanceAfterLpPayment:", lpBalanceAfterLpPayment.toString());
      console.log("buyerWalletAfterLpPayment:", buyerWalletAfterLpPayment.toString());
      console.log("swapCollateralAfterLp:", swapCollateralAfterLp.toString());
      console.log("lpBackingAfterLp:", lpBackingAfterLp.toString());
      console.log("settledAfter", settledAfter);

      // With LP collateral now based on baseRate (2%) instead of referenceRate (8%),
      // LP backing is much smaller. Settlement is capped at available LP backing.
      // totalPaymentsMade = min(netObligation, lpBacking) = lpBacking when undercollateralized
      expect(totalPaymentsMade).to.be.equal(lpBackingBefore);
      expect(netRecipient).to.be.equal(1);
      expect(settledAfter).to.equal(true);

      console.log("totalPaymentsMade:", totalPaymentsMade);

      // Get final states
      const lpBalanceAfter = await swapCore.getLpValue(marketId, await wallet1.getAddress());
      // Buyer wallet balance (funds transferred directly to wallet)
      const buyerWalletAfter = await usdc.balanceOf(await wallet2.getAddress());

      const poolMetricsAfter = await swapCore.getPoolMetrics(marketId);

      console.log("=== FINAL STATE ===");
      console.log("lpBalanceAfter:", lpBalanceAfter.toString());
      console.log("buyerWalletAfter:", buyerWalletBefore.toString(), buyerWalletAfter.toString());

      console.log("=== POOL METRICS ===");
      console.log("Pool locked collateral before:", poolMetricsBefore.lockedCollateral.toString());
      console.log("Pool total collateral before:", poolMetricsBefore.totalCollateral.toString());
      console.log("Pool locked collateral after:", poolMetricsAfter.lockedCollateral.toString());
      console.log("Pool total collateral after:", poolMetricsAfter.totalCollateral.toString());
      console.log(
        "Pool collateral change:",
        (poolMetricsAfter.totalCollateral - poolMetricsBefore.totalCollateral).toString(),
      );

      console.log("lpBackingBefore", lpBackingBefore);

      // Pool metrics expectations - with MtM, use totalCollateral instead of totalValue
      expect(poolMetricsAfter.lockedCollateral).to.equal(poolMetricsBefore.lockedCollateral - lpBackingBefore);
      // Note: With MtM, totalValue is not updated - collateral changes reflect realized P&L
      expect(poolMetricsAfter.lockedCollateral).to.equal(0); // All collateral should be released

      // Calculate expected balances
      // With LP undercollateralized, buyer only receives lpBacking (not full netAmount)
      // Buyer receives funds directly to wallet now
      console.log("=== EXPECTED CALCULATIONS ===");
      const actualSettlementAmount = lpBackingBefore; // Settlement capped at LP backing
      const expectedBuyerWallet = buyerWalletBefore + actualSettlementAmount + swapCollateralBefore;
      console.log("expectedBuyerWallet:", expectedBuyerWallet.toString());
      console.log("Buyer difference (actual - expected):", (buyerWalletAfter - expectedBuyerWallet).toString());

      // Check balance changes
      expect(buyerWalletAfter).to.be.equal(expectedBuyerWallet);

      expect(buyerWalletAfter).to.be.gt(buyerWalletBefore, "Buyer wallet should increase from payment received");

      console.log("Settlement completed successfully:");
      console.log("  Actual settlement (capped at LP backing):", ethers.formatUnits(actualSettlementAmount, 6), "USDC");
      console.log("  LP balance change:", ethers.formatUnits(lpBalanceAfter - lpBalanceBefore, 6), "USDC");
      console.log("  Buyer wallet change:", ethers.formatUnits(buyerWalletAfter - buyerWalletBefore, 6), "USDC");
    });
  });
});
