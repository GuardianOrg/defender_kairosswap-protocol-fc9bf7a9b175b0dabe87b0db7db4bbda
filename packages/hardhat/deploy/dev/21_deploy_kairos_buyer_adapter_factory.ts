import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the KairosBuyerAdapterFactory contract
 *
 * This factory creates KairosBuyerAdapter instances that allow
 * Morpho Vault V2 to buy interest rate swaps from Kairos markets.
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployKairosBuyerAdapterFactory: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Get the deployed SwapCore contract address
  const swapCore = await get("SwapCore");

  await deploy("KairosBuyerAdapterFactory", {
    from: deployer,
    args: [swapCore.address],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });

  console.log("✅ Deployed KairosBuyerAdapterFactory");
};

export default deployKairosBuyerAdapterFactory;

deployKairosBuyerAdapterFactory.tags = ["KairosBuyerAdapterFactory"];
deployKairosBuyerAdapterFactory.dependencies = ["SwapCore"];
