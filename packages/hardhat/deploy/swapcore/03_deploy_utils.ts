import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys a contract named "Utils" using the deployer account
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployUtils: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Get the deployed library addresses
  const swapFormulas = await get("SwapFormulas");
  const poolInternalsLib = await get("PoolInternalsLib");
  const rateIndexLib = await get("RateIndexLib");
  const oraclePokeLib = await get("OraclePokeLib");

  // Use 1 confirmation on local networks (autoMine guarantees correctness);
  // 3 on live networks to guard against load-balanced RPC nonce drift.
  // Using >1 on hardhat node deadlocks (only 1 auto-mined block per deploy).
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  // Deploy the Utils library with SwapFormulas and PoolInternalsLib linked
  await deploy("Utils", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false, // Don't use proxy, only deploy if contract changed
    libraries: {
      SwapFormulas: swapFormulas.address,
      PoolInternalsLib: poolInternalsLib.address,
      RateIndexLib: rateIndexLib.address,
      OraclePokeLib: oraclePokeLib.address,
    },
  });

  console.log("✅ Deployed Utils");
};

export default deployUtils;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags Utils
deployUtils.tags = ["Utils"];

// Add dependency to ensure linked libraries are deployed first
deployUtils.dependencies = ["SwapFormulas", "PoolInternalsLib", "RateIndexLib", "OraclePokeLib"];
