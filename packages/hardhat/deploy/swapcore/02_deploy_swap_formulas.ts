import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys a contract named "SwapFormulas" using the deployer account
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deploySwapFormulas: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Use 1 confirmation on local networks (autoMine guarantees correctness);
  // 3 on live networks to guard against load-balanced RPC nonce drift.
  // Using >1 on hardhat node deadlocks (only 1 auto-mined block per deploy).
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  // Deploy the SwapFormulas library
  await deploy("SwapFormulas", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  console.log("✅ Deployed SwapFormulas");
};

export default deploySwapFormulas;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags SwapFormulas
deploySwapFormulas.tags = ["SwapFormulas"];

// Add dependency to ensure Errors library is deployed first
deploySwapFormulas.dependencies = ["Errors"];
