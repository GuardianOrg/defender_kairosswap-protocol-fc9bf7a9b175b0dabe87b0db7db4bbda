import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";

describe("Protocol Fee", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let marketId: string;
  let owner: any;
  let lp: any;
  let buyer: any;

  // Use PROTOCOL_MULTISIG from env, fallback to a test address
  const PROTOCOL_MULTISIG_ADDRESS = process.env.PROTOCOL_MULTISIG || "0x1234567890123456789012345678901234567890";

  // const WAD = parseUnits("1", 18);
  const SWAP_TERM = 86400; // 1 day in seconds
  const SECONDS_IN_YEAR = 31536000;

  // Helper to queue and activate a protocol fee rate through the timelock
  async function setProtocolFeeRate(rate: bigint) {
    await admin.connect(owner).queueProtocolFeeRate(rate);
    const activationTime = await admin.pendingFeeActivationTime();
    await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
    await admin.connect(owner).activateProtocolFeeRate();
  }

  before(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    lp = signers[1];
    buyer = signers[2];
  });

  beforeEach(async function () {
    // Deploy mock USDC
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    // Deploy mock oracles
    const MockOracle = await ethers.getContractFactory("MockOracle");
    const referenceRateOracle = await MockOracle.deploy();
    const baseSwapRateOracle = await MockOracle.deploy();
    const floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18)); // 5%
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18)); // 5%
    await riskPremiumOracle.setValue(parseUnits("0", 18)); // 0%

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

    // Create a market
    const leverageMultiplier = parseUnits("95", 16);
    const swapTerm = SWAP_TERM;
    const utilFeeSlopeWad = parseUnits("0.01", 18);
    const kinkUtilization = parseUnits("0.9", 18);
    const maxKinkFeeWad = parseUnits("0.05", 18);
    const earlyExitFee = parseUnits("0", 18);
    const liquidationIncentive = parseUnits("0", 18);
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

    // Fund wallets with USDC
    const usdcAmount = parseUnits("10000", 6); // 10000 USDC
    await usdc.connect(owner).mint(await lp.getAddress(), usdcAmount);
    await usdc.connect(owner).mint(await buyer.getAddress(), usdcAmount);

    // LP supplies collateral
    const lpCollateral = parseUnits("5000", 6);
    await usdc.connect(lp).approve(await swapCore.target, lpCollateral);
    await swapCore.connect(lp).supplyCollateral(marketId, lpCollateral, await lp.getAddress(), 0);

    // Buyer approves for buySwap - collateral is transferred directly in buySwap
    const buyerApproval = parseUnits("2000", 6);
    await usdc.connect(buyer).approve(await swapCore.target, buyerApproval);
    // Buyer no longer calls supplyCollateral - collateral is transferred directly in buySwap
  });

  describe("Admin functions", function () {
    it("should have protocol fee disabled by default (rate = 0)", async function () {
      expect(await admin.getProtocolFeeRate()).to.equal(0);
      expect(await admin.getProtocolMultisig()).to.equal(ethers.ZeroAddress);
    });

    it("should allow owner to set protocol multisig", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      await expect(admin.connect(owner).setProtocolMultisig(multisigAddress))
        .to.emit(admin, "ProtocolMultisigChanged")
        .withArgs(ethers.ZeroAddress, multisigAddress);

      expect(await admin.getProtocolMultisig()).to.equal(multisigAddress);
    });

    it("should reject zero address for protocol multisig", async function () {
      await expect(admin.connect(owner).setProtocolMultisig(ethers.ZeroAddress)).to.be.revertedWith(
        "Invalid multisig address",
      );
    });

    it("should allow owner to queue and activate protocol fee rate", async function () {
      await admin.connect(owner).setProtocolMultisig(PROTOCOL_MULTISIG_ADDRESS);
      const feeRate = parseUnits("0.01", 18); // 1%
      await expect(admin.connect(owner).queueProtocolFeeRate(feeRate)).to.emit(admin, "ProtocolFeeRateQueued");

      // Rate should not be active yet
      expect(await admin.getProtocolFeeRate()).to.equal(0);

      // Warp past timelock and activate
      const activationTime = await admin.pendingFeeActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await expect(admin.connect(owner).activateProtocolFeeRate())
        .to.emit(admin, "ProtocolFeeRateChanged")
        .withArgs(0, feeRate);

      expect(await admin.getProtocolFeeRate()).to.equal(feeRate);
    });

    it("should reject fee rate exceeding max cap (3%)", async function () {
      const excessiveFeeRate = parseUnits("0.06", 18); // 6%
      await expect(admin.connect(owner).queueProtocolFeeRate(excessiveFeeRate)).to.be.revertedWith("Rate exceeds max");
    });

    it("should allow fee rate at max cap (3%)", async function () {
      await admin.connect(owner).setProtocolMultisig(PROTOCOL_MULTISIG_ADDRESS);
      const maxFeeRate = parseUnits("0.03", 18); // 3%
      await setProtocolFeeRate(maxFeeRate);
      expect(await admin.getProtocolFeeRate()).to.equal(maxFeeRate);
    });

    it("should allow immediate disable via disableProtocolFee", async function () {
      await admin.connect(owner).setProtocolMultisig(PROTOCOL_MULTISIG_ADDRESS);

      // Enable by setting a rate
      await setProtocolFeeRate(parseUnits("0.01", 18));
      expect(await admin.getProtocolFeeRate()).to.equal(parseUnits("0.01", 18));

      // Disable immediately
      await expect(admin.connect(owner).disableProtocolFee())
        .to.emit(admin, "ProtocolFeeRateChanged")
        .withArgs(parseUnits("0.01", 18), 0);

      expect(await admin.getProtocolFeeRate()).to.equal(0);
    });

    it("should reject queuing fee rate without multisig set", async function () {
      expect(await admin.getProtocolMultisig()).to.equal(ethers.ZeroAddress);
      await expect(admin.connect(owner).queueProtocolFeeRate(parseUnits("0.01", 18))).to.be.revertedWith(
        "Multisig not set",
      );
    });

    it("should reject queuing zero rate (use disableProtocolFee instead)", async function () {
      await admin.connect(owner).setProtocolMultisig(PROTOCOL_MULTISIG_ADDRESS);
      await expect(admin.connect(owner).queueProtocolFeeRate(0)).to.be.revertedWith("Use disableProtocolFee");
    });

    it("should reject non-owner from managing protocol fee", async function () {
      await admin.connect(owner).setProtocolMultisig(PROTOCOL_MULTISIG_ADDRESS);
      await expect(admin.connect(buyer).queueProtocolFeeRate(parseUnits("0.005", 18))).to.be.reverted;
      await expect(admin.connect(buyer).disableProtocolFee()).to.be.reverted;
      await expect(admin.connect(buyer).setProtocolMultisig(PROTOCOL_MULTISIG_ADDRESS)).to.be.reverted;
    });
  });

  describe("Creator fee share admin functions", function () {
    it("should have creator fee share disabled by default", async function () {
      expect(await admin.getCreatorFeeShare()).to.equal(0);
    });

    it("should allow owner to queue and activate creator fee share", async function () {
      const share = parseUnits("0.10", 18); // 10%
      await expect(admin.connect(owner).queueCreatorFeeShare(share)).to.emit(admin, "CreatorFeeShareQueued");

      // Share should not be active yet
      expect(await admin.getCreatorFeeShare()).to.equal(0);

      // Warp past timelock and activate
      const activationTime = await admin.pendingCreatorFeeShareActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await expect(admin.connect(owner).activateCreatorFeeShare())
        .to.emit(admin, "CreatorFeeShareChanged")
        .withArgs(0, share);

      expect(await admin.getCreatorFeeShare()).to.equal(share);
    });

    it("should reject share exceeding 25% max cap", async function () {
      const excessiveShare = parseUnits("0.26", 18); // 26%
      await expect(admin.connect(owner).queueCreatorFeeShare(excessiveShare)).to.be.revertedWith("Share exceeds max");
    });

    it("should allow share at max cap (25%)", async function () {
      const maxShare = parseUnits("0.25", 18); // 25%
      await admin.connect(owner).queueCreatorFeeShare(maxShare);
      const activationTime = await admin.pendingCreatorFeeShareActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await admin.connect(owner).activateCreatorFeeShare();
      expect(await admin.getCreatorFeeShare()).to.equal(maxShare);
    });

    it("should reject queuing zero share (use disableCreatorFeeShare instead)", async function () {
      await expect(admin.connect(owner).queueCreatorFeeShare(0)).to.be.revertedWith("Use disableCreatorFeeShare");
    });

    it("should allow timelocked disable via disableCreatorFeeShare", async function () {
      // Enable first
      const share = parseUnits("0.10", 18);
      await admin.connect(owner).queueCreatorFeeShare(share);
      let activationTime = await admin.pendingCreatorFeeShareActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await admin.connect(owner).activateCreatorFeeShare();
      expect(await admin.getCreatorFeeShare()).to.equal(share);

      // Disable queues (does not take effect immediately)
      await expect(admin.connect(owner).disableCreatorFeeShare()).to.emit(admin, "CreatorFeeShareQueued");

      // Still active until timelock passes
      expect(await admin.getCreatorFeeShare()).to.equal(share);

      // Warp past timelock and activate
      activationTime = await admin.pendingCreatorFeeShareActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await expect(admin.connect(owner).activateCreatorFeeShare())
        .to.emit(admin, "CreatorFeeShareChanged")
        .withArgs(share, 0);

      expect(await admin.getCreatorFeeShare()).to.equal(0);
    });

    it("should reject activation before timelock elapses", async function () {
      const share = parseUnits("0.10", 18);
      await admin.connect(owner).queueCreatorFeeShare(share);
      await expect(admin.connect(owner).activateCreatorFeeShare()).to.be.revertedWith("Timelock not elapsed");
    });

    it("should reject activation with no pending share", async function () {
      await expect(admin.connect(owner).activateCreatorFeeShare()).to.be.revertedWith("No pending creator fee share");
    });

    it("should reject non-owner from managing creator fee share", async function () {
      await expect(admin.connect(buyer).queueCreatorFeeShare(parseUnits("0.10", 18))).to.be.reverted;
      await expect(admin.connect(buyer).activateCreatorFeeShare()).to.be.reverted;
      await expect(admin.connect(buyer).disableCreatorFeeShare()).to.be.reverted;
    });

    it("should overwrite pending share on disable", async function () {
      // Queue a share
      await admin.connect(owner).queueCreatorFeeShare(parseUnits("0.10", 18));
      expect(await admin.pendingCreatorFeeShare()).to.be.gt(0);
      expect(await admin.pendingCreatorFeeShareActivationTime()).to.be.gt(0);

      // Disable overwrites pending with 0
      await admin.connect(owner).disableCreatorFeeShare();
      expect(await admin.pendingCreatorFeeShare()).to.equal(0);
      // Activation time is set (not cleared) since disable is now timelocked
      expect(await admin.pendingCreatorFeeShareActivationTime()).to.be.gt(0);
    });
  });

  describe("Creator fee share on buySwap", function () {
    const WAD = parseUnits("1", 18);

    // Helper to queue and activate a creator fee share through the timelock
    async function setCreatorFeeShare(share: bigint) {
      await admin.connect(owner).queueCreatorFeeShare(share);
      const activationTime = await admin.pendingCreatorFeeShareActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await admin.connect(owner).activateCreatorFeeShare();
    }

    // Helper to disable creator fee share through the timelock
    async function disableCreatorFeeShare() {
      await admin.connect(owner).disableCreatorFeeShare();
      const activationTime = await admin.pendingCreatorFeeShareActivationTime();
      await ethers.provider.send("evm_setNextBlockTimestamp", [Number(activationTime)]);
      await admin.connect(owner).activateCreatorFeeShare();
    }

    it("should send all fees to multisig when creator share is 0 (default)", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18); // 1%

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);

      // Creator fee share is 0 by default
      expect(await admin.getCreatorFeeShare()).to.equal(0);

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);
      const creatorBalanceBefore = await usdc.balanceOf(await owner.getAddress());
      const notionalAmount = parseUnits("1000", 6);

      const expectedFee = (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * WAD);

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // All fee goes to multisig
      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      expect(multisigBalanceAfter - multisigBalanceBefore).to.equal(expectedFee);

      // Creator receives nothing
      const creatorBalanceAfter = await usdc.balanceOf(await owner.getAddress());
      expect(creatorBalanceAfter).to.equal(creatorBalanceBefore);
    });

    it("should split fee between creator and protocol when share is set", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18); // 1%
      const creatorShare = parseUnits("0.10", 18); // 10%

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);
      await setCreatorFeeShare(creatorShare);

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);
      const creatorBalanceBefore = await usdc.balanceOf(await owner.getAddress());
      const notionalAmount = parseUnits("1000", 6);

      const expectedTotalFee = (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * WAD);
      const expectedCreatorAmount = (expectedTotalFee * creatorShare) / WAD;
      const expectedProtocolAmount = expectedTotalFee - expectedCreatorAmount;

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // Verify protocol multisig received reduced amount
      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      expect(multisigBalanceAfter - multisigBalanceBefore).to.equal(expectedProtocolAmount);

      // Verify creator (owner, who created the market) received their share
      const creatorBalanceAfter = await usdc.balanceOf(await owner.getAddress());
      expect(creatorBalanceAfter - creatorBalanceBefore).to.equal(expectedCreatorAmount);
    });

    it("should calculate fee split correctly at max share (25%)", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18); // 1%
      const maxShare = parseUnits("0.25", 18); // 25%

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);
      await setCreatorFeeShare(maxShare);

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);
      const creatorBalanceBefore = await usdc.balanceOf(await owner.getAddress());
      const notionalAmount = parseUnits("1000", 6);

      const expectedTotalFee = (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * WAD);
      const expectedCreatorAmount = (expectedTotalFee * maxShare) / WAD;
      const expectedProtocolAmount = expectedTotalFee - expectedCreatorAmount;

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      expect(multisigBalanceAfter - multisigBalanceBefore).to.equal(expectedProtocolAmount);

      const creatorBalanceAfter = await usdc.balanceOf(await owner.getAddress());
      expect(creatorBalanceAfter - creatorBalanceBefore).to.equal(expectedCreatorAmount);
    });

    it("should emit both ProtocolFeeCollected and CreatorFeeCollected events", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18);
      const creatorShare = parseUnits("0.10", 18);

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);
      await setCreatorFeeShare(creatorShare);

      const notionalAmount = parseUnits("1000", 6);
      const expectedTotalFee = (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * WAD);
      const expectedCreatorAmount = (expectedTotalFee * creatorShare) / WAD;

      const tx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();

      // Parse events
      const iface = swapCore.interface;
      let protocolFeeEvent = null;
      let creatorFeeEvent = null;
      for (const log of receipt!.logs) {
        try {
          const parsed = iface.parseLog(log);
          if (parsed && parsed.name === "ProtocolFeeCollected") {
            protocolFeeEvent = parsed;
          }
          if (parsed && parsed.name === "CreatorFeeCollected") {
            creatorFeeEvent = parsed;
          }
        } catch {
          /* not a matching event */
        }
      }

      // ProtocolFeeCollected emits the NET amount delivered to the multisig
      // (gross fee minus the creator share) so summing both events = gross fee
      expect(protocolFeeEvent).to.not.equal(null);
      expect(protocolFeeEvent!.args.feeAmount).to.equal(expectedTotalFee - expectedCreatorAmount);

      // CreatorFeeCollected emits the creator's share
      expect(creatorFeeEvent).to.not.equal(null);
      expect(creatorFeeEvent!.args.creator).to.equal(await owner.getAddress());
      expect(creatorFeeEvent!.args.feeAmount).to.equal(expectedCreatorAmount);
    });

    it("should send creator share to new owner after market ownership transfer", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18);
      const creatorShare = parseUnits("0.10", 18);

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);
      await setCreatorFeeShare(creatorShare);

      // Transfer market ownership to lp (two-step)
      await swapCore.connect(owner).transferMarketOwnership(marketId, await lp.getAddress());
      await swapCore.connect(lp).acceptMarketOwnership(marketId);

      const lpBalanceBefore = await usdc.balanceOf(await lp.getAddress());
      const ownerBalanceBefore = await usdc.balanceOf(await owner.getAddress());
      const notionalAmount = parseUnits("1000", 6);

      const expectedTotalFee = (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * WAD);
      const expectedCreatorAmount = (expectedTotalFee * creatorShare) / WAD;

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // New owner (lp) receives the creator share
      const lpBalanceAfter = await usdc.balanceOf(await lp.getAddress());
      expect(lpBalanceAfter - lpBalanceBefore).to.equal(expectedCreatorAmount);

      // Original creator (owner) receives nothing
      const ownerBalanceAfter = await usdc.balanceOf(await owner.getAddress());
      expect(ownerBalanceAfter).to.equal(ownerBalanceBefore);
    });

    it("should send all fees to multisig after creator share is disabled", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18);
      const creatorShare = parseUnits("0.10", 18);

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);
      await setCreatorFeeShare(creatorShare);

      // Disable creator fee share (timelocked)
      await disableCreatorFeeShare();
      expect(await admin.getCreatorFeeShare()).to.equal(0);

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);
      const creatorBalanceBefore = await usdc.balanceOf(await owner.getAddress());
      const notionalAmount = parseUnits("1000", 6);

      const expectedTotalFee = (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * WAD);

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      // All fee goes to multisig
      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      expect(multisigBalanceAfter - multisigBalanceBefore).to.equal(expectedTotalFee);

      // Creator receives nothing
      const creatorBalanceAfter = await usdc.balanceOf(await owner.getAddress());
      expect(creatorBalanceAfter).to.equal(creatorBalanceBefore);
    });
  });

  describe("Fee collection on buySwap", function () {
    it("should not charge protocol fee when rate is zero (disabled)", async function () {
      // Fee rate is 0 by default = disabled
      expect(await admin.getProtocolFeeRate()).to.equal(0);

      const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
      const multisigBalanceBefore = await usdc.balanceOf(PROTOCOL_MULTISIG_ADDRESS);
      const notionalAmount = parseUnits("100", 6); // 100 USDC notional

      // Buy swap
      const tx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();

      // Get the swap collateral from SwapCreated event
      const iface = swapCore.interface;
      let swapCreatedEvent = null;
      for (const log of receipt!.logs) {
        try {
          const parsed = iface.parseLog(log);
          if (parsed && parsed.name === "SwapCreated") {
            swapCreatedEvent = parsed;
            break;
          }
        } catch {}
      }
      const swapCollateral = swapCreatedEvent!.args.buyerCollateral;

      // Verify multisig received NO fee
      const multisigBalanceAfter = await usdc.balanceOf(PROTOCOL_MULTISIG_ADDRESS);
      expect(multisigBalanceAfter).to.equal(multisigBalanceBefore);

      // Verify buyer wallet decreased by ONLY the swap collateral (no protocol fee)
      const buyerWalletAfter = await usdc.balanceOf(await buyer.getAddress());
      const totalDeducted = buyerWalletBefore - buyerWalletAfter;
      expect(totalDeducted).to.equal(swapCollateral);
    });

    it("should charge protocol fee when rate is set (enabled)", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18); // 1%

      // Configure protocol fee: set multisig and rate
      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);

      // Track buyer wallet balance (collateral + fee transferred directly via safeTransferFrom)
      const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);
      const notionalAmount = parseUnits("1000", 6); // 1000 USDC notional

      // Calculate expected protocol fee: notional * rate * term / (SECONDS_IN_YEAR * WAD)
      const expectedFee =
        (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * parseUnits("1", 18));

      // Buy swap
      const tx = await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const receipt = await tx.wait();

      // Check ProtocolFeeCollected event
      const iface = swapCore.interface;
      let feeCollectedEvent = null;
      for (const log of receipt!.logs) {
        try {
          const parsed = iface.parseLog(log);
          if (parsed && parsed.name === "ProtocolFeeCollected") {
            feeCollectedEvent = parsed;
            break;
          }
        } catch {}
      }

      expect(feeCollectedEvent!.args.marketId).to.equal(marketId);
      expect(feeCollectedEvent!.args.buyer).to.equal(await buyer.getAddress());
      expect(feeCollectedEvent!.args.feeAmount).to.equal(expectedFee);

      // Verify multisig received the fee
      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      expect(multisigBalanceAfter - multisigBalanceBefore).to.equal(expectedFee);

      // Verify buyer wallet was reduced by collateral + fee
      const buyerWalletAfter = await usdc.balanceOf(await buyer.getAddress());
      const totalDeducted = buyerWalletBefore - buyerWalletAfter;

      // Total deducted should include the protocol fee
      expect(totalDeducted).to.be.gt(expectedFee);
    });

    it("should calculate fee correctly for different notional amounts", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.005", 18); // 0.5%

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);

      const notionalAmount = parseUnits("500", 6); // 500 USDC notional

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);

      // Expected fee = 500e6 * 0.005e18 * 86400 / (31536000 * 1e18)
      const expectedFee =
        (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * parseUnits("1", 18));

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      const actualFee = multisigBalanceAfter - multisigBalanceBefore;

      expect(actualFee).to.equal(expectedFee);
    });

    it("should not charge fee after disableProtocolFee", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;

      // Enable fee
      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(parseUnits("0.01", 18));

      // Now disable
      await admin.connect(owner).disableProtocolFee();
      expect(await admin.getProtocolFeeRate()).to.equal(0);

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);
      const notionalAmount = parseUnits("100", 6);

      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      expect(multisigBalanceAfter).to.equal(multisigBalanceBefore);
    });

    it("should include protocol fee in total required collateral check", async function () {
      const multisigAddress = PROTOCOL_MULTISIG_ADDRESS;
      const feeRate = parseUnits("0.01", 18); // 1%

      await admin.connect(owner).setProtocolMultisig(multisigAddress);
      await setProtocolFeeRate(feeRate);

      const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
      const notionalAmount = parseUnits("100", 6); // 100 USDC notional

      const multisigBalanceBefore = await usdc.balanceOf(multisigAddress);

      // Calculate expected protocol fee: notional * rate * term / (SECONDS_IN_YEAR * WAD)
      const expectedFee =
        (notionalAmount * feeRate * BigInt(SWAP_TERM)) / (BigInt(SECONDS_IN_YEAR) * parseUnits("1", 18));

      // This should succeed and charge the protocol fee
      await swapCore
        .connect(buyer)
        .buySwap(marketId, notionalAmount, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);

      const multisigBalanceAfter = await usdc.balanceOf(multisigAddress);
      const feeCollected = multisigBalanceAfter - multisigBalanceBefore;

      // Verify fee collected matches expected
      expect(feeCollected).to.equal(expectedFee);

      // Verify buyer wallet decreased by more than just collateral (includes fee)
      const buyerWalletAfter = await usdc.balanceOf(await buyer.getAddress());
      const totalDeducted = buyerWalletBefore - buyerWalletAfter;

      // The fee should be part of the total deducted
      expect(totalDeducted).to.be.gte(feeCollected);
    });
  });
});
