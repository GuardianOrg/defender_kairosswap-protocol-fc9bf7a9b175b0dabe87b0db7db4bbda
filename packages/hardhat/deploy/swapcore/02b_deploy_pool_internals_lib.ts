import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the PoolInternalsLib library (early-exit / liquidation NAV-crystallization vesting),
 * with SwapFormulas linked. Must land before Utils and VirtualShareLib, which both link it.
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployPoolInternalsLib: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Get the deployed SwapFormulas library address
  const swapFormulas = await get("SwapFormulas");

  // Use 1 confirmation on local networks (autoMine guarantees correctness);
  // 3 on live networks to guard against load-balanced RPC nonce drift.
  // Using >1 on hardhat node deadlocks (only 1 auto-mined block per deploy).
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  await deploy("PoolInternalsLib", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false, // Don't use proxy, only deploy if contract changed
    libraries: {
      SwapFormulas: swapFormulas.address,
    },
  });

  console.log("✅ Deployed PoolInternalsLib");
};

export default deployPoolInternalsLib;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags PoolInternalsLib
deployPoolInternalsLib.tags = ["PoolInternalsLib"];

// Add dependency to ensure SwapFormulas is deployed first
deployPoolInternalsLib.dependencies = ["SwapFormulas"];
