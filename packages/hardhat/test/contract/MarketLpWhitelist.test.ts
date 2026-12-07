import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";

describe("Per-Market LP Whitelist", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let marketId: string;
  let owner: any;
  let lp1: any;
  let lp2: any;
  let lp3: any;
  let baseSwapRateOracle: any;
  let floatingBaseSwapRateOracle: any;
  let referenceRateOracle: any;
  let riskPremiumOracle: any;

  const SWAP_TERM = 86400; // 1 day
  const NUM_BUCKETS = 25;
  const BUCKET_INTERVAL = 14400; // >= SWAP_TERM/MAX_ACTIVE_WINDOWS (E729)

  beforeEach(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    lp1 = signers[1];
    lp2 = signers[2];
    lp3 = signers[3] || signers[2];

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
    riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0", 18));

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

    // Mint tokens to LPs
    const mintAmount = parseUnits("100000", 6);
    await usdc.mint(await lp1.getAddress(), mintAmount);
    await usdc.mint(await lp2.getAddress(), mintAmount);
    await usdc.mint(await lp3.getAddress(), mintAmount);

    // Approve SwapCore to spend tokens
    await usdc.connect(lp1).approve(await swapCore.getAddress(), mintAmount);
    await usdc.connect(lp2).approve(await swapCore.getAddress(), mintAmount);
    await usdc.connect(lp3).approve(await swapCore.getAddress(), mintAmount);
  });

  async function createMarketWithWhitelist(lpWhitelistEnabled: boolean): Promise<string> {
    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
      parseUnits("0.95", 18),
      SWAP_TERM,
      parseUnits("0.01", 18),
      parseUnits("0.9", 18),
      parseUnits("0.05", 18),
      true, // earlyExitAllowed
      parseUnits("0", 18),
      parseUnits("0", 18),
      NUM_BUCKETS,
      BUCKET_INTERVAL,
      riskPremiumOracle.target,
      riskPremiumOracle.target,
      lpWhitelistEnabled,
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

    const iface = swapCore.interface;
    for (const log of receipt.logs) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") {
          return parsed.args.marketId;
        }
      } catch {}
    }
    throw new Error("MarketCreated event not found");
  }

  describe("Market Creation with LP Whitelist", function () {
    it("Should create market with lpWhitelistEnabled = true", async function () {
      marketId = await createMarketWithWhitelist(true);
      const market = await swapCore.markets(marketId);
      expect(market.lpWhitelistEnabled).to.equal(true);
    });

    it("Should create market with lpWhitelistEnabled = false", async function () {
      marketId = await createMarketWithWhitelist(false);
      const market = await swapCore.markets(marketId);
      expect(market.lpWhitelistEnabled).to.equal(false);
    });

    it("Should auto-whitelist market creator when lpWhitelistEnabled = true", async function () {
      marketId = await createMarketWithWhitelist(true);
      const isWhitelisted = await swapCore.marketLpWhitelist(marketId, await owner.getAddress());
      expect(isWhitelisted).to.equal(true);
    });

    it("Should NOT auto-whitelist market creator when lpWhitelistEnabled = false", async function () {
      marketId = await createMarketWithWhitelist(false);
      const isWhitelisted = await swapCore.marketLpWhitelist(marketId, await owner.getAddress());
      expect(isWhitelisted).to.equal(false);
    });
  });

  describe("Whitelist Management", function () {
    beforeEach(async function () {
      marketId = await createMarketWithWhitelist(true);
    });

    it("Should allow market owner to add LP to whitelist", async function () {
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      const isWhitelisted = await swapCore.marketLpWhitelist(marketId, await lp1.getAddress());
      expect(isWhitelisted).to.equal(true);
    });

    it("Should emit MarketLpWhitelistUpdated event when adding LP", async function () {
      await expect(swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true))
        .to.emit(swapCore, "MarketLpWhitelistUpdated")
        .withArgs(marketId, await lp1.getAddress(), true);
    });

    it("Should allow market owner to remove LP from whitelist", async function () {
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), false);
      const isWhitelisted = await swapCore.marketLpWhitelist(marketId, await lp1.getAddress());
      expect(isWhitelisted).to.equal(false);
    });

    it("Should emit MarketLpWhitelistUpdated event when removing LP", async function () {
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      await expect(swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), false))
        .to.emit(swapCore, "MarketLpWhitelistUpdated")
        .withArgs(marketId, await lp1.getAddress(), false);
    });

    it("Should revert when non-owner tries to add to whitelist", async function () {
      await expect(
        swapCore.connect(lp1).setMarketLpWhitelist(marketId, await lp2.getAddress(), true),
      ).to.be.revertedWithCustomError(swapCore, "E202");
    });

    it("Should revert when non-owner tries to remove from whitelist", async function () {
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      await expect(
        swapCore.connect(lp1).setMarketLpWhitelist(marketId, await lp1.getAddress(), false),
      ).to.be.revertedWithCustomError(swapCore, "E202");
    });

    it("Should revert when trying to add to whitelist on market with lpWhitelistEnabled = false", async function () {
      const noWhitelistMarketId = await createMarketWithWhitelist(false);
      await expect(
        swapCore.setMarketLpWhitelist(noWhitelistMarketId, await lp1.getAddress(), true),
      ).to.be.revertedWithCustomError(swapCore, "E205");
    });

    it("Should revert when trying to remove from whitelist on market with lpWhitelistEnabled = false", async function () {
      const noWhitelistMarketId = await createMarketWithWhitelist(false);
      await expect(
        swapCore.setMarketLpWhitelist(noWhitelistMarketId, await lp1.getAddress(), false),
      ).to.be.revertedWithCustomError(swapCore, "E205");
    });
  });

  describe("LP Supply Collateral with Per-Market Whitelist", function () {
    beforeEach(async function () {
      marketId = await createMarketWithWhitelist(true);
    });

    it("Should allow whitelisted LP to supply collateral", async function () {
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);

      const supplyAmount = parseUnits("1000", 6);
      await expect(swapCore.connect(lp1).supplyCollateral(marketId, supplyAmount, await lp1.getAddress(), 0)).to.not.be
        .reverted;

      const lpPosition = await swapCore.getLpShares(marketId, await lp1.getAddress());
      expect(lpPosition).to.be.gt(0);
    });

    it("Should allow market creator (auto-whitelisted) to supply collateral", async function () {
      // Owner is auto-whitelisted when creating market with lpWhitelistEnabled = true
      await usdc.mint(await owner.getAddress(), parseUnits("10000", 6));
      await usdc.connect(owner).approve(await swapCore.getAddress(), parseUnits("10000", 6));

      const supplyAmount = parseUnits("1000", 6);
      await expect(swapCore.connect(owner).supplyCollateral(marketId, supplyAmount, await owner.getAddress(), 0)).to.not
        .be.reverted;
    });

    it("Should revert when non-whitelisted LP tries to supply collateral", async function () {
      // lp1 is NOT on per-market whitelist
      const supplyAmount = parseUnits("1000", 6);
      await expect(
        swapCore.connect(lp1).supplyCollateral(marketId, supplyAmount, await lp1.getAddress(), 0),
      ).to.be.revertedWithCustomError(swapCore, "E201");
    });

    it("Should allow any LP when lpWhitelistEnabled = false", async function () {
      const noWhitelistMarketId = await createMarketWithWhitelist(false);

      const supplyAmount = parseUnits("1000", 6);
      // No per-market whitelist check when lpWhitelistEnabled = false
      await expect(swapCore.connect(lp1).supplyCollateral(noWhitelistMarketId, supplyAmount, await lp1.getAddress(), 0))
        .to.not.be.reverted;
    });

    it("Should revert if LP is removed from per-market whitelist", async function () {
      // Add and then remove lp1
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), false);

      const supplyAmount = parseUnits("1000", 6);
      await expect(
        swapCore.connect(lp1).supplyCollateral(marketId, supplyAmount, await lp1.getAddress(), 0),
      ).to.be.revertedWithCustomError(swapCore, "E201");
    });
  });

  describe("LP Withdraw Collateral with Per-Market Whitelist", function () {
    beforeEach(async function () {
      marketId = await createMarketWithWhitelist(true);
      // Whitelist lp1 and have them supply collateral
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      const supplyAmount = parseUnits("1000", 6);
      await swapCore.connect(lp1).supplyCollateral(marketId, supplyAmount, await lp1.getAddress(), 0);
    });

    it("Should allow whitelisted LP to withdraw collateral", async function () {
      await expect(
        swapCore
          .connect(lp1)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp1.getAddress(), await lp1.getAddress(), 0, 0),
      ).to.not.be.reverted;
    });

    it("Should allow LP to withdraw even after being removed from per-market whitelist", async function () {
      // Remove lp1 from per-market whitelist
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), false);

      // LP should still be able to withdraw their existing position.
      // Note: withdrawCollateral uses canWithdrawCollateral modifier which only checks global whitelist
      await expect(
        swapCore
          .connect(lp1)
          .withdrawCollateral(marketId, ethers.MaxUint256, await lp1.getAddress(), await lp1.getAddress(), 0, 0),
      ).to.not.be.reverted;
    });
  });

  describe("Multiple LPs with Per-Market Whitelist", function () {
    beforeEach(async function () {
      marketId = await createMarketWithWhitelist(true);
    });

    it("Should allow multiple LPs to be whitelisted and supply", async function () {
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);
      await swapCore.setMarketLpWhitelist(marketId, await lp2.getAddress(), true);

      const supplyAmount = parseUnits("1000", 6);

      await swapCore.connect(lp1).supplyCollateral(marketId, supplyAmount, await lp1.getAddress(), 0);
      await swapCore.connect(lp2).supplyCollateral(marketId, supplyAmount, await lp2.getAddress(), 0);

      const lp1Position = await swapCore.getLpShares(marketId, await lp1.getAddress());
      const lp2Position = await swapCore.getLpShares(marketId, await lp2.getAddress());

      expect(lp1Position).to.be.gt(0);
      expect(lp2Position).to.be.gt(0);
    });

    it("Should isolate per-market whitelists between markets", async function () {
      const marketId2 = await createMarketWithWhitelist(true);

      // Whitelist lp1 only on first market
      await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);

      // Whitelist lp2 only on second market
      await swapCore.setMarketLpWhitelist(marketId2, await lp2.getAddress(), true);

      const supplyAmount = parseUnits("1000", 6);

      // lp1 can supply to market1 but not market2
      await expect(swapCore.connect(lp1).supplyCollateral(marketId, supplyAmount, await lp1.getAddress(), 0)).to.not.be
        .reverted;
      await expect(
        swapCore.connect(lp1).supplyCollateral(marketId2, supplyAmount, await lp1.getAddress(), 0),
      ).to.be.revertedWithCustomError(swapCore, "E201");

      // lp2 can supply to market2 but not market1
      await expect(swapCore.connect(lp2).supplyCollateral(marketId2, supplyAmount, await lp2.getAddress(), 0)).to.not.be
        .reverted;
      await expect(
        swapCore.connect(lp2).supplyCollateral(marketId, supplyAmount, await lp2.getAddress(), 0),
      ).to.be.revertedWithCustomError(swapCore, "E201");
    });
  });

  // describe("Global + Per-Market Whitelist Interaction", function () {
  //   beforeEach(async function () {
  //     marketId = await createMarketWithWhitelist(true);
  //   });

  //   it("Should require both global AND per-market whitelist when both are enabled", async function () {
  //     // lp1 is on global whitelist, add to per-market whitelist
  //     await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);

  //     const supplyAmount = parseUnits("1000", 6);
  //     await expect(swapCore.connect(lp1).supplyCollateral(marketId, 0, supplyAmount, await lp1.getAddress())).to.not.be.reverted;
  //   });

  //   it("Should fail if on per-market whitelist but NOT on global whitelist", async function () {
  //     // Create a new LP that is NOT on global whitelist
  //     const signers = await ethers.getSigners();
  //     // Use signer index 5 or higher to ensure it's not in global whitelist
  //     // (indices 0-3 are owner, lp1, lp2, lp3 who are all whitelisted)
  //     const newLp = signers[5];
  //     if (!newLp) {
  //       // Skip test if not enough signers available
  //       this.skip();
  //       return;
  //     }

  //     // Add to per-market whitelist but NOT to global whitelist
  //     await swapCore.setMarketLpWhitelist(marketId, await newLp.getAddress());

  //     // Mint and approve tokens
  //     await usdc.mint(await newLp.getAddress(), parseUnits("10000", 6));
  //     await usdc.connect(newLp).approve(await swapCore.getAddress(), parseUnits("10000", 6));

  //     const supplyAmount = parseUnits("1000", 6);
  //     // Should fail because not on global whitelist (checked first)
  //     await expect(swapCore.connect(newLp).supplyCollateral(marketId, 0, supplyAmount, await newLp.getAddress())).to.be.revertedWithCustomError(
  //       swapCore,
  //       "E201",
  //     );
  //   });

  //   it("Should work when global whitelist is disabled but per-market is enabled", async function () {
  //     // Disable global LP whitelist
  //     await whitelist.setLpWhitelistEnabled(false);

  //     // lp1 is on per-market whitelist
  //     await swapCore.setMarketLpWhitelist(marketId, await lp1.getAddress(), true);

  //     const supplyAmount = parseUnits("1000", 6);
  //     await expect(swapCore.connect(lp1).supplyCollateral(marketId, 0, supplyAmount, await lp1.getAddress())).to.not.be.reverted;
  //   });

  //   it("Should fail when global whitelist is disabled but NOT on per-market whitelist", async function () {
  //     // Disable global LP whitelist
  //     await whitelist.setLpWhitelistEnabled(false);

  //     // lp1 is NOT on per-market whitelist
  //     const supplyAmount = parseUnits("1000", 6);
  //     await expect(swapCore.connect(lp1).supplyCollateral(marketId, 0, supplyAmount, await lp1.getAddress())).to.be.revertedWithCustomError(
  //       swapCore,
  //       "E201",
  //     );
  //   });
  // });
});
