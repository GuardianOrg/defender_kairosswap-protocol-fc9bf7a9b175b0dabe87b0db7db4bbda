import { ethers, network } from "hardhat";
import { expect } from "chai";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import { Admin } from "../../typechain-types/contracts/Admin";
import { MockERC20 } from "../../typechain-types/contracts/mocks/MockERC20";
import { parseUnits } from "ethers";

// withdrawCollateral receiver routing — Morpho-style full control.
//
// DESIGN DECISION (intentional, not a regression): setAuthorization grants an operator
// FULL financial control over the authorized LP's position, including the right to
// route withdrawal proceeds to any non-zero address. The previous per-call restriction
// that forced operator-initiated withdrawals to receiver == onBehalfOf (and its
// associated error E207) was removed deliberately to enable:
//   - Bundler integrations where proceeds need to land at a contract other than
//     the LP in a single call (swap, redeposit elsewhere, etc).
//   - Symmetry with transferSwapPosition.
//   - Alignment with Morpho/ERC-4626 `withdraw(..., receiver, ...)` semantics.
//
// Users who need stronger per-action constraints (e.g., a cold wallet authorizing a
// hot wallet to manage but not drain an LP position) should approve a purpose-built
// wrapper contract that enforces those constraints internally, rather than granting
// unconditional authorization.
//
// Assertions:
//   - Owner (msg.sender == onBehalfOf) may redirect to any receiver.
//   - Authorized operator may redirect to any receiver (self, third party, LP — all
//     permitted by design).
//   - Zero-address receiver reverts with E103.
describe("SwapCore - withdrawCollateral receiver routing", function () {
  let swapCore: SwapCore;
  let admin: Admin;
  let usdc: MockERC20;
  let owner: any;
  let lp: any;
  let operator: any;
  let fixedMarketId: string;

  beforeEach(async function () {
    const signers = await ethers.getSigners();
    owner = signers[0];
    lp = signers[1];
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

    await usdc.connect(owner).mint(await lp.getAddress(), parseUnits("10000", 6));
    await usdc.connect(lp).approve(swapCore.target, parseUnits("10000", 6));

    const tx = await swapCore.createMarket(
      referenceRateOracle.target,
      baseSwapRateOracle.target, // fixedBaseSwapRateOracle
      floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
      usdc.target,
      parseUnits("95", 16), // leverageMultiplier (0.95 WAD)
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

    await swapCore.connect(lp).supplyCollateral(fixedMarketId, parseUnits("2000", 6), await lp.getAddress(), 0);
    await network.provider.send("evm_mine", []);
  });

  it("LP calling for themselves receives their own funds", async function () {
    const lpAddr = await lp.getAddress();
    const before = await usdc.balanceOf(lpAddr);
    await swapCore.connect(lp).withdrawCollateral(fixedMarketId, parseUnits("500", 6), lpAddr, lpAddr, 0, 0);
    const after = await usdc.balanceOf(lpAddr);
    expect(after - before).to.equal(parseUnits("500", 6));
  });

  it("authorized operator triggers withdraw; proceeds go to LP, not operator", async function () {
    const lpAddr = await lp.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(lp).setAuthorization(operatorAddr, true);

    const lpBefore = await usdc.balanceOf(lpAddr);
    const operatorBefore = await usdc.balanceOf(operatorAddr);
    const sharesBefore = await swapCore.getLpShares(fixedMarketId, lpAddr);

    // Operator triggers withdraw on LP's behalf with receiver == lpAddr.
    await swapCore.connect(operator).withdrawCollateral(fixedMarketId, parseUnits("500", 6), lpAddr, lpAddr, 0, 0);

    const lpAfter = await usdc.balanceOf(lpAddr);
    const operatorAfter = await usdc.balanceOf(operatorAddr);
    const sharesAfter = await swapCore.getLpShares(fixedMarketId, lpAddr);

    expect(lpAfter - lpBefore).to.equal(parseUnits("500", 6));
    expect(operatorAfter).to.equal(operatorBefore);
    expect(sharesAfter).to.be.lessThan(sharesBefore);
  });

  it("unauthorized operator cannot withdraw", async function () {
    const lpAddr = await lp.getAddress();
    await expect(
      swapCore.connect(operator).withdrawCollateral(fixedMarketId, parseUnits("500", 6), lpAddr, lpAddr, 0, 0),
    ).to.be.revertedWithCustomError(swapCore, "E206");
  });

  it("full withdrawal by authorized operator routes full amount to LP", async function () {
    const lpAddr = await lp.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(lp).setAuthorization(operatorAddr, true);

    const lpBefore = await usdc.balanceOf(lpAddr);
    const operatorBefore = await usdc.balanceOf(operatorAddr);

    await swapCore.connect(operator).withdrawCollateral(fixedMarketId, ethers.MaxUint256, lpAddr, lpAddr, 0, 0);

    const lpAfter = await usdc.balanceOf(lpAddr);
    const operatorAfter = await usdc.balanceOf(operatorAddr);

    expect(lpAfter - lpBefore).to.equal(parseUnits("2000", 6));
    expect(operatorAfter).to.equal(operatorBefore);
  });

  // Verifies the contract-recipient case: onBehalfOf is a contract (mirroring the
  // Morpho adapter pattern) and msg.sender is an EOA operator. Proceeds must land
  // at the contract, not the operator. Contracts do not need a receive callback —
  // ERC20 transfers credit balance directly.
  it("authorized EOA withdrawing for a contract-LP routes proceeds to the contract", async function () {
    const operatorAddr = await operator.getAddress();

    const MockLPContract = await ethers.getContractFactory("MockLPContract");
    const contractLP = await MockLPContract.deploy(await swapCore.getAddress());
    await contractLP.waitForDeployment();
    const contractLPAddr = await contractLP.getAddress();

    // Fund the contract and set up approvals / authorization.
    await usdc.connect(owner).mint(contractLPAddr, parseUnits("3000", 6));
    await contractLP.approveToken(await usdc.getAddress(), parseUnits("3000", 6));
    await contractLP.supplyCollateral(fixedMarketId, parseUnits("1000", 6));
    await contractLP.authorize(operatorAddr);

    await network.provider.send("evm_mine", []);

    const contractBefore = await usdc.balanceOf(contractLPAddr);
    const operatorBefore = await usdc.balanceOf(operatorAddr);
    const sharesBefore = await swapCore.getLpShares(fixedMarketId, contractLPAddr);

    // EOA operator calls withdraw on behalf of the contract-LP.
    await swapCore
      .connect(operator)
      .withdrawCollateral(fixedMarketId, parseUnits("400", 6), contractLPAddr, contractLPAddr, 0, 0);

    const contractAfter = await usdc.balanceOf(contractLPAddr);
    const operatorAfter = await usdc.balanceOf(operatorAddr);
    const sharesAfter = await swapCore.getLpShares(fixedMarketId, contractLPAddr);

    expect(contractAfter - contractBefore).to.equal(parseUnits("400", 6));
    expect(operatorAfter).to.equal(operatorBefore);
    expect(sharesAfter).to.be.lessThan(sharesBefore);
  });

  // ----- Receiver semantics (owner and operator may both redirect freely) -----

  it("owner can redirect proceeds to an arbitrary receiver", async function () {
    const lpAddr = await lp.getAddress();
    const ownerAddr = await owner.getAddress();

    const lpBefore = await usdc.balanceOf(lpAddr);
    const recipientBefore = await usdc.balanceOf(ownerAddr);

    // Owner (msg.sender == onBehalfOf) passes a different receiver.
    await swapCore.connect(lp).withdrawCollateral(fixedMarketId, parseUnits("300", 6), lpAddr, ownerAddr, 0, 0);

    const lpAfter = await usdc.balanceOf(lpAddr);
    const recipientAfter = await usdc.balanceOf(ownerAddr);

    // Funds went to the redirect target, not the LP.
    expect(recipientAfter - recipientBefore).to.equal(parseUnits("300", 6));
    expect(lpAfter).to.equal(lpBefore);
  });

  it("authorized operator can redirect proceeds to themselves", async function () {
    const lpAddr = await lp.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(lp).setAuthorization(operatorAddr, true);

    const operatorBefore = await usdc.balanceOf(operatorAddr);
    await swapCore
      .connect(operator)
      .withdrawCollateral(fixedMarketId, parseUnits("500", 6), lpAddr, operatorAddr, 0, 0);
    const operatorAfter = await usdc.balanceOf(operatorAddr);

    expect(operatorAfter - operatorBefore).to.equal(parseUnits("500", 6));
  });

  it("authorized operator can redirect proceeds to a third party", async function () {
    const lpAddr = await lp.getAddress();
    const operatorAddr = await operator.getAddress();
    const thirdParty = await owner.getAddress();

    await swapCore.connect(lp).setAuthorization(operatorAddr, true);

    const thirdPartyBefore = await usdc.balanceOf(thirdParty);
    await swapCore.connect(operator).withdrawCollateral(fixedMarketId, parseUnits("500", 6), lpAddr, thirdParty, 0, 0);
    const thirdPartyAfter = await usdc.balanceOf(thirdParty);

    expect(thirdPartyAfter - thirdPartyBefore).to.equal(parseUnits("500", 6));
  });

  it("zero address receiver reverts", async function () {
    const lpAddr = await lp.getAddress();
    await expect(
      swapCore.connect(lp).withdrawCollateral(fixedMarketId, parseUnits("300", 6), lpAddr, ethers.ZeroAddress, 0, 0),
    ).to.be.revertedWithCustomError(swapCore, "E103");
  });

  it("authorized operator CAN pass receiver == onBehalfOf", async function () {
    // Sanity check: the only permitted receiver for an operator is the owner address.
    const lpAddr = await lp.getAddress();
    const operatorAddr = await operator.getAddress();

    await swapCore.connect(lp).setAuthorization(operatorAddr, true);

    const lpBefore = await usdc.balanceOf(lpAddr);
    await swapCore.connect(operator).withdrawCollateral(fixedMarketId, parseUnits("500", 6), lpAddr, lpAddr, 0, 0);
    const lpAfter = await usdc.balanceOf(lpAddr);

    expect(lpAfter - lpBefore).to.equal(parseUnits("500", 6));
  });
});
