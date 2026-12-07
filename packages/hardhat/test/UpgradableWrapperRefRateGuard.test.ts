import hre from "hardhat";
import { ethers } from "hardhat";
import { expect } from "chai";
import { detectUpgradableWrapper } from "../tasks/createMarkets";

// Guard used by the create-markets task: a Cumulative market's referenceRateOracle
// must be the raw first-party cumulative adapter, never an upgradable wrapper
// (audit finding). Wrappers are detected via the `downstream()` getter every
// BaseUpgradableOracleWrapper exposes.
describe("create-markets reference-rate wrapper guard", function () {
  async function deployMockCumulativeOracle() {
    const swapFormulas = await ethers.deployContract("SwapFormulas");
    await swapFormulas.waitForDeployment();
    const mock = await ethers.deployContract("MockCumulativeOnlyOracle", []);
    await mock.waitForDeployment();
    return mock;
  }

  it("detects an UpgradableCumulativeRateOracle wrapper via downstream()", async function () {
    const [owner] = await ethers.getSigners();

    const mock = await deployMockCumulativeOracle();
    const mockAddr = await mock.getAddress();

    const wrapper = await ethers.deployContract("UpgradableCumulativeRateOracle", [mockAddr, owner.address]);
    await wrapper.waitForDeployment();

    const detected = await detectUpgradableWrapper(hre, await wrapper.getAddress());
    expect(detected).to.equal(mockAddr);
  });

  it("returns null for a raw cumulative adapter", async function () {
    const mock = await deployMockCumulativeOracle();

    const detected = await detectUpgradableWrapper(hre, await mock.getAddress());
    expect(detected).to.equal(null);
  });

  it("returns null for an EOA", async function () {
    const [, eoa] = await ethers.getSigners();

    const detected = await detectUpgradableWrapper(hre, eoa.address);
    expect(detected).to.equal(null);
  });
});
