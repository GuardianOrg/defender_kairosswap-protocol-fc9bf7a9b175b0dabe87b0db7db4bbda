import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { SwapCore } from "../typechain-types/contracts/SwapCore";

/**
 * Deploys test markets on any network
 * This script creates markets using network-specific oracles and configurations
 *
 * @param hre HardhatRuntimeEnvironment object.
 */

const deployBaseTestMarkets: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { get } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID:", chainId);
  console.log("🌐 Network:", hre.network.name);

  // Base-specific debugging
  if (chainId === 8453) {
    // Base mainnet
    console.log("🔍 Base network detected - using Base-specific settings");

    // Check if we're using the right RPC
    const networkConfig = hre.network.config;
    console.log("🔍 Network config:", {
      url: networkConfig.url ? "set" : "not set",
      chainId: networkConfig.chainId,
      accounts: networkConfig.accounts ? "configured" : "not configured",
    });
  }

  // Check network health
  console.log("🔍 Checking network health...");
  const blockNumber = await hre.ethers.provider.getBlockNumber();
  const block = await hre.ethers.provider.getBlock(blockNumber);
  const blockAge = Date.now() - block.timestamp * 1000;
  if (blockAge > 30000) {
    // 30 seconds
    console.log("⚠️ Network seems slow, consider waiting...");
  } else {
    console.log("✅ Network is responsive");
  }

  // Configure gas settings
  console.log("⛽ Configuring gas settings...");
  const feeData = await hre.ethers.provider.getFeeData();
  console.log(`⛽ Fee data:`, {
    gasPrice: feeData.gasPrice?.toString(),
    maxFeePerGas: feeData.maxFeePerGas?.toString(),
    maxPriorityFeePerGas: feeData.maxPriorityFeePerGas?.toString(),
  });

  // Use EIP-1559 for Base, legacy for others
  let gasConfig;
  if (feeData.maxFeePerGas && feeData.maxPriorityFeePerGas) {
    // EIP-1559 (Base, Ethereum)
    gasConfig = {
      maxFeePerGas: (feeData.maxFeePerGas * 120n) / 100n, // 20% buffer
      maxPriorityFeePerGas: (feeData.maxPriorityFeePerGas * 120n) / 100n,
    };
    console.log(
      `⛽ Using EIP-1559: maxFee=${hre.ethers.formatUnits(gasConfig.maxFeePerGas, "gwei")} gwei, priorityFee=${hre.ethers.formatUnits(gasConfig.maxPriorityFeePerGas, "gwei")} gwei`,
    );
  } else {
    // Legacy (other networks)
    const gasPrice = feeData.gasPrice || 1000000000n;
    const gasPriceWithBuffer = (gasPrice * 120n) / 100n;
    gasConfig = { gasPrice: gasPriceWithBuffer };
    console.log(`⛽ Using legacy: ${hre.ethers.formatUnits(gasPriceWithBuffer, "gwei")} gwei`);
  }

  // Retry logic for transactions
  const retryTransaction = async (txPromise: Promise<any>, maxRetries = 3, operation = "transaction") => {
    for (let i = 0; i < maxRetries; i++) {
      try {
        const tx = await txPromise;
        await tx.wait();
        return tx;
      } catch (error) {
        if (i === maxRetries - 1) {
          console.log(`❌ ${operation} failed after ${maxRetries} attempts: ${error.message}`);
          throw error;
        }
        console.log(`⚠️ ${operation} failed, retrying... (${i + 1}/${maxRetries})`);
        await new Promise(resolve => setTimeout(resolve, 2000)); // Wait 2 seconds
      }
    }
  };

  console.log("🔍 Chain ID:", chainId);

  const KUSD = await get("MockERC20");
  if (!KUSD) {
    throw new Error("MockERC20 not found");
  }
  const swapToken = KUSD.address;

  // Get the deployed SwapCore contract
  const SwapCore = await hre.ethers.getContract<SwapCore>("SwapCore", deployer);

  const allMarketIds = await SwapCore.getAllMarketIds();
  // Fund markets with LP collateral
  if (allMarketIds.length > 0) {
    console.log("💰 Funding markets with LP collateral...");

    // Get the token contract for approvals
    const tokenContract = await hre.ethers.getContractAt("MockERC20", swapToken);

    // Mint tokens for funding if needed
    console.log("💰 Minting tokens for LP funding...");
    const mintAmount = hre.ethers.parseUnits("10000000", 6); // 10M USDC
    await retryTransaction(tokenContract.mintOwner(deployer, mintAmount), 3, "Token minting");
    console.log("✅ Minted", hre.ethers.formatUnits(mintAmount, 6), "tokens for funding");

    // Approve SwapCore to spend tokens
    console.log("🔐 Approving SwapCore to spend tokens...");
    const approveAmount = hre.ethers.parseUnits("1000000000", 6); // Approve 1B USDC
    await retryTransaction(
      tokenContract.approve(SwapCore.target, approveAmount, {
        ...gasConfig,
        gasLimit: 100000n, // Explicit gas limit
      }),
      3,
      "Token approval",
    );
    console.log("✅ Approved SwapCore to spend tokens");

    // Fund each market with LP collateral
    for (let i = 0; i < allMarketIds.length; i++) {
      const marketId = allMarketIds[i];
      const marketInfo = await SwapCore.markets(marketId);
      const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

      // Add random liquidity between 9k and 10k USDC
      const liq = Math.random() * 1_000 + 9_000;
      const liquidity = Math.floor(liq).toString();
      const lpCollateralAmount = hre.ethers.parseUnits(liquidity, 6);

      console.log(`🏦 Funding Market ${i + 1} (ID: ${marketId}, ${rateTypeName}) with ${liquidity} USDC...`);

      // Debug: Check whitelist status
      try {
        const whitelistAddress = await SwapCore.whitelistAddress();
        const whitelist = await hre.ethers.getContractAt("Whitelist", whitelistAddress);
        const isLpWhitelisted = await whitelist.isWhitelisted(deployer, 0); // 0 = LP role
        const isLpWhitelistEnabled = await whitelist.lpWhitelistEnabled();
        console.log(`  🔍 LP Whitelist enabled: ${isLpWhitelistEnabled}, Deployer whitelisted: ${isLpWhitelisted}`);
      } catch (error) {
        console.log(`  ⚠️ Could not check whitelist: ${error.message}`);
      }

      // Debug: Check market status
      try {
        const marketInfo = await SwapCore.markets(marketId);
        console.log(`  🔍 Market exists: ${marketInfo.exists}, Paused: ${marketInfo.isPaused}`);
      } catch (error) {
        console.log(`  ⚠️ Could not check market status: ${error.message}`);
      }

      // Debug: Check token allowance and balance
      try {
        const allowance = await tokenContract.allowance(deployer, SwapCore.target);
        const balance = await tokenContract.balanceOf(deployer);
        console.log(
          `  🔍 Token allowance: ${hre.ethers.formatUnits(allowance, 6)}, Balance: ${hre.ethers.formatUnits(balance, 6)}`,
        );
      } catch (error) {
        console.log(`  ⚠️ Could not check token status: ${error.message}`);
      }

      // Try to estimate gas first
      try {
        const gasEstimate = await SwapCore.supplyCollateral.estimateGas(marketId, lpCollateralAmount, deployer, 0);
        console.log(`  🔍 Gas estimate: ${gasEstimate.toString()}`);

        // Use estimated gas + 20% buffer
        const gasLimit = (gasEstimate * 120n) / 100n;
        console.log(`  🔍 Using gas limit: ${gasLimit.toString()}`);

        await retryTransaction(
          SwapCore.supplyCollateral(marketId, lpCollateralAmount, deployer, 0, {
            ...gasConfig,
            gasLimit: gasLimit,
          }),
          3,
          `Market ${i + 1} funding`,
        );
      } catch (gasError) {
        console.log(`  ⚠️ Gas estimation failed: ${gasError.message}`);
        console.log(`  🔄 Trying with fixed gas limit...`);

        // Fallback to fixed gas limit
        await retryTransaction(
          SwapCore.supplyCollateral(marketId, lpCollateralAmount, deployer, 0, {
            ...gasConfig,
            gasLimit: 300000n, // Higher gas limit
          }),
          3,
          `Market ${i + 1} funding`,
        );
      }

      console.log(
        `  ✅ Added ${Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(Number(liquidity))} USDC LP collateral to Market ${i + 1}`,
      );

      // Add delay between transactions to avoid overwhelming the network
      if (i < allMarketIds.length - 1) {
        console.log("⏳ Waiting 1 second before next transaction...");
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }

    console.log("🎉 LP funding completed successfully!");
  }

  // Display market summary
  console.log("📋 Base Test Markets Summary:");
  for (let i = 0; i < allMarketIds.length; i++) {
    const marketId = allMarketIds[i];
    const marketInfo = await SwapCore.markets(marketId);
    const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

    // Get LP position for this market
    const deployerLpPosition = await SwapCore.getPosition(marketId, deployer);
    console.log(
      `  Market ${i + 1} (ID: ${marketId}): Rate Type = ${rateTypeName}, LP Collateral = ${hre.ethers.formatUnits(deployerLpPosition, 6)} USDC`,
    );
  }

  // Show total markets for reference
  console.log(`📊 Total markets on contract: ${allMarketIds.length}`);

  console.log("🎉 Test markets funded successfully!");
};

export default deployBaseTestMarkets;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags BaseTestMarkets
deployBaseTestMarkets.tags = ["FundAllMarkets"];

// Add dependencies to ensure required contracts are deployed first
// deployBaseTestMarkets.dependencies = ["SwapCore"];
