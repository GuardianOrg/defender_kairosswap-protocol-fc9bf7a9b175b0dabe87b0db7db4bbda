import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { Contract } from "ethers";

/**
 * Deploys the OracleFactory contract
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployOracleFactory: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  await deploy("OracleFactory", {
    from: deployer,
    args: [], // OracleFactory doesn't need constructor arguments
    log: true,
    autoMine: true,
    waitConfirmations: 1, // Wait for 1 confirmation on live networks
  });

  await hre.ethers.getContract<Contract>("OracleFactory", deployer);
  console.log("✅ Deployed OracleFactory");
};

export default deployOracleFactory;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags OracleFactory
deployOracleFactory.tags = ["OracleFactory"];

// Ensure this runs after PoolRateOres deployment to avoid circular dependencies
deployOracleFactory.dependencies = ["PoolRateOres"];
