import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys a contract named "Errors" using the deployer account
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployErrors: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // On local networks `autoMine: true` already guarantees correctness with 1
  // confirmation. On live networks, 3 confirmations guard against load-balanced
  // RPC nonce drift (e.g. QuickNode). Using 3 on hardhat node deadlocks because
  // it only mines one empty block per auto-mine call.
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  // Deploy the Errors library
  await deploy("Errors", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  console.log("✅ Deployed Errors");
};

export default deployErrors;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags Errors
deployErrors.tags = ["Errors"];
