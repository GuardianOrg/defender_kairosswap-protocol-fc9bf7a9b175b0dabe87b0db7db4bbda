import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys BucketBoundsLib — the bucket-valuation library. Holds both the exact netted
 * mark-to-market stack (calculateTotalUnrealizedPnL / calculateLpSharePrice /
 * computePoolSharePrice, relocated from Utils for EIP-170 headroom) and the conservative
 * per-bucket [lower, upper] NAV bounds used by mint/burn pricing. Links against
 * SwapFormulas + Utils (leaf oracle/bucket helpers). Must deploy after Utils and before
 * VirtualShareLib, which links BucketBoundsLib.
 */
const deployBucketBoundsLib: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  const swapFormulas = await get("SwapFormulas");
  const utils = await get("Utils");
  const rateIndexLib = await get("RateIndexLib");

  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  await deploy("BucketBoundsLib", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false,
    libraries: {
      SwapFormulas: swapFormulas.address,
      Utils: utils.address,
      RateIndexLib: rateIndexLib.address,
    },
  });

  console.log("✅ Deployed BucketBoundsLib");
};

export default deployBucketBoundsLib;

deployBucketBoundsLib.tags = ["BucketBoundsLib"];
deployBucketBoundsLib.dependencies = ["SwapFormulas", "Utils", "RateIndexLib"];
