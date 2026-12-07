import { ethers, network } from "hardhat";
import { parseUnits } from "ethers";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { extractSwapIdFromReceipt } from "../util";

describe("Gas Measurement", function () {
  let swapCore: SwapCore;
  let usdc: MockERC20;
  let marketId: string;
  let owner: any, lp: any, buyer: any;

  before(async function () {
    const signers = await ethers.getSigners();
    [owner, lp, buyer] = signers;

    // Deploy contracts
    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    console.log(owner);

    const MockOracle = await ethers.getContractFactory("MockOracle");
    const referenceRateOracle = await MockOracle.deploy();
    const baseSwapRateOracle = await MockOracle.deploy();
    const floatingBaseSwapRateOracle = await MockOracle.deploy();
    const riskPremiumOracle = await MockOracle.deploy();

    await baseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0.001", 18));

    const SwapFormulasLib = await ethers.deployContract("SwapFormulas");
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
        SwapFormulas: await SwapFormulasLib.target,
        Utils: await UtilsLib.target,
      },
    });
    const AdminFactory = await ethers.getContractFactory("Admin");
    const admin = await AdminFactory.deploy(ethers.ZeroAddress, 0, ethers.ZeroAddress, 0);

    const SwapCoreFactory = await ethers.getContractFactory("SwapCore", {
      libraries: {
        RateIndexLib: await RateIndexLib.getAddress(),
        SwapFormulas: await SwapFormulasLib.target,
        Utils: await UtilsLib.target,
        VirtualShareLib: await VirtualShareLibLib.target,
      },
    });
    swapCore = await SwapCoreFactory.deploy(await admin.getAddress());

    // Create market
    const swapTerm = 86400;
    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
      parseUnits("95", 16),
      swapTerm,
      parseUnits("0.01", 18),
      parseUnits("0.9", 18),
      parseUnits("0.05", 18),
      true, // earlyExitAllowed
      parseUnits("0", 18),
      parseUnits("0", 18),
      25, // numBuckets
      14400, // bucketInterval (>= swapTerm/MAX_ACTIVE_WINDOWS = 6, E729)
      riskPremiumOracle.target,
      riskPremiumOracle.target,
      false,
      1, // minCollateral
      0, // rateConvention (Cumulative)
      0, // buyRateLimitWad
      false, // capEarlyExitGain
      ethers.ZeroAddress, // expectedFeeToken
      0, // maxFeeAmount
      ethers.MaxUint256, // deadline
    );
    const receipt = await tx.wait();
    for (const log of receipt!.logs) {
      try {
        const parsed = swapCore.interface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") {
          marketId = parsed.args.marketId;
          break;
        }
      } catch {}
    }

    // Fund and approve
    const fundAmount = parseUnits("100000", 6);
    await usdc.mint(await lp.getAddress(), fundAmount);
    await usdc.mint(await buyer.getAddress(), fundAmount);
    await usdc.connect(lp).approve(swapCore.target, fundAmount);
    await usdc.connect(buyer).approve(swapCore.target, fundAmount);

    // Supply LP collateral
    await swapCore.connect(lp).supplyCollateral(marketId, parseUnits("50000", 6), await lp.getAddress(), 0);
  });

  it("buySwap gas cost", async function () {
    const notional = parseUnits("1000", 6);

    const tx = await swapCore
      .connect(buyer)
      .buySwap(marketId, notional, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
    const receipt = await tx.wait();

    console.log("\n===== GAS REPORT =====");
    console.log(`buySwap gas used: ${receipt!.gasUsed.toString()}`);
    console.log("======================\n");
  });

  it("buySwap gas cost (2nd swap, warm storage)", async function () {
    const notional = parseUnits("500", 6);

    const tx = await swapCore
      .connect(buyer)
      .buySwap(marketId, notional, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
    const receipt = await tx.wait();

    console.log("\n===== GAS REPORT =====");
    console.log(`buySwap (2nd swap) gas used: ${receipt!.gasUsed.toString()}`);
    console.log("======================\n");
  });

  it("makePayment gas cost", async function () {
    // Buy a swap first
    const notional = parseUnits("100", 6);
    const buyTx = await swapCore
      .connect(buyer)
      .buySwap(marketId, notional, await buyer.getAddress(), 2n ** 255n - 1n, 0n, 2n ** 256n - 1n);
    const buyReceipt = await buyTx.wait();
    const swapId = extractSwapIdFromReceipt(buyReceipt!, swapCore);

    // Advance time past swap term
    await network.provider.send("evm_increaseTime", [86401]);
    await network.provider.send("evm_mine");

    // Settle
    const tx = await swapCore.makePayment([swapId]);
    const receipt = await tx.wait();

    console.log("\n===== GAS REPORT =====");
    console.log(`makePayment gas used: ${receipt!.gasUsed.toString()}`);
    console.log("======================\n");
  });
});
