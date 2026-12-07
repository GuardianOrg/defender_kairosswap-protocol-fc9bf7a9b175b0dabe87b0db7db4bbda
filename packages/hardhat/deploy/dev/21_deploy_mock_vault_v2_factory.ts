import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

// Networks where we deploy mock contracts (no real Morpho Vault V2 Factory)
const MOCK_NETWORKS = ["31337", "1337", "11155111"]; // Hardhat, localhost, Sepolia

/**
 * Deploys MockVaultV2Factory for testing on networks without Morpho Vault V2
 *
 * This allows testing the vault creation flow without needing actual Morpho contracts
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployMockVaultV2Factory: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const chainId = await hre.getChainId();
  const isMockNetwork = MOCK_NETWORKS.includes(chainId);

  if (!isMockNetwork) {
    console.log("⏭️ Skipping MockVaultV2Factory deployment - Morpho Vault V2 available on this network");
    return;
  }

  await deploy("MockVaultV2Factory", {
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations: chainId === "11155111" ? 2 : 1, // More confirmations on Sepolia
  });

  console.log(`✅ Deployed MockVaultV2Factory for testing on chain ${chainId}`);
};

export default deployMockVaultV2Factory;

deployMockVaultV2Factory.tags = ["MockVaultV2Factory"];
