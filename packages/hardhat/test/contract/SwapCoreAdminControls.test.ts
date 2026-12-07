import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { parseUnits } from "ethers";

describe("SwapCore Admin Controls", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let errors: Errors;
  let marketId: string;
  // let correspondingMarketId: string;
  let owner: any;
  let wallet1: any;
  let wallet2: any;
  let wallet3: any;
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;
  let referenceRateOracle: any;

  beforeEach(async function () {
    // Get signers
    const signers = await ethers.getSigners();
    owner = signers[0];
    wallet1 = signers[1];
    wallet2 = signers[2];
    // Only use wallet3 if it exists (some test environments only have 3 signers)
    wallet3 = signers[3] || signers[2]; // Fallback to wallet2 if wallet3 doesn't exist

    // Deploy mock tokens
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy Admin contract
    const AdminFactory = await ethers.getContractFactory("Admin");
    admin = await AdminFactory.deploy(ethers.ZeroAddress, 0, ethers.ZeroAddress, 0);
    await admin.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5% in WAD
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5% in WAD
    await riskPremiumOracle.setValue(parseUnits("0.00", 18)); // 1% risk premium in WAD

    // Deploy Errors library
    const ErrorsLib = await ethers.deployContract("Errors");
    await ErrorsLib.waitForDeployment();
    errors = ErrorsLib as any as Errors;

    // Deploy SwapFormulas library first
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

    const liquidationIncentive = parseUnits("0", 18);

    // Bucket params: interval = swapTerm / MAX_ACTIVE_WINDOWS (10), numBuckets = 25
    const swapTerm = 86400;
    const numBuckets = 25;
    const bucketInterval = Math.ceil(swapTerm / 6) || 1; // >= term/MAX_ACTIVE_WINDOWS (E729)

    // Create a test market (returns two market IDs)
    const createMarketTx = await swapCore.createMarket(
      await referenceRateOracle.getAddress(),
      await baseSwapRateOracle.getAddress(), // fixedBaseSwapRateOracle
      await floatingBaseSwapRateOracle.getAddress(), // floatingBaseSwapRateOracle
      await usdc.getAddress(),
      9500, // leverageMultiplier
      swapTerm, // swapTerm
      parseUnits("0.01", 18), // utilFeeSlopeWad - 1% per unit utilization
      parseUnits("0.9", 18), // kinkUtilization - 90% kink point
      parseUnits("0.05", 18), // maxKinkFeeWad - 5% max additional fee
      true, // earlyExitAllowed
      parseUnits("0", 18), // earlyExitFee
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

    // Get the market IDs from the events
    const receipt = await createMarketTx.wait();
    let marketId1; // , marketId2;

    for (const log of receipt?.logs || []) {
      try {
        const parsed = swapCore.interface.parseLog(log);
        if (parsed?.name === "MarketCreated") {
          if (!marketId1) {
            marketId1 = parsed.args.marketId;
          } else {
            // marketId2 = parsed.args.marketId;
            break;
          }
        }
      } catch {
        // ignore logs that don't belong to swapCore
      }
    }

    // Use the first market ID for testing
    marketId = marketId1;

    // Get the corresponding market ID from the market data
    // const marketData = await swapCore.markets(marketId);
    // correspondingMarketId = marketData.correspondingMarketId;

    // Set the market owner (since it's not set during creation)
    // We'll use the contract owner as the market owner for testing
    // Note: In a real scenario, you might want to add a function to set initial market owner
    // For now, we'll skip the market owner tests since the marketOwner is address(0)

    // Mint USDC to users for testing
    await usdc.mint(await wallet1.getAddress(), parseUnits("1000000", 6));
    await usdc.mint(await wallet2.getAddress(), parseUnits("1000000", 6));
    await usdc.mint(await wallet3.getAddress(), parseUnits("1000000", 6));
    await usdc.mint(await owner.getAddress(), parseUnits("1000000", 6));

    // Approve USDC spending
    await usdc.connect(wallet1).approve(await swapCore.getAddress(), parseUnits("1000000", 6));
    await usdc.connect(wallet2).approve(await swapCore.getAddress(), parseUnits("1000000", 6));
    await usdc.connect(wallet3).approve(await swapCore.getAddress(), parseUnits("1000000", 6));
    await usdc.connect(owner).approve(await swapCore.getAddress(), parseUnits("1000000", 6));
  });

  describe("transferMarketOwnership (two-step)", function () {
    it("Should complete two-step ownership transfer", async function () {
      const newOwner = await wallet1.getAddress();

      // Step 1: Initiate transfer
      await expect(swapCore.connect(owner).transferMarketOwnership(marketId, newOwner))
        .to.emit(swapCore, "MarketOwnershipTransferStarted")
        .withArgs(marketId, await owner.getAddress(), newOwner);

      // Verify pending but not yet transferred
      expect(await swapCore.pendingMarketOwner(marketId)).to.equal(newOwner);
      const marketBefore = await swapCore.markets(marketId);
      expect(marketBefore.marketOwner).to.equal(await owner.getAddress());

      // Step 2: Accept transfer
      await expect(swapCore.connect(wallet1).acceptMarketOwnership(marketId))
        .to.emit(swapCore, "MarketOwnerChanged")
        .withArgs(marketId, newOwner);

      // Verify ownership changed and pending cleared
      const marketAfter = await swapCore.markets(marketId);
      expect(marketAfter.marketOwner).to.equal(newOwner);
      expect(await swapCore.pendingMarketOwner(marketId)).to.equal(ethers.ZeroAddress);
    });

    it("Should not allow non-market owner to initiate transfer", async function () {
      const newOwner = await wallet2.getAddress();
      await expect(swapCore.connect(wallet1).transferMarketOwnership(marketId, newOwner)).to.be.revertedWithCustomError(
        errors,
        "E202",
      );
    });

    it("Should not allow wrong address to accept transfer", async function () {
      await swapCore.connect(owner).transferMarketOwnership(marketId, await wallet1.getAddress());
      await expect(swapCore.connect(wallet2).acceptMarketOwnership(marketId)).to.be.revertedWithCustomError(
        errors,
        "E202",
      );
    });

    it("Should not allow accepting when no transfer is pending", async function () {
      await expect(swapCore.connect(wallet1).acceptMarketOwnership(marketId)).to.be.revertedWithCustomError(
        errors,
        "E202",
      );
    });

    it("Should allow cancelling a pending transfer via address(0)", async function () {
      await swapCore.connect(owner).transferMarketOwnership(marketId, await wallet1.getAddress());
      await swapCore.connect(owner).transferMarketOwnership(marketId, ethers.ZeroAddress);
      expect(await swapCore.pendingMarketOwner(marketId)).to.equal(ethers.ZeroAddress);

      // wallet1 can no longer accept
      await expect(swapCore.connect(wallet1).acceptMarketOwnership(marketId)).to.be.revertedWithCustomError(
        errors,
        "E202",
      );
    });

    it("Should allow overriding a pending transfer with a new one", async function () {
      await swapCore.connect(owner).transferMarketOwnership(marketId, await wallet1.getAddress());
      await swapCore.connect(owner).transferMarketOwnership(marketId, await wallet2.getAddress());

      // wallet1 can no longer accept
      await expect(swapCore.connect(wallet1).acceptMarketOwnership(marketId)).to.be.revertedWithCustomError(
        errors,
        "E202",
      );

      // wallet2 can accept
      await expect(swapCore.connect(wallet2).acceptMarketOwnership(marketId)).to.not.be.reverted;
      const market = await swapCore.markets(marketId);
      expect(market.marketOwner).to.equal(await wallet2.getAddress());
    });

    it("Should not allow initiating transfer on non-existent market", async function () {
      const nonExistentMarketId = ethers.keccak256(ethers.toUtf8Bytes("non-existent"));
      await expect(
        swapCore.connect(owner).transferMarketOwnership(nonExistentMarketId, await wallet2.getAddress()),
      ).to.be.revertedWithCustomError(errors, "E300");
    });
  });

  describe("terminateMarket", function () {
    it("Should allow owner to terminate market", async function () {
      await expect(swapCore.connect(owner).terminateMarket(marketId))
        .to.emit(swapCore, "MarketAdminChange")
        .withArgs(marketId, "terminateMarket", true);

      const market = await swapCore.markets(marketId);
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions
      expect(market.terminated).to.be.true;
    });

    it("Should not allow terminating an already terminated market", async function () {
      await swapCore.connect(owner).terminateMarket(marketId);

      await expect(swapCore.connect(owner).terminateMarket(marketId)).to.be.revertedWithCustomError(errors, "E304");
    });

    it("Should not allow non-owner to terminate market", async function () {
      await expect(swapCore.connect(wallet1).terminateMarket(marketId)).to.be.revertedWithCustomError(errors, "E202");
    });
  });

  describe("updateMarketRateIndex", function () {
    it("Should not allow updating rate index for non-existent market", async function () {
      const nonExistentMarketId = ethers.keccak256(ethers.toUtf8Bytes("non-existent"));

      await expect(swapCore.updateMarketRateIndex(nonExistentMarketId)).to.be.revertedWithCustomError(errors, "E300");
    });

    it("Should allow updating rate index for existing market", async function () {
      await expect(swapCore.updateMarketRateIndex(marketId)).to.not.be.reverted;
    });
  });

  describe("Modifiers", function () {
    describe("marketOwner modifier", function () {
      it("Should allow market owner to call functions with marketOwner modifier", async function () {
        const newOwner = await wallet2.getAddress();
        await expect(swapCore.connect(owner).transferMarketOwnership(marketId, newOwner)).to.not.be.reverted;
      });

      it("Should not allow non-market owner to call functions with marketOwner modifier", async function () {
        const newOwner = await wallet2.getAddress();
        await expect(
          swapCore.connect(wallet1).transferMarketOwnership(marketId, newOwner),
        ).to.be.revertedWithCustomError(errors, "E202");
      });
    });

    describe("canSupplyCollateral modifier", function () {
      it("Should allow whitelisted LP to supply collateral", async function () {
        await expect(
          swapCore.connect(wallet1).supplyCollateral(marketId, parseUnits("1000", 6), await wallet1.getAddress(), 0),
        ).to.not.be.reverted;
      });
    });

    describe("canWithdrawCollateral modifier", function () {
      it("Should allow whitelisted LP to withdraw collateral", async function () {
        // First supply some collateral
        await swapCore
          .connect(wallet1)
          .supplyCollateral(marketId, parseUnits("1000", 6), await wallet1.getAddress(), 0);

        // Then withdraw it
        await expect(
          swapCore.connect(wallet1).withdrawCollateral(
            marketId,
            parseUnits("100", 6),
            await wallet1.getAddress(), // onBehalfOf
            await wallet1.getAddress(), // receiver
            0, // minCollateralOut
            0, // maxSharesToRedeem
          ),
        ).to.not.be.reverted;
      });

      describe("canBuySwaps modifier", function () {
        it("Should not allow buying swaps when market is terminated", async function () {
          // Supply some LP liquidity
          await swapCore
            .connect(wallet2)
            .supplyCollateral(marketId, parseUnits("10000", 6), await wallet2.getAddress(), 0);

          // Pause buy swaps for this market
          await swapCore.connect(owner).terminateMarket(marketId);

          // Try to buy a swap - should fail
          await expect(
            swapCore.connect(wallet1).buySwap(
              marketId,
              parseUnits("100", 6), // notionalAmount
              await wallet1.getAddress(),
              2n ** 255n - 1n,
              0n,
              2n ** 256n - 1n,
            ),
          ).to.be.revertedWithCustomError(errors, "E304");
        });
      });
    });

    describe("Market Owner Access Control", function () {
      it("Should block non-market-owner from market owner functions", async function () {
        await expect(
          swapCore.connect(wallet1).transferMarketOwnership(marketId, await wallet2.getAddress()),
        ).to.be.revertedWithCustomError(errors, "E202");
      });

      it("Should allow market owner to initiate and complete ownership transfer", async function () {
        await swapCore.connect(owner).transferMarketOwnership(marketId, await wallet1.getAddress());
        await expect(swapCore.connect(wallet1).acceptMarketOwnership(marketId))
          .to.emit(swapCore, "MarketOwnerChanged")
          .withArgs(marketId, await wallet1.getAddress());

        const market = await swapCore.markets(marketId);
        expect(market.marketOwner).to.equal(await wallet1.getAddress());
      });
    });
  });

  describe("Integration Tests", function () {
    it("Should block buySwap when market is terminated but allow supply/withdraw", async function () {
      await swapCore.connect(owner).terminateMarket(marketId);

      // Supply should work on terminated market
      await expect(
        swapCore.connect(wallet1).supplyCollateral(marketId, parseUnits("1000", 6), await wallet1.getAddress(), 0),
      ).to.not.be.reverted;

      // Supply LP collateral
      await swapCore.connect(wallet2).supplyCollateral(marketId, parseUnits("10000", 6), await wallet2.getAddress(), 0);

      // Buy swap should be blocked by E304 (market terminated)
      await expect(
        swapCore
          .connect(wallet1)
          .buySwap(marketId, parseUnits("100", 6), await wallet1.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(errors, "E304");
    });
  });
});
