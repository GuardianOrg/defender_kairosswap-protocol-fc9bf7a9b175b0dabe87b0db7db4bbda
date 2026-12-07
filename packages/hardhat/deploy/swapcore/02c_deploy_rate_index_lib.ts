import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the RateIndexLib library (per-oracle rate index history / snapshot resolution).
 * Links nothing: its SwapFormulas consumers are internal (inlined). Must land before Utils,
 * BucketBoundsLib, VirtualShareLib and SwapCore, which all link it.
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployRateIndexLib: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Use 1 confirmation on local networks (autoMine guarantees correctness);
  // 3 on live networks to guard against load-balanced RPC nonce drift.
  // Using >1 on hardhat node deadlocks (only 1 auto-mined block per deploy).
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  await deploy("RateIndexLib", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  console.log("✅ Deployed RateIndexLib");
};

export default deployRateIndexLib;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags RateIndexLib
deployRateIndexLib.tags = ["RateIndexLib"];

// Add dependency to ensure SwapFormulas is deployed first
deployRateIndexLib.dependencies = ["SwapFormulas"];
