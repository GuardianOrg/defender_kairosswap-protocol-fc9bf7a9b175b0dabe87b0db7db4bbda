import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the Views contract pointing at the already deployed SwapCore and SwapFormulas.
 */
const deployViews: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Ensure SwapCore and libraries are deployed and fetch their addresses
  const swapCore = await get("SwapCore");
  await get("SwapFormulas"); // Ensure SwapFormulas library is deployed (used by Views)
  await get("Utils"); // Ensure Utils library is deployed (used by Views for oracle rate functions)

  // Use 1 confirmation on local networks (autoMine guarantees correctness);
  // 3 on live networks to guard against load-balanced RPC nonce drift.
  // Using >1 on hardhat node deadlocks (only 1 auto-mined block per deploy).
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  await deploy("Views", {
    from: deployer,
    args: [swapCore.address],
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false,
    libraries: {
      SwapFormulas: (await get("SwapFormulas")).address,
      Utils: (await get("Utils")).address,
    },
  });

  console.log("✅ Deployed Views ->", (await get("Views")).address);
};

export default deployViews;

deployViews.tags = ["Views"];
deployViews.dependencies = ["SwapCore", "SwapFormulas", "Utils"];
