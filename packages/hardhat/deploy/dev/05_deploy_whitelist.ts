import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys a contract named "Whitelist" using the deployer account
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployWhitelist: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Deploy the Whitelist contract
  await deploy("Whitelist", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: 1, // Wait for 1 confirmation on live networks
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  console.log("✅ Deployed Whitelist");
};

export default deployWhitelist;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags Whitelist
deployWhitelist.tags = ["Whitelist"];
