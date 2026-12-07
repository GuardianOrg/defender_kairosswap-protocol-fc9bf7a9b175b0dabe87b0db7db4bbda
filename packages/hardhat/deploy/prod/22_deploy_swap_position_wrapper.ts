import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the SwapPositionWrapper contract
 * This is an external NFT wrapper for swap positions - requires no changes to SwapCore
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deploySwapPositionWrapper: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Get the deployed SwapCore contract address
  const swapCore = await get("SwapCore");

  console.log("🚀 Deploying SwapPositionWrapper...");
  console.log("   SwapCore address:", swapCore.address);

  await deploy("SwapPositionWrapper", {
    from: deployer,
    args: [swapCore.address],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });

  const wrapper = await get("SwapPositionWrapper");
  console.log("✅ Deployed SwapPositionWrapper at:", wrapper.address);
  console.log("");
  console.log("📋 Next steps for users:");
  console.log("   1. Call SwapCore.setAuthorization(wrapperAddress, true) to authorize the wrapper");
  console.log("   2. Call SwapPositionWrapper.wrap(swapId) to wrap a position into an NFT");
};

export default deploySwapPositionWrapper;

deploySwapPositionWrapper.tags = ["SwapPositionWrapper"];
deploySwapPositionWrapper.dependencies = ["SwapCore"];
