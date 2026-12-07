import { expect } from "chai";
import { ethers } from "hardhat";
import { parseUnits } from "ethers";
import { SignerWithAddress } from "@nomicfoundation/hardhat-ethers/signers";
import { extractSwapIdFromReceipt } from "../util";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { MockOracle } from "../../typechain-types/contracts/mocks/MockOracle";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { Admin } from "../../typechain-types/contracts/Admin";

describe("SwapCore - Swap Position Transfer", function () {
  this.timeout(120000); // 2 minutes for setup
  let swapCore: SwapCore;
  let referenceRateOracle: MockOracle;
  let baseSwapRateOracle: MockOracle;
  let floatingBaseSwapRateOracle: MockOracle;
  let riskPremiumOracle: MockOracle;
  let usdc: MockERC20;
  let admin: Admin;

  let owner: SignerWithAddress;
  let buyer1: SignerWithAddress;
  let buyer2: SignerWithAddress;

  let marketId: string;

  // const WAD = parseUnits("1", 18);
  const SWAP_TERM = 86400; // 1 day

  beforeEach(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    buyer1 = signers[1];
    buyer2 = signers[2];

    // Deploy mock token (USDC - 6 decimals)
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("Mock USDC", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracle.deploy();
    baseSwapRateOracle = await MockOracle.deploy();
    floatingBaseSwapRateOracle = await MockOracle.deploy();
    riskPremiumOracle = await MockOracle.deploy();

    // Set oracle values
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5%
    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5%
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(0n);

    // Deploy libraries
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

    // Deploy Admin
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

    // Create market
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = SWAP_TERM;
    const utilFeeSlopeWad = parseUnits("0.01", 18);
    const kinkUtilization = parseUnits("0.9", 18);
    const maxKinkFeeWad = parseUnits("0.05", 18);
    const earlyExitFee = parseUnits("0.1", 16);
    const liquidationIncentive = parseUnits("0.05", 18);
    const numBuckets = 25;
    const bucketInterval = 14400; // 4h; = term/MAX_ACTIVE_WINDOWS = 86400/6 (E729)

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
    if (!receipt) throw new Error("No receipt");

    // Get marketId from event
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
    if (!marketId) throw new Error("Market ID not found");

    // Fund wallets - buyer1 is LP, buyer2 is actual buyer
    await usdc.connect(owner).mint(buyer1.address, parseUnits("50000", 6));
    await usdc.connect(owner).mint(buyer2.address, parseUnits("10000", 6));

    // Approve
    await usdc.connect(buyer1).approve(swapCore.target, ethers.MaxUint256);
    await usdc.connect(buyer2).approve(swapCore.target, ethers.MaxUint256);

    // Supply collateral - buyer1 as LP, buyer2 supplies directly in buySwap
    await swapCore.connect(buyer1).supplyCollateral(marketId, parseUnits("30000", 6), await buyer1.getAddress(), 0);
    // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
  });

  // Helper to advance time and refresh oracle to avoid stale price errors

  describe("Basic Transfer", function () {
    it("Should transfer swap position and settle correctly", async function () {
      // Buyer2 opens a swap
      const tx = await swapCore
        .connect(buyer2)
        .buySwap(marketId, parseUnits("1000", 6), await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      if (!receipt) throw new Error("No receipt");

      // Get swap ID from receipt
      const swapId = extractSwapIdFromReceipt(receipt, swapCore);

      // Verify initial ownership
      const swapBefore = await swapCore.swapPositions(swapId);
      expect(swapBefore.userAddress).to.equal(buyer2.address);

      // Transfer to buyer1 (LP becomes swap owner)
      await expect(swapCore.connect(buyer2).transferSwapPosition(swapId, buyer1.address, await buyer2.getAddress()))
        .to.emit(swapCore, "SwapTransferred")
        .withArgs(swapId, buyer2.address, buyer1.address, buyer2.address);

      // Verify new ownership
      const swapAfter = await swapCore.swapPositions(swapId);
      expect(swapAfter.userAddress).to.equal(buyer1.address);

      // Fast forward and settle
      await ethers.provider.send("evm_increaseTime", [SWAP_TERM + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer1).makePayment([swapId]);

      // Verify settled
      const swapFinal = await swapCore.swapPositions(swapId);
      expect(swapFinal.settled).to.equal(true);
    });

    it("Should fail if not owner", async function () {
      const tx = await swapCore
        .connect(buyer2)
        .buySwap(marketId, parseUnits("1000", 6), await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      if (!receipt) throw new Error("No receipt");
      const swapId = extractSwapIdFromReceipt(receipt, swapCore);

      await expect(
        swapCore.connect(buyer1).transferSwapPosition(swapId, buyer1.address, await buyer1.getAddress()),
      ).to.be.revertedWithCustomError(swapCore, "E203");
    });

    it("Should fail if already settled", async function () {
      const tx = await swapCore
        .connect(buyer2)
        .buySwap(marketId, parseUnits("1000", 6), await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      if (!receipt) throw new Error("No receipt");
      const swapId = extractSwapIdFromReceipt(receipt, swapCore);

      await ethers.provider.send("evm_increaseTime", [SWAP_TERM + 1]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.connect(buyer2).makePayment([swapId]);

      await expect(
        swapCore.connect(buyer2).transferSwapPosition(swapId, buyer1.address, await buyer2.getAddress()),
      ).to.be.revertedWithCustomError(swapCore, "E501");
    });

    it("Should succeed when reference oracle reverts", async function () {
      // Open a swap while oracle is healthy
      const tx = await swapCore
        .connect(buyer2)
        .buySwap(marketId, parseUnits("1000", 6), await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      if (!receipt) throw new Error("No receipt");
      const swapId = extractSwapIdFromReceipt(receipt, swapCore);

      // Make the reference oracle revert (simulating an outage)
      await referenceRateOracle.setShouldRevert(true);

      // Transfer should still succeed — it's a pure custody move
      await expect(swapCore.connect(buyer2).transferSwapPosition(swapId, buyer1.address, await buyer2.getAddress()))
        .to.emit(swapCore, "SwapTransferred")
        .withArgs(swapId, buyer2.address, buyer1.address, buyer2.address);

      // Verify ownership changed
      const swap = await swapCore.swapPositions(swapId);
      expect(swap.userAddress).to.equal(buyer1.address);

      // Restore oracle for other tests
      await referenceRateOracle.setShouldRevert(false);
    });

    it("Should handle multiple transfers", async function () {
      const tx = await swapCore
        .connect(buyer2)
        .buySwap(marketId, parseUnits("1000", 6), await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();
      if (!receipt) throw new Error("No receipt");
      const swapId = extractSwapIdFromReceipt(receipt, swapCore);

      // buyer2 -> buyer1
      await swapCore.connect(buyer2).transferSwapPosition(swapId, buyer1.address, await buyer2.getAddress());

      // buyer1 -> buyer2
      await swapCore.connect(buyer1).transferSwapPosition(swapId, buyer2.address, await buyer1.getAddress());

      // Verify back to buyer2
      const swap = await swapCore.swapPositions(swapId);
      expect(swap.userAddress).to.equal(buyer2.address);
    });
  });
});
