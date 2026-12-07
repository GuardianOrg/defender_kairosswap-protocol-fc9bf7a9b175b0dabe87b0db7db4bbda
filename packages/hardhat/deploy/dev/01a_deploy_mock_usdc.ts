import * as dotenv from "dotenv";
dotenv.config();
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import * as chains from "wagmi/chains";

const DEV_WALLET = process.env.DEV_WALLET;

const deployMockUSDC: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployments, ethers, getNamedAccounts } = hre;
  const { deploy } = deployments;
  const { deployer } = await getNamedAccounts();
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID:", chainId);

  // Token params (can be customized)
  const tokenName = "Kairos USD Dev";
  const tokenSymbol = "kUSD";
  const tokenDecimals = 6;

  // Deploy MockERC20
  const mockERC20 = await deploy("MockERC20", {
    from: deployer,
    args: [tokenName, tokenSymbol, tokenDecimals],
    log: true,
    autoMine: true,
    waitConfirmations: 1, // Wait for 1 confirmation on live networks
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  // Mint 1,000,000 USDC to each Hardhat wallet and the dev wallet
  const usdcContract = await ethers.getContractAt("MockERC20", mockERC20.address);
  const signers = await ethers.getSigners();
  const mintAmount = ethers.parseUnits("1000000", tokenDecimals);

  if (chainId === chains.sepolia.id || chainId === chains.hardhat.id || chainId === chains.localhost.id) {
    for (const signer of signers) {
      await usdcContract.mint(signer.address, mintAmount);
      console.log(`Minted 1,000,000 USDC to ${signer.address}`);
    }
  }

  // Mint to hardcoded dev wallet
  if (DEV_WALLET) {
    const mintDev = await usdcContract.mintOwner(DEV_WALLET, mintAmount * 10n);
    await mintDev.wait();
    console.log(`Minted 10,000,000 USDC to dev wallet: ${DEV_WALLET}`);
  }
  const mintDeployer = await usdcContract.mintOwner(deployer, mintAmount * 10n);
  await mintDeployer.wait();
  console.log(`Minted 10,000,000 USDC to deployer wallet: ${deployer}`);
};

export default deployMockUSDC;

deployMockUSDC.tags = ["MockUSDC"];
