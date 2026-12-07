import * as dotenv from "dotenv";
dotenv.config();
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import * as chains from "wagmi/chains";

const DEV_WALLET = process.env.DEV_WALLET;

/**
 * Deploys additional mock tokens for multi-decimal testing:
 *   - kETH (18 decimals) — ETH-like token
 *   - kBTC (8 decimals)  — BTC-like token
 *
 * Reuses the MockERC20 contract artifact with different constructor args.
 */
const deployMockTokens: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployments, ethers, getNamedAccounts } = hre;
  const { deploy } = deployments;
  const { deployer } = await getNamedAccounts();
  const id = await hre.getChainId();
  const chainId = Number(id);

  const tokens = [
    { deployName: "MockERC20_kETH", name: "Kairos ETH Dev", symbol: "kETH", decimals: 18 },
    { deployName: "MockERC20_kBTC", name: "Kairos BTC Dev", symbol: "kBTC", decimals: 8 },
  ];

  for (const tkn of tokens) {
    console.log(`🪙 Deploying ${tkn.symbol} (${tkn.decimals} decimals)...`);

    const deployed = await deploy(tkn.deployName, {
      contract: "MockERC20",
      from: deployer,
      args: [tkn.name, tkn.symbol, tkn.decimals],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });

    const tokenContract = await ethers.getContractAt("MockERC20", deployed.address);
    const signers = await ethers.getSigners();
    const mintAmount = ethers.parseUnits("1000000", tkn.decimals);

    // Mint to hardhat signers on test networks
    if (chainId === chains.sepolia.id || chainId === chains.hardhat.id || chainId === chains.localhost.id) {
      for (const signer of signers) {
        await tokenContract.mint(signer.address, mintAmount);
        console.log(`  Minted 1,000,000 ${tkn.symbol} to ${signer.address}`);
      }
    }

    // Mint to dev wallet
    if (DEV_WALLET) {
      const mintDev = await tokenContract.mintOwner(DEV_WALLET, mintAmount * 10n);
      await mintDev.wait();
      console.log(`  Minted 10,000,000 ${tkn.symbol} to dev wallet: ${DEV_WALLET}`);
    }

    const mintDeployer = await tokenContract.mintOwner(deployer, mintAmount * 10n);
    await mintDeployer.wait();
    console.log(`  Minted 10,000,000 ${tkn.symbol} to deployer: ${deployer}`);
  }
};

export default deployMockTokens;

deployMockTokens.tags = ["MockTokens"];
