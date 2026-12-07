import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the KlaimKrystals contract
 */
const deployKlaimKrystals: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  // Get deployed contract addresses
  const views = await get("Views");
  const kairosKrystals = await get("KairosTimeKrystals");

  // Old KlaimKrystals addresses for swapHasBeenClaimed fallback (prevents double-claims)
  const OLD_KLAIM_KRYSTALS: Record<number, string> = {
    8453: "0x7A429D05Dd08471C364C4532F3FA15d4696Ad740", // Base mainnet
    11155111: "0xBCbcB5BBb9F29e2912c35b12D88bE6b72d9a884e", // Sepolia testnet
  };

  const chainId = await hre.getChainId();
  const oldAddress = OLD_KLAIM_KRYSTALS[Number(chainId)] || "0x0000000000000000000000000000000000000000";

  await deploy("KlaimKrystals", {
    from: deployer,
    args: [views.address, kairosKrystals.address, oldAddress],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    proxy: false,
  });

  console.log("✅ Deployed KlaimKrystals ->", (await get("KlaimKrystals")).address);
};

export default deployKlaimKrystals;

deployKlaimKrystals.tags = ["KlaimKrystals"];
deployKlaimKrystals.dependencies = ["Views", "KairosTimeKrystals"];
