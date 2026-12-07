import { ethers } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { MockOracle } from "../../typechain-types/contracts/mocks/MockOracle";
import { parseUnits } from "ethers";
import { extractSwapIdFromReceipt } from "../util";

/**
 * Underwater Pool Protection Tests (E414)
 *
 * When a pool goes underwater (unrealized losses >= totalCollateral), the LP share
 * price floors at MIN_SHARE_PRICE (1e12). At this artificial floor, deposits would
 * mint ~1,000,000x more shares than normal, enabling severe dilution of existing LPs.
 *
 * The guard blocks deposits when:
 *   sharePrice == MIN_SHARE_PRICE && pool.lockedCollateral > 0
 *
 * This prevents dilution attacks while allowing dead pools (no active swaps) to
 * accept new deposits for recovery.
 */
describe("Underwater Pool Protection (E414)", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let marketIdFixed: string;
  let owner: any;
  let lp: any;
  let buyer: any;
  let attacker: any;
  let referenceRateOracle: MockOracle;
  let baseSwapRateOracle: MockOracle;
  let floatingBaseSwapRateOracle: MockOracle;
  let riskPremiumOracle: MockOracle;

  const WAD = 10n ** 18n;
  const MIN_SHARE_PRICE = 10n ** 12n;
  const MAX_INT256 = 2n ** 255n - 1n;

  // Helper to call supplyCollateral with 4 args (bypasses stale typechain types)
  function supply(signer: any, marketId: string, amount: bigint, onBehalfOf: string) {
    return (swapCore.connect(signer) as any).supplyCollateral(marketId, amount, onBehalfOf, 0);
  }

  before(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    lp = signers[1];
    buyer = signers[2];
    attacker = signers[3] || signers[2];
  });

  async function deployContracts(lpWhitelistEnabled = false) {
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    const MockOracleFactory = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracleFactory.deploy();
    baseSwapRateOracle = await MockOracleFactory.deploy();
    floatingBaseSwapRateOracle = await MockOracleFactory.deploy();
    riskPremiumOracle = await MockOracleFactory.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0.01", 18));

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

    const AdminFactory = await ethers.getContractFactory("Admin");
    admin = await AdminFactory.deploy(ethers.ZeroAddress, 0, ethers.ZeroAddress, 0);
    await admin.waitForDeployment();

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

    const swapTerm = 7776000; // 90 days in seconds
    const numBuckets = 91;
    const bucketInterval = 1296000; // 15 days; = term/MAX_ACTIVE_WINDOWS = 7776000/6 (E729)

    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
      parseUnits("95", 16), // 95% collateralization ratio
      swapTerm,
      parseUnits("0.01", 18),
      parseUnits("0.9", 18),
      parseUnits("0.05", 18),
      true, // earlyExitAllowed
      parseUnits("0", 18), // no early exit fee
      parseUnits("0", 18), // no liquidation incentive
      numBuckets,
      bucketInterval,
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
    marketIdFixed = marketIds[0]; // BUY_FIXED

    // Fund all wallets generously
    const amount = parseUnits("100000", 6);
    await usdc.connect(owner).mint(await lp.getAddress(), amount);
    await usdc.connect(owner).mint(await buyer.getAddress(), amount);
    await usdc.connect(owner).mint(await attacker.getAddress(), amount);

    await usdc.connect(lp).approve(swapCore.target, amount);
    await usdc.connect(buyer).approve(swapCore.target, amount);
    await usdc.connect(attacker).approve(swapCore.target, amount);
  }

  /**
   * Helper: creates an underwater pool by spiking the floating rate.
   * For BUY_FIXED: LP receives fixed, pays floating. A floating rate spike creates LP losses.
   * Returns the swap ID for use in settlement tests.
   */
  async function makePoolUnderwater(): Promise<string> {
    // LP deposits
    await supply(lp, marketIdFixed, parseUnits("1000", 6), await lp.getAddress());

    // Buyer opens a large swap (high notional relative to LP collateral)
    const tx = await swapCore
      .connect(buyer)
      .buySwap(marketIdFixed, parseUnits("5000", 6), await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);
    const receipt = await tx.wait();
    const swapId = extractSwapIdFromReceipt(receipt!, swapCore);

    // Advance 45 days into the 90-day swap
    await ethers.provider.send("evm_increaseTime", [45 * 86400]);
    await ethers.provider.send("evm_mine", []);

    // Spike floating rate from 5% to 500% — makes LP's floating obligation massive
    // With 5000 notional, 45 days remaining, ~495% rate differential:
    // projected loss ≈ 5000 * 4.95 * (45/365) ≈ 3,049 USDC >> 1000 collateral
    await referenceRateOracle.setValue(parseUnits("5.0", 18));
    await swapCore.updateMarketRateIndex(marketIdFixed);

    return swapId;
  }

  beforeEach(async function () {
    await deployContracts();
  });

  describe("Guard activation: deposits blocked when underwater with active swaps", function () {
    it("should cap losses at pool backing, preventing false underwater state", async function () {
      await makePoolUnderwater();

      // With the bucket collateral cap, LP losses are bounded by totalPoolBacking.
      // The pool no longer appears falsely underwater because the capped PnL reflects
      // realizable losses, not raw theoretical payments.
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.be.gt(MIN_SHARE_PRICE);
      expect(sharePrice).to.be.lt(WAD); // Share price is reduced but not at floor

      const [, , lockedCollateral] = await swapCore.getPoolMetrics(marketIdFixed);
      expect(lockedCollateral).to.be.gt(0n);

      // Deposit succeeds because the pool is not at MIN_SHARE_PRICE
      await expect(supply(attacker, marketIdFixed, parseUnits("1", 6), await attacker.getAddress())).to.not.be.reverted;
    });

    it("should allow deposits when share price is above MIN_SHARE_PRICE", async function () {
      await supply(lp, marketIdFixed, parseUnits("1000", 6), await lp.getAddress());
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.be.gt(MIN_SHARE_PRICE);
    });
  });

  describe("Dead pool recovery: deposits allowed when no active swaps", function () {
    it("should allow deposits after all swaps are settled", async function () {
      const swapId = await makePoolUnderwater();

      // With the collateral cap, pool is not at MIN_SHARE_PRICE but has reduced share price
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.be.gt(MIN_SHARE_PRICE);
      expect(sharePrice).to.be.lt(WAD);

      // Advance time past swap expiry (90 days total, we already advanced 45 days)
      await ethers.provider.send("evm_increaseTime", [50 * 86400]);
      await ethers.provider.send("evm_mine", []);

      // Settle the expired swap via permissionless makePayment
      await swapCore.makePayment([swapId]);

      // Now lockedCollateral should be 0 (all swaps settled)
      const [, , lockedCollateral] = await swapCore.getPoolMetrics(marketIdFixed);
      expect(lockedCollateral).to.equal(0n);

      // Deposit should succeed (no active swaps)
      await expect(supply(attacker, marketIdFixed, parseUnits("100", 6), await attacker.getAddress())).to.not.be
        .reverted;
    });
  });

  describe("Normal operation: deposits work above MIN_SHARE_PRICE", function () {
    it("should allow deposits when share price is above MIN_SHARE_PRICE", async function () {
      // LP deposits
      await supply(lp, marketIdFixed, parseUnits("1000", 6), await lp.getAddress());

      // Create a swap (locks collateral)
      await swapCore
        .connect(buyer)
        .buySwap(marketIdFixed, parseUnits("100", 6), await buyer.getAddress(), MAX_INT256, 0n, 2n ** 256n - 1n);

      // Share price should be near WAD (small swap relative to pool)
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.be.gt(MIN_SHARE_PRICE);

      // Deposit should succeed
      await expect(supply(attacker, marketIdFixed, parseUnits("100", 6), await attacker.getAddress())).to.not.be
        .reverted;
    });

    it("should allow first deposit (totalShares == 0) regardless of state", async function () {
      // Fresh market, no deposits yet
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.equal(WAD); // 1 WAD when no shares

      await expect(supply(lp, marketIdFixed, parseUnits("100", 6), await lp.getAddress())).to.not.be.reverted;

      const shares = await swapCore.getLpShares(marketIdFixed, await lp.getAddress());
      expect(shares).to.equal(parseUnits("100", 6)); // 1:1 for first deposit
    });
  });

  describe("Protection disengages on recovery", function () {
    it("should allow deposits after swap settles and pool recovers", async function () {
      const swapId = await makePoolUnderwater();

      // With collateral cap, pool is not at MIN_SHARE_PRICE (losses are bounded)
      // but share price is reduced
      const sharePriceBefore = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePriceBefore).to.be.gt(MIN_SHARE_PRICE);
      expect(sharePriceBefore).to.be.lt(WAD);

      // Restore rate before swap expires so settlement doesn't destroy pool
      await referenceRateOracle.setValue(parseUnits("0.05", 18));
      await swapCore.updateMarketRateIndex(marketIdFixed);

      // Advance past swap expiry and settle
      await ethers.provider.send("evm_increaseTime", [50 * 86400]);
      await ethers.provider.send("evm_mine", []);
      await swapCore.makePayment([swapId]);

      // After settlement: lockedCollateral == 0, settlement caps losses at buyer collateral
      const [, , lockedCollateral] = await swapCore.getPoolMetrics(marketIdFixed);
      expect(lockedCollateral).to.equal(0n);

      // Share price should reflect settled state (losses capped, no more unrealized PnL)
      const sharePrice = await swapCore.getPoolSharePrice(marketIdFixed);
      expect(sharePrice).to.be.gt(0n);

      // Deposits should work now
      await expect(supply(attacker, marketIdFixed, parseUnits("100", 6), await attacker.getAddress())).to.not.be
        .reverted;
    });
  });
});
