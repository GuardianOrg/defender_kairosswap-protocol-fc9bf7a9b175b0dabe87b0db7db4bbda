import { ethers } from "hardhat";
import { expect } from "chai";
import { parseUnits } from "ethers";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { extractSwapIdFromReceipt } from "../util";

/**
 * Proof-of-concept coverage for the two HIGH findings in the SwapCore value-leak review.
 *
 *   H-1  Pool-side liquidation pays the liquidator `liquidationIncentive` of the FULL
 *        pool backing (not of the actual obligation), seizes 100% of the backing from the
 *        pool, and is asymmetric with the prefunded buyer-side bounty.
 *
 *        INTENDED BEHAVIOR — documented in packages/hardhat/SCOPE_ASSUMPTIONS.md §6
 *        ("Liquidation outcomes", pool-underwater case: liquidator receives
 *        `lpBacking × liquidationIncentive`, buyer receives the remainder plus their own
 *        collateral). The H-1 asserts below pin that documented model as regression guards —
 *        they are NOT a pending fix.
 *
 *   H-2  A reference oracle that permanently fails AFTER a swap expires (with no post-maturity
 *        snapshot yet recorded) used to permanently brick settlement (E450) AND every LP
 *        supply/withdraw in the whole market (E415), with no recovery path.
 *
 *        FIXED — permissionless grace-period fallback (Utils.resolveExpiryIndex): settlement
 *        still requires a real at-or-after-maturity snapshot (E450) inside
 *        `expiry + admin.settlementGracePeriodSec()` (default 14d, bounds [7d, 90d], timelocked);
 *        once the grace elapses, `makePayment` settles at the extrapolated last-known index,
 *        terminates the market for new swaps, and emits `ExpiryIndexExtrapolated`. A REAL index
 *        is still attempted first in the same tx (the `updateMarketRateIndex` self-call), so a
 *        recovered oracle always wins over the fallback. The H-2 tests below guard the fixed
 *        behavior; the "H-2 remediation" block covers the fallback's edge cases.
 */
describe("Value-Leak Review — HIGH findings PoC", function () {
  const WAD = parseUnits("1", 18);
  const LIQ_INCENTIVE = parseUnits("0.05", 18); // 5% — the E714 max, so the leak is maximal
  const SWAP_TERM = 86400; // 1 day
  const LEVERAGE = parseUnits("95", 16); // 95%

  let swapCore: SwapCore;
  let usdc: MockERC20;
  let referenceRateOracle: any;
  let admin: any;
  let utilsLib: any; // E450 originates in the Utils library (delegatecalled), so it lives in Utils' ABI
  let fixedMarketId: string;
  let floatingMarketId: string;
  let owner: any, lp: any, lp2: any, buyer: any, buyer2: any, liquidator: any;

  async function deploy() {
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = (await USDC.deploy("USD Coin", "USDC", 6)) as any;
    await usdc.waitForDeployment();

    const SwapFormulasLib = await ethers.deployContract("SwapFormulas");
    await SwapFormulasLib.waitForDeployment();

    const MockOracle = await ethers.getContractFactory("MockOracle");
    referenceRateOracle = await MockOracle.deploy();
    const baseSwapRateOracle = await MockOracle.deploy();
    const floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();
    await baseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0", 18));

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
        SwapFormulas: SwapFormulasLib.target as string,
      },
    });
    await UtilsLib.waitForDeployment();
    utilsLib = UtilsLib;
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
        SwapFormulas: SwapFormulasLib.target as string,
        Utils: UtilsLib.target as string,
        VirtualShareLib: VirtualShareLibLib.target as string,
      },
    });
    swapCore = (await SwapCoreFactory.deploy(await admin.getAddress())) as any;
    await swapCore.waitForDeployment();

    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
      LEVERAGE,
      SWAP_TERM,
      parseUnits("0.01", 18), // utilFeeSlopeWad
      parseUnits("0.9", 18), // kinkUtilization
      parseUnits("0.05", 18), // maxKinkFeeWad
      true, // earlyExitAllowed
      parseUnits("0", 18), // earlyExitFee
      LIQ_INCENTIVE,
      25, // numBuckets
      14400, // bucketInterval (>= swapTerm/MAX_ACTIVE_WINDOWS = 6, E729)
      riskPremiumOracle.target,
      riskPremiumOracle.target,
      false,
      1,
      0, // Cumulative
      0, // buyRateLimitWad
      false, // capEarlyExitGain
      ethers.ZeroAddress, // expectedFeeToken
      0, // maxFeeAmount
      ethers.MaxUint256, // deadline
    );
    const receipt = await tx.wait();
    const marketIds: string[] = [];
    for (const log of receipt!.logs) {
      try {
        const parsed = swapCore.interface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") marketIds.push(parsed.args.marketId);
      } catch {}
    }
    fixedMarketId = marketIds[0]; // BUY_FIXED: buyer pays fixed, receives floating -> pool owes when floating spikes
    floatingMarketId = marketIds[1]; // the correspondingMarketId twin — shares the reference oracle

    for (const who of [lp, lp2, buyer, buyer2, liquidator]) {
      await usdc.connect(owner).mint(await who.getAddress(), parseUnits("100000", 6));
      await usdc.connect(who).approve(await swapCore.target, parseUnits("100000", 6));
    }
  }

  async function buyFixed(who: any, notional: bigint): Promise<string> {
    const t = await swapCore
      .connect(who)
      .buySwap(fixedMarketId, notional, await who.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
    return extractSwapIdFromReceipt((await t.wait())!, swapCore);
  }

  async function advance(seconds: number) {
    await ethers.provider.send("evm_increaseTime", [seconds]);
    await ethers.provider.send("evm_mine", []);
  }

  // Spike the floating (reference) rate hard so the pool is deeply underwater on a BUY_FIXED swap.
  async function drivePoolDeeplyUnderwater() {
    await advance(Math.floor(SWAP_TERM * 0.95));
    await referenceRateOracle.setValue(parseUnits("30", 18)); // 3000% — pool owes >> its backing
    await swapCore.updateMarketRateIndex(fixedMarketId);
  }

  // The hardhat network is configured with only 3 unlocked accounts, so the extra
  // actors are freshly generated wallets funded with ETH (for gas) from the owner.
  async function fundedWallet(): Promise<any> {
    const w = ethers.Wallet.createRandom().connect(ethers.provider);
    await owner.sendTransaction({ to: w.address, value: parseUnits("100", 18) });
    return w;
  }

  beforeEach(async function () {
    const signers = await ethers.getSigners();
    [owner, lp, lp2] = signers;
    buyer = await fundedWallet();
    buyer2 = await fundedWallet();
    liquidator = await fundedWallet();
    await deploy();
  });

  // ── H-1 ────────────────────────────────────────────────────────────────

  it("H-1: pool-side liquidator reward is `incentive * FULL backing`, seizes 100% of backing, shortchanges the buyer", async function () {
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
    const swapId = await buyFixed(buyer, parseUnits("10000", 6));

    const before = await swapCore.swapPositions(swapId);
    const backing: bigint = before.poolCollateralBacking;
    const collateral: bigint = before.collateralBalance;
    const bounty: bigint = before.liquidationBounty;
    expect(backing).to.be.gt(0n);

    await drivePoolDeeplyUnderwater();

    // Pool owes the buyer at least its full backing (deeply underwater), so the buyer's fair
    // recovery is capped at the full backing.
    const [netObligation, netRecipient] = await swapCore.getSwapNetAmount(swapId);
    expect(netRecipient).to.equal(1n); // buyer receives -> pool owes
    expect(netObligation).to.be.gte(backing);

    const rewardOnFullBacking = (backing * LIQ_INCENTIVE) / WAD;
    const poolBefore = await swapCore.getPoolMetrics(fixedMarketId);
    const buyerWalletBefore = await usdc.balanceOf(await buyer.getAddress());
    const liqWalletBefore = await usdc.balanceOf(await liquidator.getAddress());

    // Execute liquidation; the SwapLiquidated event confirms the POOL was the liquidated side
    // (liquidatedParty == address(0), isBuyerLiquidatable == false, isPoolLiquidatable == true),
    // and that the collateral moved out of the pool equals the FULL backing.
    await expect(swapCore.connect(liquidator).liquidateSwap(swapId))
      .to.emit(swapCore, "SwapLiquidated")
      .withArgs(fixedMarketId, swapId, ethers.ZeroAddress, false, true, backing, await liquidator.getAddress());

    const liqReward = (await usdc.balanceOf(await liquidator.getAddress())) - liqWalletBefore;
    const buyerReceived = (await usdc.balanceOf(await buyer.getAddress())) - buyerWalletBefore;
    const poolAfter = await swapCore.getPoolMetrics(fixedMarketId);

    // (1) Liquidator's actual cut == incentive * FULL backing (not incentive * obligation).
    expect(liqReward).to.equal(rewardOnFullBacking);
    expect(liqReward).to.be.gt(0n);

    // (2) The pool lost 100% of the backing.
    expect(poolBefore.totalCollateral - poolAfter.totalCollateral).to.equal(backing);

    // (3) The buyer's own prefunded bounty is returned; from the pool the buyer receives only
    //     `backing - reward`, even though — pool deeply underwater — the fair recovery is `backing`.
    expect(buyerReceived).to.equal(collateral + bounty + (backing - liqReward));

    // (4) THE LEAK: buyer shortfall vs. fair recovery == the liquidator's reward.
    const fairRecovery = backing; // capped at backing since obligation >= backing
    const actualRecovery = backing - liqReward;
    expect(fairRecovery - actualRecovery).to.equal(liqReward);
  });

  it("H-1: the honest settlement path pays the buyer the FULL backing; the liquidation path skims `incentive * backing`", async function () {
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
    const notional = parseUnits("10000", 6);
    const swapA = await buyFixed(buyer, notional); // liquidated pre-expiry
    const swapB = await buyFixed(buyer2, notional); // settled normally at expiry

    // Positions are near-identical but not byte-identical: the util fee (baked into buyer
    // collateral) rises slightly for the 2nd buyer, so compare each against its OWN backing.
    const a = await swapCore.swapPositions(swapA);
    const b = await swapCore.swapPositions(swapB);
    const rewardA = (a.poolCollateralBacking * LIQ_INCENTIVE) / WAD;

    await drivePoolDeeplyUnderwater();

    // Path A: liquidate buyer before expiry. The pool portion the buyer receives is exactly
    // `backing - reward` — the liquidator skimmed `reward` off the top.
    const buyerABefore = await usdc.balanceOf(await buyer.getAddress());
    await swapCore.connect(liquidator).liquidateSwap(swapA);
    const buyerAReceived = (await usdc.balanceOf(await buyer.getAddress())) - buyerABefore;
    const aPoolReceipt = buyerAReceived - a.collateralBalance - a.liquidationBounty;
    expect(aPoolReceipt).to.equal(a.poolCollateralBacking - rewardA);

    // Path B: warp past buyer2's maturity, seed a post-maturity snapshot, settle normally. The
    // deeply-underwater pool pays the buyer the FULL backing (capped) — no skim.
    await advance(SWAP_TERM);
    await swapCore.updateMarketRateIndex(fixedMarketId);
    const buyerBBefore = await usdc.balanceOf(await buyer2.getAddress());
    await swapCore.makePayment([swapB]);
    const buyerBReceived = (await usdc.balanceOf(await buyer2.getAddress())) - buyerBBefore;
    const bPoolReceipt = buyerBReceived - b.collateralBalance - b.liquidationBounty;
    const errB =
      bPoolReceipt > b.poolCollateralBacking
        ? bPoolReceipt - b.poolCollateralBacking
        : b.poolCollateralBacking - bPoolReceipt;
    expect(errB).to.be.lt(b.poolCollateralBacking / 100000n + 100n); // full backing, up to floor dust

    // THE LEAK: the liquidation path paid the buyer `reward` LESS than the honest path would.
    expect(a.poolCollateralBacking - aPoolReceipt).to.equal(rewardA);
  });

  it("H-1: (sanity) the skim equals 5% of backing and is a real, non-dust amount", async function () {
    // Guards against a vacuous pass if backing/reward were ~0.
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
    await advance(3601); // season the deposit a full window so the buy prices at the seasoned fee
    const swapId = await buyFixed(buyer, parseUnits("10000", 6));
    const backing = (await swapCore.swapPositions(swapId)).poolCollateralBacking;
    const reward = (backing * LIQ_INCENTIVE) / WAD;
    expect(reward).to.equal((backing * 5n) / 100n); // exactly 5% of backing
    expect(reward).to.be.gt(parseUnits("0.01", 6)); // > 0.01 USDC per position on a 1-day swap
  });

  // ── H-2 (fixed) ────────────────────────────────────────────────────────

  it("H-2 FIX: settlement stays E450 inside the grace period, then settles permissionlessly with the oracle still dead", async function () {
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
    const swapId = await buyFixed(buyer, parseUnits("10000", 6));

    // Expire the swap, THEN the oracle dies before any post-maturity snapshot exists.
    await advance(SWAP_TERM + 1);
    await referenceRateOracle.setShouldRevert(true);

    // Inside the grace window the strict rule is unchanged: a real snapshot is required.
    await expect(swapCore.makePayment([swapId])).to.be.revertedWithCustomError(utilsLib, "E450");

    // Once the grace period has elapsed — oracle STILL dead, nobody privileged involved —
    // the same permissionless makePayment settles at the extrapolated last-known index.
    const grace = await admin.settlementGracePeriodSec();
    const buyerBefore = await usdc.balanceOf(await buyer.getAddress());
    await advance(Number(grace) + 1);
    await expect(swapCore.makePayment([swapId])).to.emit(swapCore, "ExpiryIndexExtrapolated");

    // The swap is settled and the buyer's stranded collateral has been released.
    expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    expect(await usdc.balanceOf(await buyer.getAddress())).to.be.gt(buyerBefore);
  });

  it("H-2 FIX: the E415 LP freeze clears after fallback settlement; LPs exit via the oracle-free idle path", async function () {
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
    const swapId = await buyFixed(buyer, parseUnits("10000", 6));

    await advance(SWAP_TERM + 1);
    await referenceRateOracle.setShouldRevert(true);

    // Inside the grace window the freeze is intact (share price unreliable): existing LP
    // cannot withdraw even a single unit...
    await expect(
      swapCore
        .connect(lp)
        .withdrawCollateral(fixedMarketId, 1, await lp.getAddress(), await lp.getAddress(), 0, 2n ** 256n - 1n),
    ).to.be.revertedWithCustomError(swapCore, "E415");

    // ...and a brand-new, unrelated LP cannot supply either.
    await expect(
      swapCore.connect(lp2).supplyCollateral(fixedMarketId, parseUnits("1000", 6), await lp2.getAddress(), 0),
    ).to.be.revertedWithCustomError(swapCore, "E415");

    // After the grace period the stuck swap settles WITHOUT the oracle ever recovering.
    const grace = await admin.settlementGracePeriodSec();
    await advance(Number(grace) + 1);
    await swapCore.makePayment([swapId]);

    // All backing released — the pool is idle, so withdrawal prices oracle-free.
    const [, , lockedCollateral] = await swapCore.getPoolMetrics(fixedMarketId);
    expect(lockedCollateral).to.equal(0n);
    await swapCore
      .connect(lp)
      .withdrawCollateral(fixedMarketId, 1, await lp.getAddress(), await lp.getAddress(), 0, 2n ** 256n - 1n);

    // Negative control: deposits stay blocked while the oracle is dead — supply requires a
    // live index update. No new money can enter a market that cannot be priced.
    await expect(
      swapCore.connect(lp2).supplyCollateral(fixedMarketId, parseUnits("1000", 6), await lp2.getAddress(), 0),
    ).to.be.revertedWith("Oracle reverted");
  });

  // ── H-2 remediation — grace-period fallback edge cases ───────────────────

  describe("H-2 remediation: grace-period fallback settlement", function () {
    const NOTIONAL = parseUnits("10000", 6);

    async function setNextTimestamp(ts: bigint) {
      await ethers.provider.send("evm_setNextBlockTimestamp", ["0x" + ts.toString(16)]);
    }

    /** Supplies, buys one swap, expires it, kills the oracle. Returns {swapId, expiry, grace}. */
    async function stuckSwapSetup(): Promise<{ swapId: string; expiry: bigint; grace: bigint }> {
      await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const swapId = await buyFixed(buyer, NOTIONAL);
      const pos = await swapCore.swapPositions(swapId);
      const expiry = pos.entryTimestamp + BigInt(SWAP_TERM);
      await advance(SWAP_TERM + 1);
      await referenceRateOracle.setShouldRevert(true);
      const grace = await admin.settlementGracePeriodSec();
      return { swapId, expiry, grace };
    }

    it("boundary: E450 one second before expiry+grace, settles at exactly expiry+grace", async function () {
      const { swapId, expiry, grace } = await stuckSwapSetup();

      await setNextTimestamp(expiry + grace - 1n);
      await expect(swapCore.makePayment([swapId])).to.be.revertedWithCustomError(utilsLib, "E450");

      await setNextTimestamp(expiry + grace);
      await swapCore.makePayment([swapId]);
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    });

    it("deterministic: the fallback settlement value is identical at expiry+grace and a year later", async function () {
      const { swapId, expiry, grace } = await stuckSwapSetup();
      const buyerAddr = await buyer.getAddress();

      const snap = await ethers.provider.send("evm_snapshot", []);
      await setNextTimestamp(expiry + grace);
      const before1 = await usdc.balanceOf(buyerAddr);
      await swapCore.makePayment([swapId]);
      const payout1 = (await usdc.balanceOf(buyerAddr)) - before1;
      await ethers.provider.send("evm_revert", [snap]);

      await setNextTimestamp(expiry + grace + 365n * 86400n);
      const before2 = await usdc.balanceOf(buyerAddr);
      await swapCore.makePayment([swapId]);
      const payout2 = (await usdc.balanceOf(buyerAddr)) - before2;

      expect(payout1).to.be.gt(0n);
      expect(payout2).to.equal(payout1);
    });

    it("fair value: with a constant rate, the fallback pays what a healthy oracle would have paid", async function () {
      // Oracle dies right after entry — rate held constant at 5% throughout, so the linear
      // extrapolation of the pre-death snapshots equals the true index at maturity.
      await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const swapId = await buyFixed(buyer, NOTIONAL);
      const buyerAddr = await buyer.getAddress();
      const grace = await admin.settlementGracePeriodSec();

      // Healthy-oracle control: settle normally right after expiry with a real snapshot.
      const snap = await ethers.provider.send("evm_snapshot", []);
      await advance(SWAP_TERM + 1);
      await swapCore.updateMarketRateIndex(fixedMarketId);
      const beforeHealthy = await usdc.balanceOf(buyerAddr);
      await expect(swapCore.makePayment([swapId])).to.not.emit(swapCore, "ExpiryIndexExtrapolated");
      const healthyPayout = (await usdc.balanceOf(buyerAddr)) - beforeHealthy;
      await ethers.provider.send("evm_revert", [snap]);

      // Dead-oracle fallback: kill immediately, no post-entry snapshots, settle after grace.
      await referenceRateOracle.setShouldRevert(true);
      await advance(SWAP_TERM + Number(grace) + 2);
      const beforeFallback = await usdc.balanceOf(buyerAddr);
      await expect(swapCore.makePayment([swapId])).to.emit(swapCore, "ExpiryIndexExtrapolated");
      const fallbackPayout = (await usdc.balanceOf(buyerAddr)) - beforeFallback;

      // Same economic outcome, up to rounding dust from the linear extrapolation.
      const err = fallbackPayout > healthyPayout ? fallbackPayout - healthyPayout : healthyPayout - fallbackPayout;
      expect(err).to.be.lte(healthyPayout / 100000n + 2n);
    });

    it("real index always wins: oracle recovery DURING grace settles on the real snapshot, no fallback", async function () {
      const { swapId, grace } = await stuckSwapSetup();

      // Recover mid-grace; a keeper snapshots; settlement takes the strict path.
      await advance(Number(grace) / 2);
      await referenceRateOracle.setShouldRevert(false);
      await swapCore.updateMarketRateIndex(fixedMarketId);
      await expect(swapCore.makePayment([swapId])).to.not.emit(swapCore, "ExpiryIndexExtrapolated");
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    });

    it("real index always wins: oracle recovery AFTER grace still preempts the fallback via the in-tx self-call", async function () {
      const { swapId, grace } = await stuckSwapSetup();

      // Well past grace the fallback is available — but the oracle comes back, and even with
      // NO manual snapshot, makePayment's own updateMarketRateIndex self-call writes the real
      // index first. The fallback must never shadow a live oracle.
      await advance(Number(grace) + 1);
      await referenceRateOracle.setShouldRevert(false);
      await expect(swapCore.makePayment([swapId])).to.not.emit(swapCore, "ExpiryIndexExtrapolated");
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    });

    it("healthy-path regression: normal settlement never emits ExpiryIndexExtrapolated and leaves the market open", async function () {
      await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const swapId = await buyFixed(buyer, NOTIONAL);
      await advance(SWAP_TERM + 1);
      await swapCore.updateMarketRateIndex(fixedMarketId);
      await expect(swapCore.makePayment([swapId])).to.not.emit(swapCore, "ExpiryIndexExtrapolated");

      // Market still open for new swaps afterwards.
      await buyFixed(buyer2, NOTIONAL);
    });

    it("fallback terminates the market pair for new swaps — permanently, even after the oracle recovers", async function () {
      const { swapId, grace } = await stuckSwapSetup();

      await advance(Number(grace) + 1);
      // First fallback settlement flips terminated=true on BOTH halves of the pair with
      // the standard admin event — the adjudication verdict is about the shared reference
      // oracle, not the one market whose swap happened to be stuck.
      await expect(swapCore.makePayment([swapId]))
        .to.emit(swapCore, "MarketAdminChange")
        .withArgs(fixedMarketId, "terminateMarket", true)
        .and.to.emit(swapCore, "MarketAdminChange")
        .withArgs(floatingMarketId, "terminateMarket", true);

      // Even once the oracle is healthy again, neither half of a pair that settled on
      // extrapolated data sells new swaps (E304) — LP withdrawals and settlements remain
      // unaffected.
      await referenceRateOracle.setShouldRevert(false);
      await swapCore.updateMarketRateIndex(fixedMarketId);
      await expect(
        swapCore
          .connect(buyer2)
          .buySwap(fixedMarketId, NOTIONAL, await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E304");
      await expect(
        swapCore
          .connect(buyer2)
          .buySwap(floatingMarketId, NOTIONAL, await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E304");
    });

    it("fallback still terminates the twin when the settling market was already terminated", async function () {
      // The settling market's flag can already be true (an earlier fallback settlement or an
      // admin terminate) while the twin is still selling — the twin check must run
      // independently, not inside the settling market's !terminated branch.
      const { swapId, grace } = await stuckSwapSetup();
      await swapCore.terminateMarket(fixedMarketId); // marketOwner action pre-fallback

      await advance(Number(grace) + 1);
      const tx = await swapCore.makePayment([swapId]);
      const receipt = await tx.wait();
      const adminChanges = receipt!.logs
        .map(log => {
          try {
            return swapCore.interface.parseLog(log);
          } catch {
            return null;
          }
        })
        .filter(parsed => parsed?.name === "MarketAdminChange");
      // Exactly one termination event: the twin's. The already-terminated settling market
      // must not re-emit.
      expect(adminChanges.length).to.equal(1);
      expect(adminChanges[0]!.args.marketId).to.equal(floatingMarketId);
      expect(adminChanges[0]!.args.controlType).to.equal("terminateMarket");

      await expect(
        swapCore
          .connect(buyer2)
          .buySwap(floatingMarketId, NOTIONAL, await buyer2.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E304");
    });

    it("wind-down with staggered expiries: LP ops stay gated until the LAST stuck swap settles, then exit fully", async function () {
      await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const swapA = await buyFixed(buyer, NOTIONAL);
      await advance(7200); // stagger entries by 2h
      const swapB = await buyFixed(buyer2, NOTIONAL);
      const posB = await swapCore.swapPositions(swapB);
      const expiryB = posB.entryTimestamp + BigInt(SWAP_TERM);
      const grace = await admin.settlementGracePeriodSec();

      // Oracle dies while both swaps are still active.
      await referenceRateOracle.setShouldRevert(true);

      // Mid-outage, pre-expiry: withdraw is blocked by the live-index requirement (locked
      // collateral must be priced through the oracle), not by the unsettled gate.
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(fixedMarketId, 1, await lp.getAddress(), await lp.getAddress(), 0, 2n ** 256n - 1n),
      ).to.be.revertedWith("Oracle reverted");

      // Settle A after ITS grace; B (staggered later) is still expired-in-grace → E415 holds.
      const posA = await swapCore.swapPositions(swapA);
      const expiryA = posA.entryTimestamp + BigInt(SWAP_TERM);
      await setNextTimestamp(expiryA + grace);
      await swapCore.makePayment([swapA]);
      await expect(
        swapCore
          .connect(lp)
          .withdrawCollateral(fixedMarketId, 1, await lp.getAddress(), await lp.getAddress(), 0, 2n ** 256n - 1n),
      ).to.be.revertedWithCustomError(swapCore, "E415");

      // Settle B after its own grace: pool drains to idle and the LP exits in full.
      await setNextTimestamp(expiryB + grace);
      await swapCore.makePayment([swapB]);
      const [, , lockedCollateral] = await swapCore.getPoolMetrics(fixedMarketId);
      expect(lockedCollateral).to.equal(0n);
      await swapCore
        .connect(lp)
        .withdrawCollateral(
          fixedMarketId,
          2n ** 256n - 1n,
          await lp.getAddress(),
          await lp.getAddress(),
          0,
          2n ** 256n - 1n,
        );
      const [sharesAfter] = await swapCore.getPoolMetrics(fixedMarketId);
      expect(sharesAfter).to.equal(0n);
    });

    it("gas starvation cannot force the fallback: under-gased settlement reverts E451, market untouched", async function () {
      // An attacker must not be able to under-gas makePayment so the best-effort index
      // update fails while execution still reaches the fallback: the adjudication
      // gas pre-check turns that into a clean E451 instead of extrapolated settlement.
      const { swapId, expiry, grace } = await stuckSwapSetup();
      await setNextTimestamp(expiry + grace + 1n);

      // Enough gas to reach the fallback branch (the dead oracle's update attempt fails
      // cheaply), but below MIN_FALLBACK_ADJUDICATION_GAS at the adjudication point.
      await expect(swapCore.makePayment([swapId], { gasLimit: 1_200_000 })).to.be.revertedWithCustomError(
        utilsLib,
        "E451",
      );
      // Also just under the threshold: the budget must cover the worst case of the update
      // (3 pokes × POKE_GAS_LIMIT + the oracle read), so ~2.9M is still not enough to
      // GUARANTEE the retry — reverts rather than risking a wrongful dead-oracle verdict.
      await expect(swapCore.makePayment([swapId], { gasLimit: 2_900_000 })).to.be.revertedWithCustomError(
        utilsLib,
        "E451",
      );
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(false);

      // Positive control: the same call with ample gas settles via the fallback.
      await expect(swapCore.makePayment([swapId], { gasLimit: 10_000_000 })).to.emit(
        swapCore,
        "ExpiryIndexExtrapolated",
      );
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    });

    it("garbage oracle (readable but unusable) still falls back after adjudication", async function () {
      // A SpotRate-convention oracle that keeps answering reads but returns an insane
      // magnitude: getRate() succeeds with isValid=true, yet every rateIndex.update reverts
      // E725 (> MAX_RATE_WAD bound). The adjudication retry fails with a full gas budget,
      // proving the oracle genuinely cannot be used, so the fallback engages exactly as for
      // a hard-reverting oracle. (Fresh oracles: convention is per-oracle and the suite's
      // reference oracle is already locked to Cumulative.)
      const MockOracle = await ethers.getContractFactory("MockOracle");
      const spotRef = await MockOracle.deploy();
      const spotBase = await MockOracle.deploy();
      await spotRef.setValue(parseUnits("0.05", 18));
      await spotBase.setValue(parseUnits("0.05", 18));

      const tx = await swapCore.createMarket(
        spotRef.target,
        spotBase.target, // fixedBaseSwapRateOracle
        spotBase.target, // floatingBaseSwapRateOracle
        usdc.target,
        LEVERAGE,
        SWAP_TERM,
        parseUnits("0.01", 18),
        parseUnits("0.9", 18),
        parseUnits("0.05", 18),
        true,
        parseUnits("0", 18),
        LIQ_INCENTIVE,
        25,
        14400, // bucketInterval (>= swapTerm/MAX_ACTIVE_WINDOWS = 6, E729)
        ethers.ZeroAddress, // no risk premium oracle
        ethers.ZeroAddress,
        false,
        1,
        1, // SpotRate convention
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        ethers.ZeroAddress, // expectedFeeToken
        0, // maxFeeAmount
        ethers.MaxUint256, // deadline
      );
      const receipt = await tx.wait();
      let spotMarketId = "";
      for (const log of receipt!.logs) {
        try {
          const parsed = swapCore.interface.parseLog(log);
          if (parsed && parsed.name === "MarketCreated" && !spotMarketId) spotMarketId = parsed.args.marketId;
        } catch {}
      }

      await swapCore.connect(lp).supplyCollateral(spotMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const t = await swapCore
        .connect(buyer)
        .buySwap(spotMarketId, NOTIONAL, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
      const swapId = await extractSwapIdFromReceipt((await t.wait())!, swapCore);
      const grace = await admin.settlementGracePeriodSec();

      await advance(SWAP_TERM + 1);
      await spotRef.setValue(parseUnits("1", 30)); // readable, isValid=true, but > MAX_RATE_WAD => update reverts E725

      // Strict window unchanged.
      await expect(swapCore.makePayment([swapId])).to.be.revertedWithCustomError(utilsLib, "E450");

      // Past grace: adjudication retry also fails (full budget) => extrapolated settlement + termination.
      await advance(Number(grace) + 1);
      await expect(swapCore.makePayment([swapId]))
        .to.emit(swapCore, "ExpiryIndexExtrapolated")
        .and.to.emit(swapCore, "MarketAdminChange");
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    });

    it("early exit is untouched: a dead oracle still hard-blocks exitSwapEarly", async function () {
      await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const swapId = await buyFixed(buyer, NOTIONAL);
      await referenceRateOracle.setShouldRevert(true);
      await expect(swapCore.connect(buyer).exitSwapEarly([{ swapId, minExitAmount: 0 }], await buyer.getAddress())).to
        .be.reverted; // early exit prices live state — must never use the fallback
    });
  });

  // ── Admin: settlementGracePeriodSec configuration ─────────────────────────

  describe("Admin: settlementGracePeriodSec", function () {
    const DAY = 86400n;

    it("defaults to 14 days with [7d, 90d] bounds", async function () {
      expect(await admin.settlementGracePeriodSec()).to.equal(14n * DAY);
      expect(await admin.MIN_SETTLEMENT_GRACE_PERIOD()).to.equal(7n * DAY);
      expect(await admin.MAX_SETTLEMENT_GRACE_PERIOD()).to.equal(90n * DAY);
    });

    it("rejects out-of-bounds values and non-owner callers", async function () {
      await expect(admin.queueSettlementGracePeriod(7n * DAY - 1n)).to.be.revertedWith("Below min grace");
      await expect(admin.queueSettlementGracePeriod(90n * DAY + 1n)).to.be.revertedWith("Exceeds max grace");
      await expect(admin.connect(lp).queueSettlementGracePeriod(7n * DAY)).to.be.revertedWithCustomError(
        admin,
        "OwnableUnauthorizedAccount",
      );
      await expect(admin.activateSettlementGracePeriod()).to.be.revertedWith("No pending grace");
    });

    it("queue→activate is timelocked, and the new grace takes effect in settlement", async function () {
      // Set up the stuck swap first so the queue/activate advances double as outage time.
      await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("50000", 6), await lp.getAddress(), 0);
      const swapId = await buyFixed(buyer, parseUnits("10000", 6));
      const pos = await swapCore.swapPositions(swapId);
      const expiry = pos.entryTimestamp + BigInt(SWAP_TERM);
      await referenceRateOracle.setShouldRevert(true);

      await admin.queueSettlementGracePeriod(7n * DAY);
      await expect(admin.activateSettlementGracePeriod()).to.be.revertedWith("Timelock not elapsed");
      await advance(3 * 86400 + 1); // FEE_RATE_TIMELOCK
      await admin.activateSettlementGracePeriod();
      expect(await admin.settlementGracePeriodSec()).to.equal(7n * DAY);

      // With the shortened 7d grace the fallback opens a week earlier than the 14d default:
      // settle at expiry + 8d (would still be E450-locked under the default).
      await ethers.provider.send("evm_setNextBlockTimestamp", ["0x" + (expiry + 8n * DAY).toString(16)]);
      await swapCore.makePayment([swapId]);
      expect((await swapCore.swapPositions(swapId)).settled).to.equal(true);
    });
  });
});
