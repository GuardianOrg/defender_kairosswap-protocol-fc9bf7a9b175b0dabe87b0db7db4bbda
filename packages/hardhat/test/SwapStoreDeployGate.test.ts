import { expect } from "chai";
import { planSwapStoreDeploy, SwapStoreDeployEnv } from "../scripts/swapStoreDeployGate";

const GOVERNOR = "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd";
const OTHER = "0x2222222222222222222222222222222222222222";

function env(overrides: Partial<SwapStoreDeployEnv>): SwapStoreDeployEnv {
  return {
    chainId: 8453,
    isLocal: false,
    envGovernor: undefined,
    allowNewDeploy: false,
    forceRedeploy: false,
    recordedGovernor: undefined,
    ...overrides,
  };
}

describe("planSwapStoreDeploy", function () {
  it("always bootstraps on local networks", function () {
    expect(planSwapStoreDeploy(env({ isLocal: true }))).to.deep.equal({ action: "bootstrap" });
    // local ignores stray live-network config entirely
    expect(planSwapStoreDeploy(env({ isLocal: true, recordedGovernor: GOVERNOR, allowNewDeploy: true }))).to.deep.equal(
      { action: "bootstrap" },
    );
  });

  describe("chain with a recorded SwapStoreGovernor deployment", function () {
    it("targets the recorded governor with no env flags set", function () {
      expect(planSwapStoreDeploy(env({ recordedGovernor: GOVERNOR }))).to.deep.equal({
        action: "use-existing",
        governor: GOVERNOR,
      });
    });

    it("accepts a matching SWAP_STORE_GOVERNOR, case-insensitively", function () {
      const plan = planSwapStoreDeploy(
        env({ recordedGovernor: GOVERNOR, envGovernor: GOVERNOR.toUpperCase().replace("0X", "0x") }),
      );
      expect(plan).to.deep.equal({ action: "use-existing", governor: GOVERNOR });
    });

    it("rejects a mismatched SWAP_STORE_GOVERNOR", function () {
      expect(() => planSwapStoreDeploy(env({ recordedGovernor: GOVERNOR, envGovernor: OTHER }))).to.throw(
        /does not match the recorded governor/,
      );
    });

    it("hard-errors on a reused SWAP_STORE_ALLOW_NEW_DEPLOY (the second-empty-store incident)", function () {
      expect(() => planSwapStoreDeploy(env({ recordedGovernor: GOVERNOR, allowNewDeploy: true }))).to.throw(
        /one-time event per network/,
      );
    });

    it("bootstraps only under the explicit SWAP_STORE_FORCE_REDEPLOY flag", function () {
      expect(planSwapStoreDeploy(env({ recordedGovernor: GOVERNOR, forceRedeploy: true }))).to.deep.equal({
        action: "bootstrap",
      });
    });
  });

  describe("chain with no recorded deployment", function () {
    it("targets an explicit SWAP_STORE_GOVERNOR", function () {
      expect(planSwapStoreDeploy(env({ envGovernor: GOVERNOR }))).to.deep.equal({
        action: "use-existing",
        governor: GOVERNOR,
      });
    });

    it("bootstraps under SWAP_STORE_ALLOW_NEW_DEPLOY", function () {
      expect(planSwapStoreDeploy(env({ allowNewDeploy: true }))).to.deep.equal({ action: "bootstrap" });
    });

    it("refuses to run with no explicit config", function () {
      expect(() => planSwapStoreDeploy(env({}))).to.throw(/Refusing to deploy a NEW SwapStoreGovernor/);
    });
  });

  it("rejects conflicting SWAP_STORE_FORCE_REDEPLOY + SWAP_STORE_GOVERNOR", function () {
    expect(() => planSwapStoreDeploy(env({ forceRedeploy: true, envGovernor: GOVERNOR }))).to.throw(
      /Conflicting config/,
    );
  });
});
