import { ethers, network } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";

// transferSwapPosition authorization model — Morpho-style full control.
//
// DESIGN DECISION (intentional, not a regression): setAuthorization grants an operator
// FULL control over the authorized owner's swap positions, including the right to
// reassign ownership to any non-zero address. The previous per-call restriction that
// forced operator-initiated transfers to newOwner == msg.sender (and its associated
// error E208) was removed deliberately to enable:
//   - Marketplace/OTC contracts atomically settling a sale in a single call
//     (seller → buyer without a forced wrapper-custody hop).
//   - Bundler integrations composing transfers with other protocol actions.
//   - Symmetry with withdrawCollateral, which likewise allows operator-chosen receivers.
//
// Users who need stronger per-action constraints should approve a purpose-built
// wrapper contract that enforces those constraints internally, rather than granting
// unconditional authorization.
//
// Assertions:
//   - Owner (msg.sender == onBehalfOf) may transfer to any non-zero newOwner.
//   - Authorized operator may transfer to any non-zero newOwner (self, third party,
//     back to owner — all permitted by design).
//   - Unauthorized callers revert with E206; zero-address newOwner reverts with E103.
describe("SwapCore - transferSwapPosition authorization", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let owner: any;
  let buyer: any;
  let operator: any;
  // Third-party destination address (no signer needed — only used as a transfer target).
  const thirdPartyAddr = "0x1111111111111111111111111111111111111111";
  let fixedMarketId: string;
  let swapId: string;

  beforeEach(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    buyer = signers[1];
    operator = signers[2];

    const USDC = await ethers.getContractFactory("MockERC20");
    usdc = await USDC.deploy("USD Coin", "USDC", 6);
    await usdc.waitForDeployment();

    const SwapFormulasLib = await ethers.deployContract("SwapFormulas");
    await SwapFormulasLib.waitForDeployment();

    const MockOracle = await ethers.getContractFactory("MockOracle");
    const referenceRateOracle = await MockOracle.deploy();
    await referenceRateOracle.waitForDeployment();
    const baseSwapRateOracle = await MockOracle.deploy();
    const floatingBaseSwapRateOracle = await MockOracle.deploy();
    await baseSwapRateOracle.waitForDeployment();
    const riskPremiumOracle = await MockOracle.deploy();
    await riskPremiumOracle.waitForDeployment();
    await baseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await baseSwapRateOracle.setCompoundedQuote(true); // fixed slot: compounded-equivalent (E613)
    await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18));
    await referenceRateOracle.setValue(parseUnits("0.05", 18));
    await riskPremiumOracle.setValue(parseUnits("0.001", 18));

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
    swapCore = await SwapCoreFactory.deploy(await admin.getAddress());
    await swapCore.waitForDeployment();

    // Fund and approve buyer + an LP so we can open a real swap.
    const lpAddr = await owner.getAddress();
    await usdc.connect(owner).mint(lpAddr, parseUnits("10000", 6));
    await usdc.connect(owner).approve(swapCore.target, parseUnits("10000", 6));
    await usdc.connect(owner).mint(await buyer.getAddress(), parseUnits("5000", 6));
    await usdc.connect(buyer).approve(swapCore.target, parseUnits("5000", 6));

    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
      parseUnits("95", 16),
      86400,
      parseUnits("0.01", 18),
      parseUnits("0.9", 18),
      parseUnits("0.05", 18),
      true,
      parseUnits("0", 18),
      parseUnits("0", 18),
      25,
      14400, // bucketInterval (>= swapTerm/MAX_ACTIVE_WINDOWS = 6, E729)
      riskPremiumOracle.target,
      riskPremiumOracle.target,
      false,
      1,
      0,
      0, // buyRateLimitWad
      false, // capEarlyExitGain
      ethers.ZeroAddress, // expectedFeeToken
      0, // maxFeeAmount
      ethers.MaxUint256, // deadline
    );
    const receipt = await tx.wait();
    if (!receipt) throw new Error("No receipt");
    for (const log of receipt.logs) {
      try {
        const parsed = swapCore.interface.parseLog(log);
        if (parsed && parsed.name === "MarketCreated") {
          fixedMarketId = parsed.args.marketId;
          break;
        }
      } catch {}
    }

    // Seed the pool with LP collateral so the buyer can open a swap.
    await swapCore.connect(owner).supplyCollateral(fixedMarketId, parseUnits("5000", 6), lpAddr, 0);
    await network.provider.send("evm_mine", []);

    // Open a buyer position; capture its swapId from the SwapCreated event.
    const buyTx = await swapCore
      .connect(buyer)
      .buySwap(fixedMarketId, parseUnits("100", 6), await buyer.getAddress(), ethers.MaxInt256, 0, 2n ** 256n - 1n);
    const buyReceipt = await buyTx.wait();
    if (!buyReceipt) throw new Error("No buy receipt");
    for (const log of buyReceipt.logs) {
      try {
        const parsed = swapCore.interface.parseLog(log);
        if (parsed && parsed.name === "SwapCreated") {
          swapId = parsed.args.swapId;
          break;
        }
      } catch {}
    }
  });

  it("owner can transfer their swap to any address", async function () {
    const buyerAddr = await buyer.getAddress();

    // Owner (buyer) calls directly; freely picks newOwner.
    await swapCore.connect(buyer).transferSwapPosition(swapId, thirdPartyAddr, buyerAddr);

    // After: swap is now owned by recipient.
    const swap = await swapCore.swapPositions(swapId);
    expect(swap.userAddress).to.equal(thirdPartyAddr);
  });

  it("authorized operator can transfer to themselves (wrapper-custody pattern)", async function () {
    const buyerAddr = await buyer.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(buyer).setAuthorization(operatorAddr, true);

    // Operator pulls the swap to itself — the legitimate wrapper flow.
    await swapCore.connect(operator).transferSwapPosition(swapId, operatorAddr, buyerAddr);

    const swap = await swapCore.swapPositions(swapId);
    expect(swap.userAddress).to.equal(operatorAddr);
  });

  it("authorized operator can transfer to a third party (marketplace-sale pattern)", async function () {
    const buyerAddr = await buyer.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(buyer).setAuthorization(operatorAddr, true);

    await swapCore.connect(operator).transferSwapPosition(swapId, thirdPartyAddr, buyerAddr);

    const swap = await swapCore.swapPositions(swapId);
    expect(swap.userAddress).to.equal(thirdPartyAddr);
  });

  it("unauthorized caller cannot transfer", async function () {
    const buyerAddr = await buyer.getAddress();

    // No setAuthorization — the caller has no power.
    await expect(
      swapCore.connect(operator).transferSwapPosition(swapId, thirdPartyAddr, buyerAddr),
    ).to.be.revertedWithCustomError(swapCore, "E206");
  });

  it("after operator takes custody, operator (now owner) can transfer freely", async function () {
    const buyerAddr = await buyer.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(buyer).setAuthorization(operatorAddr, true);

    // Wrapper pattern: operator takes custody, then hands the swap onward.
    await swapCore.connect(operator).transferSwapPosition(swapId, operatorAddr, buyerAddr);
    await swapCore.connect(operator).transferSwapPosition(swapId, thirdPartyAddr, operatorAddr);

    const swap = await swapCore.swapPositions(swapId);
    expect(swap.userAddress).to.equal(thirdPartyAddr);
  });

  it("zero-address newOwner reverts with E103 when called by owner", async function () {
    const buyerAddr = await buyer.getAddress();
    await expect(
      swapCore.connect(buyer).transferSwapPosition(swapId, ethers.ZeroAddress, buyerAddr),
    ).to.be.revertedWithCustomError(swapCore, "E103");
  });

  it("zero-address newOwner reverts with E103 even when called by authorized operator", async function () {
    const buyerAddr = await buyer.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(buyer).setAuthorization(operatorAddr, true);

    await expect(
      swapCore.connect(operator).transferSwapPosition(swapId, ethers.ZeroAddress, buyerAddr),
    ).to.be.revertedWithCustomError(swapCore, "E103");
  });
});
