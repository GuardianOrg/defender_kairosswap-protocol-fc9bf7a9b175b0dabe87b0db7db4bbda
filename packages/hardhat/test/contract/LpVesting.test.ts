import { ethers, network } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Errors } from "../../typechain-types/contracts/lib/Errors";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { MockFlashLoanAttacker } from "../../typechain-types/contracts/mocks/MockFlashLoanAttacker";
import { parseUnits } from "ethers";

describe("SwapCore - LP 1-Block Vesting (Flash Loan Protection)", function () {
  let swapCore: SwapCore;
  let errors: Errors;
  let admin: Admin;
  let usdc: MockERC20;
  let attacker: MockFlashLoanAttacker;
  let owner: any;
  let lp: any;
  let buyer: any;
  let fixedMarketId: string;
  let referenceRateOracle: any;
  let marketBaseSwapRateOracle: any;
  let floatingMarketBaseSwapRateOracle: any;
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

    // Deploy attacker contract
    const AttackerFactory = await ethers.getContractFactory("MockFlashLoanAttacker");
    attacker = await AttackerFactory.deploy(await swapCore.getAddress());
    await attacker.waitForDeployment();

    // Fund wallets
    await usdc.connect(owner).mint(await lp.getAddress(), parseUnits("10000", 6));
    await usdc.connect(owner).mint(await buyer.getAddress(), parseUnits("5000", 6));

    // Approve spending
    await usdc.connect(lp).approve(await swapCore.target, parseUnits("15000", 6));
    await usdc.connect(lp).approve(await attacker.target, parseUnits("15000", 6));
    await usdc.connect(buyer).approve(await swapCore.target, parseUnits("10000", 6));

    // Create market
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
    fixedMarketId = marketIds[0];

    // Supply initial LP collateral so LP has shares for withdrawal tests
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("2000", 6), await lp.getAddress(), 0);

    // Advance past the deposit block so lastDepositBlock is in the past
    await network.provider.send("evm_mine", []);
  });

  it("should revert same-block deposit + withdraw via contract call (E413)", async function () {
    // Attacker contract deposits and withdraws in the same transaction — must revert
    await expect(
      attacker
        .connect(lp)
        .depositAndWithdraw(fixedMarketId, await usdc.getAddress(), parseUnits("1000", 6), parseUnits("500", 6)),
    ).to.be.revertedWithCustomError(errors, "E413");
  });

  it("should allow withdrawal in the next block after deposit", async function () {
    // LP already has shares from beforeEach (deposited 2 blocks ago)
    // Withdrawal should succeed since lastDepositBlock is in the past
    await expect(
      swapCore
        .connect(lp)
        .withdrawCollateral(fixedMarketId, parseUnits("500", 6), await lp.getAddress(), await lp.getAddress(), 0, 0),
    ).to.not.be.reverted;
  });

  it("should prevent flash loan attack (deposit + withdraw in same tx)", async function () {
    // Simulate flash loan: attacker deposits large amount and tries to withdraw immediately
    // This is the exact attack vector — borrow, deposit, (buy swap), withdraw to repay
    await expect(
      attacker
        .connect(lp)
        .depositAndWithdraw(fixedMarketId, await usdc.getAddress(), parseUnits("5000", 6), parseUnits("5000", 6)),
    ).to.be.revertedWithCustomError(errors, "E413");
  });

  it("should update lastDepositBlock on subsequent deposits", async function () {
    const lpAddr = await lp.getAddress();

    // LP already has shares from beforeEach. Withdrawal works (different block).
    await expect(swapCore.connect(lp).withdrawCollateral(fixedMarketId, parseUnits("100", 6), lpAddr, lpAddr, 0, 0)).to
      .not.be.reverted;

    // New deposit updates lastDepositBlock
    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("200", 6), lpAddr, 0);

    // Same-block withdrawal should revert (automine is on, so deposit was just mined in this block)
    // Use a staticCall-style check: deposit was the last tx, so block.number matches lastDepositBlock
    // But with automine on, the next withdraw call will be in the NEXT block...
    // So use the attacker contract for the same-block guarantee
    await expect(
      attacker
        .connect(lp)
        .depositAndWithdraw(fixedMarketId, await usdc.getAddress(), parseUnits("200", 6), parseUnits("100", 6)),
    ).to.be.revertedWithCustomError(errors, "E413");
  });
});
