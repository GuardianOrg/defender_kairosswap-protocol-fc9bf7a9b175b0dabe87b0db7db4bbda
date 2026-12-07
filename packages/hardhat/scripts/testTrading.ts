import * as dotenv from "dotenv";
dotenv.config();
import { task } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { Wallet } from "ethers";
import password from "@inquirer/password";

console.log("🔧 Script loaded and dotenv configured");

// Contract addresses will be loaded dynamically based on network

// Deterministic wallet generation using static seed
function generateDeterministicWallets(ethers: any, seed: string, count: number): any[] {
  const wallets: any[] = [];
  const hdNode = ethers.HDNodeWallet.fromPhrase(seed);

  for (let i = 0; i < count; i++) {
    const wallet = hdNode.deriveChild(i);
    wallets.push(wallet);
  }

  return wallets;
}

// Check if wallet has sufficient ETH balance
async function hasSufficientBalance(ethers: any, wallet: any, minBalance: string): Promise<boolean> {
  const balance = await ethers.provider.getBalance(wallet.address);
  return balance >= ethers.parseEther(minBalance);
}

// Get deployer wallet from encrypted key
async function getDeployerWallet(): Promise<any> {
  const encryptedKey = process.env.DEPLOYER_PRIVATE_KEY_ENCRYPTED;

  if (!encryptedKey) {
    throw new Error("DEPLOYER_PRIVATE_KEY_ENCRYPTED not found in environment variables");
  }

  console.log("🔐 Decrypting deployer private key...");
  const pass = await password({ message: "Enter password to decrypt deployer private key:" });

  try {
    const wallet = await Wallet.fromEncryptedJson(encryptedKey, pass);
    console.log(`✅ Deployer wallet loaded: ${wallet.address}`);
    return wallet;
  } catch (error: any) {
    console.error("❌ Failed to decrypt private key. Wrong password?");
    throw error;
  }
}

// Fund wallet with ETH from deployer
async function fundWallet(ethers: any, deployer: any, recipient: any, amount: string): Promise<void> {
  const tx = await deployer.sendTransaction({
    to: recipient.address,
    value: ethers.parseEther(amount),
  });
  await tx.wait();
  console.log(`💰 Funded ${recipient.address} with ${amount} ETH`);
}

// Get all market IDs from SwapCore
async function getAllMarketIds(swapCoreContract: any): Promise<string[]> {
  try {
    const marketIds = await swapCoreContract.getAllMarketIds();
    return marketIds;
  } catch (error) {
    console.error("Error getting market IDs:", error);
    return [];
  }
}

// Get market details
async function getMarketDetails(swapCoreContract: any, marketId: string): Promise<any> {
  try {
    const market = await swapCoreContract.markets(marketId);
    return market;
  } catch (error) {
    console.error(`Error getting market details for ${marketId}:`, error);
    return null;
  }
}

// Mint tokens to wallet (called by the wallet itself)
async function mintTokens(ethers: any, tokenContract: any, wallet: any, amount: string): Promise<void> {
  try {
    // Connect the wallet to the contract and call mint
    const connectedContract = tokenContract.connect(wallet);
    const tx = await connectedContract.mint(wallet.address, ethers.parseUnits(amount, 6)); // USDC has 6 decimals
    await tx.wait();
    console.log(`🪙 Minted ${amount} USDC to ${wallet.address}`);
  } catch (error) {
    console.error(`Error minting tokens to ${wallet.address}:`, error);
    throw error;
  }
}

// Approve SwapCore to spend tokens
async function approveTokens(
  ethers: any,
  tokenContract: any,
  wallet: any,
  spender: string,
  amount: bigint,
): Promise<void> {
  try {
    const tx = await tokenContract.connect(wallet).approve(spender, amount);
    await tx.wait();
    console.log(`✅ Approved allowance for SwapCore from ${wallet.address}`);
  } catch (error) {
    console.error(`Error approving tokens from ${wallet.address}:`, error);
    throw error;
  }
}

// Buy swap
async function buySwap(
  ethers: any,
  swapCoreContract: any,
  wallet: any,
  marketId: string,
  notionalAmount: string,
): Promise<void> {
  try {
    const tx = await swapCoreContract.connect(wallet).buySwap(
      marketId,
      ethers.parseUnits(notionalAmount, 6), // USDC has 6 decimals
    );
    await tx.wait(1);
    console.log(`🔄 Bought swap for market ${marketId} with ${notionalAmount} USDC from ${wallet.address}`);
  } catch (error: any) {
    console.error(`Error buying swap from ${wallet.address} for market ${marketId}:`, error);
    throw error;
  }
}

// Main test trading function
async function runTestTrading(hre: HardhatRuntimeEnvironment) {
  const { ethers, deployments, network } = hre;
  console.log("🚀 Starting test trading script...");
  console.log(`🌐 Network: ${network.name}`);
  console.log("Environment check - INSECURE_TEST_SEED:", process.env.INSECURE_TEST_SEED ? "SET" : "NOT SET");

  try {
    // Get SwapCore contract address dynamically based on network
    const swapCoreDeployment = await deployments.get("SwapCore");
    const swapCoreAddress = swapCoreDeployment.address;
    console.log(`📋 SwapCore address: ${swapCoreAddress}`);
    // 1. Generate 10 deterministic wallets
    console.log("\n1️⃣ Generating 10 deterministic wallets...");
    const seed = process.env.INSECURE_TEST_SEED!;
    console.log("Using seed:", seed.substring(0, 20) + "...");
    const wallets = generateDeterministicWallets(ethers, seed, 10);

    console.log("Generated wallets:");
    wallets.forEach((wallet, index) => {
      console.log(`  ${index + 1}. ${wallet.address}`);
    });

    // 2. Get deployer wallet and fund empty wallets
    console.log("\n2️⃣ Checking wallet balances and funding if needed...");
    const deployerWallet = await getDeployerWallet();
    const deployer = deployerWallet.connect(ethers.provider);
    console.log(`Deployer address: ${deployer.address}`);

    const fundingAmount = "0.01";
    for (const wallet of wallets) {
      const hasBalance = await hasSufficientBalance(ethers, wallet, "0.001"); // Check for at least 0.001 ETH
      if (!hasBalance) {
        await fundWallet(ethers, deployer, wallet, fundingAmount);
      } else {
        console.log(`✅ ${wallet.address} already has sufficient balance (skipping funding)`);
      }
    }

    // 3. Connect to network and get contracts
    console.log(`\n3️⃣ Connecting to ${network.name} and getting contracts...`);

    // Get SwapCore contract using the real ABI from artifacts
    const swapCoreContract = await hre.ethers.getContractAt("SwapCore", swapCoreAddress);

    // Get MockUSDC contract
    const mockUSDCABI = [
      "function mint(address to, uint256 amount) external",
      "function approve(address spender, uint256 amount) external returns (bool)",
      "function allowance(address owner, address spender) external view returns (uint256)",
      "function balanceOf(address account) external view returns (uint256)",
    ];

    // (mockUSDCContract kept for reference if needed elsewhere)
    // const mockUSDCContract = new ethers.Contract(SEPOLIA_MOCK_USDC, mockUSDCABI, ethers.provider);

    // 4. Get all markets from SwapCore
    console.log("\n4️⃣ Getting all markets from SwapCore...");
    const marketIds = await getAllMarketIds(swapCoreContract);
    console.log(`Found ${marketIds.length} markets:`, marketIds);

    if (marketIds.length === 0) {
      console.log("❌ No markets found. Exiting.");
      return;
    }

    // Get details of the first market
    const firstMarketId = marketIds[0];
    const firstMarket = await getMarketDetails(swapCoreContract, firstMarketId);
    console.log(`First market details:`, firstMarket);

    // 5. Mint tokens for each wallet using the first market's swapToken (if needed)
    console.log("\n5️⃣ Checking and minting tokens for each wallet...");
    const mintAmount = "1000000"; // 1,000,000 USDC
    const swapTokenAddress = firstMarket.swapToken;

    // Connect to the swap token contract (assuming it's MockERC20)
    const swapTokenContract = new ethers.Contract(swapTokenAddress, mockUSDCABI, ethers.provider);

    for (const wallet of wallets) {
      // Connect wallet to provider for transactions
      const connectedWallet = wallet.connect(ethers.provider);

      // Check current balance; only mint if below 10,000 USDC
      const currentBalance = await swapTokenContract.balanceOf(wallet.address);
      const requiredBalance = ethers.parseUnits("10000", 6);

      if (currentBalance < requiredBalance) {
        console.log(
          `Minting ${mintAmount} USDC to ${wallet.address} (current: ${ethers.formatUnits(currentBalance, 6)})`,
        );
        await mintTokens(ethers, swapTokenContract, connectedWallet, mintAmount);
      } else {
        console.log(
          `✅ ${wallet.address} already has sufficient USDC balance (${ethers.formatUnits(currentBalance, 6)})`,
        );
      }
    }

    // 6. Approve SwapCore to spend tokens for each wallet (if needed)
    console.log("\n6️⃣ Checking and approving SwapCore to spend tokens...");
    const approveAmount = 2n ** 256n - 1n;

    for (const wallet of wallets) {
      // Connect wallet to provider for transactions
      const connectedWallet = wallet.connect(ethers.provider);

      // Check current allowance
      const currentAllowance = await swapTokenContract.allowance(wallet.address, swapCoreAddress);
      const requiredAllowance = approveAmount;

      if (currentAllowance < requiredAllowance) {
        console.log(`Approving MaxUint256 allowance for SwapCore from ${wallet.address}`);
        await approveTokens(ethers, swapTokenContract, connectedWallet, swapCoreAddress, approveAmount);
      } else {
        console.log(`✅ ${wallet.address} already has sufficient allowance`);
      }
    }

    // 7. Buy swaps for each market using random wallets
    console.log("\n7️⃣ Buying swaps for each market...");
    let successfulSwaps = 0;
    let failedSwaps = 0;

    for (const marketId of marketIds) {
      // Select a random wallet for this market
      const randomIndex = Math.floor(Math.random() * wallets.length);
      const randomWallet = wallets[randomIndex];

      // Connect wallet to provider for transactions
      const connectedWallet = randomWallet.connect(ethers.provider);

      console.log(`Attempting swap for market ${marketId} using wallet ${randomWallet.address}`);

      try {
        // Randomize notional in whole-million lots between 1M and 10M (USDC units)
        const lotMin = 1; // 1 million
        const lotMax = 10; // 10 million
        const lots = Math.floor(Math.random() * (lotMax - lotMin + 1)) + lotMin;
        const notionalAmount = String(lots * 1_000_000);
        // Supply buyer collateral first (role = 1 for Buyer)
        const buyerCollateralToSupply = ethers.parseUnits("10000", 6); // 10,000 USDC
        console.log(
          `Supplying buyer collateral ${buyerCollateralToSupply} to market ${marketId} from ${randomWallet.address}`,
        );
        const supplyTx = await swapCoreContract.connect(connectedWallet).getFunction("supplyCollateral")(
          marketId,
          buyerCollateralToSupply,
          await connectedWallet.getAddress(),
          0,
        );
        await supplyTx.wait(1);
        console.log(`✅ Supplied buyer collateral to market ${marketId}`);

        await buySwap(ethers, swapCoreContract, connectedWallet, marketId, notionalAmount);
        successfulSwaps++;
        console.log(`✅ Successfully bought swap for market ${marketId}`);
      } catch (error: any) {
        failedSwaps++;
        console.log(`❌ Failed to buy swap for market ${marketId}: ${error.message}`);
      }
    }

    console.log("\n✅ Test trading completed!");
    console.log(`📊 Summary:`);
    console.log(`  - Generated ${wallets.length} deterministic wallets`);
    console.log(`  - Funded wallets with ${fundingAmount} ETH each`);
    console.log(`  - Minted ${mintAmount} USDC to each wallet`);
    console.log(`  - Approved ${approveAmount} USDC for SwapCore`);
    console.log(`  - Attempted swaps in ${marketIds.length} markets`);
    console.log(`  - Successful swaps: ${successfulSwaps}`);
    console.log(`  - Failed swaps: ${failedSwaps}`);
  } catch (error) {
    console.error("❌ Error in test trading:", error);
    throw error;
  }
}

// Define the hardhat task
task("testTrading", "Run test trading script").setAction(async (taskArgs, hre) => {
  await runTestTrading(hre);
});

// Run the script directly when executed
if ((require as any).main === module) {
  console.log("🚀 Running script directly...");
  const hre = (require as any)("hardhat");
  runTestTrading(hre)
    .then(() => {
      console.log("🎉 Script completed successfully!");
      process.exit(0);
    })
    .catch(error => {
      console.error("💥 Script failed:", error);
      process.exit(1);
    });
}

export { runTestTrading };
