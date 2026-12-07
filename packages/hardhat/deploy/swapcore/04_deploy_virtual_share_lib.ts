import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys VirtualShareLib (split from Utils to keep both libraries under EIP-170).
 * VirtualShareLib holds the memory-array share-price / virtual-settlement math used
 * by SwapCore.getVirtualSharePrice. Links against SwapFormulas + Utils + PoolInternalsLib.
 */
const deployVirtualShareLib: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  const swapFormulas = await get("SwapFormulas");
  const utils = await get("Utils");
  const poolInternalsLib = await get("PoolInternalsLib");
  const bucketBoundsLib = await get("BucketBoundsLib");
  const rateIndexLib = await get("RateIndexLib");

  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  await deploy("VirtualShareLib", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false,
    libraries: {
      SwapFormulas: swapFormulas.address,
      Utils: utils.address,
      PoolInternalsLib: poolInternalsLib.address,
      BucketBoundsLib: bucketBoundsLib.address,
      RateIndexLib: rateIndexLib.address,
    },
  });

  console.log("✅ Deployed VirtualShareLib");
};

export default deployVirtualShareLib;

deployVirtualShareLib.tags = ["VirtualShareLib"];
deployVirtualShareLib.dependencies = ["SwapFormulas", "Utils", "PoolInternalsLib", "BucketBoundsLib", "RateIndexLib"];
