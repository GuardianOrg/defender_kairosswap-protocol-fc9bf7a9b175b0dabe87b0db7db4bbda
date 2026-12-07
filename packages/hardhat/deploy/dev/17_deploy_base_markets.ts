import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import * as chains from "wagmi/chains";

/**
 * Deploys test markets on any network
 * This script creates markets using network-specific oracles and configurations
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployBaseUSDCNewMarkets: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { get } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID:", chainId);
  console.log("🌐 Network:", hre.network.name);
  let mockOracle;
  try {
    mockOracle = await get("MockOracle");
  } catch {
    // MockOracle not available on this network
    mockOracle = null;
  }
  const oracleZero = "0x0000000000000000000000000000000000000000";

  // Deploy StaticRiskPremiumOracle with 0.1% risk premium
  const riskPremiumValue = hre.ethers.parseUnits("0.001", 18); // 0.1% in WAD
  const StaticRiskPremiumOracle = await hre.ethers.deployContract("StaticRiskPremiumOracle", [
    riskPremiumValue,
    18,
    "Static 0.1% Risk Premium",
  ]);
  await StaticRiskPremiumOracle.waitForDeployment();
  const riskPremiumOracleAddress = await StaticRiskPremiumOracle.getAddress();
  console.log("✅ StaticRiskPremiumOracle deployed at:", riskPremiumOracleAddress);
  // const ETH_USD_PRICE_ORACLE_ADDRESS_BASE = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";
  const ETH_USD_PRICE_ORACLE = {
    [chains.mainnet.id]: "0x5147eA642CAEF7BD9c1265AadcA78f997AbB9649",
    // no feed for sepolia
    [chains.sepolia.id]: mockOracle?.address || oracleZero,
    [chains.base.id]: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",
    [chains.arbitrum.id]: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612",
    [chains.optimism.id]: "0x13e3Ee699D1909E989722E753853AE30b17e08c5",
    [chains.polygon.id]: "0xF9680D99D6C9589e2a93a78A04A279e509205945",
    // Use mockOracle for local forking
    [1337]: mockOracle?.address || oracleZero,
    [31337]: mockOracle?.address || oracleZero,
  };

  // See https://developers.circle.com/stablecoins/docs/usdc-on-testing-networks
  const USDCContract: { [key: number]: `0x${string}` } = {
    [chains.mainnet.id]: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    [chains.base.id]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    [chains.arbitrum.id]: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    [chains.sepolia.id]: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238",
    [chains.optimism.id]: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    [chains.polygon.id]: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
    // aave: 0x94a9D9AC8a22534E3FaCa9F4e7F2E2cf85d5E4C8
  };

  console.log("🔍 Chain ID:", chainId);
  const ethUsdPriceOracleAddress =
    ETH_USD_PRICE_ORACLE[chainId.toString() as unknown as keyof typeof ETH_USD_PRICE_ORACLE];
  console.log("✅ MockOracle deployed at:", ethUsdPriceOracleAddress);

  // On Sepolia, use MockERC20 (mintable) instead of Circle USDC so we can fund LP
  let swapToken: string;
  if (chainId === chains.sepolia.id) {
    const mockUSDC = await get("MockERC20");
    swapToken = mockUSDC.address;
    console.log("✅ Using MockERC20 as swap token for Sepolia:", swapToken);
  } else {
    swapToken = USDCContract[chainId];
  }

  const leverageMultiplier = hre.ethers.parseUnits("0.95", 18); // 95% in WAD format (0.95 * 1e18)
  const liquidationIncentive = hre.ethers.parseUnits("0", 18);

  const sharedMarketParams = {
    ethUsdPriceOracleAddress,
    // impliedBaseRateOracleZero: oracleZero,
    swapToken,
    leverageMultiplier,
    liquidationIncentive,
  };

  // Kinked utilization fee model parameters
  const utilFeeSlopeWad = hre.ethers.parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
  const kinkUtilization = hre.ethers.parseUnits("0.9", 18); // 90% kink point
  const maxKinkFeeWad = hre.ethers.parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
  const earlyExitFee = hre.ethers.parseUnits("0.5", 18); // 50% fee

  // Get oracle addresses from deployed contracts
  let AAVE_ORACLE, COMPOUND_ORACLE, MORPHO_ORACLE, HYPERBTC_ORACLE;

  try {
    const aaveOracle = await get("ReferenceRateAave_aave_usdc_borrow_apr");
    AAVE_ORACLE = aaveOracle.address;
    console.log("✅ AAVE Oracle:", AAVE_ORACLE);
  } catch {
    console.log("⚠️ AAVE Oracle not found");
  }

  try {
    const morphoOracle = await get("ReferenceRateMorpho_morpho_usdc_cbbtc_borrow_apr");
    MORPHO_ORACLE = morphoOracle.address;
    console.log("✅ MORPHO Oracle:", MORPHO_ORACLE);
  } catch {
    console.log("⚠️ MORPHO Oracle not found");
  }

  try {
    const compoundOracle = await get("ReferenceRateCompound_compound_usdc_borrow_apr");
    COMPOUND_ORACLE = compoundOracle.address;
    console.log("✅ COMPOUND Oracle:", COMPOUND_ORACLE);
  } catch {
    console.log("⚠️ COMPOUND Oracle not found");
  }

  try {
    const hyperBtcOracle = await get("KairosOracle_HyperBTC");
    HYPERBTC_ORACLE = hyperBtcOracle.address;
    console.log("✅ HYPERBTC Oracle:", HYPERBTC_ORACLE);
  } catch {
    console.log("⚠️ HYPERBTC Oracle not found");
  }

  let AAVE_TWAR, COMPOUND_TWAR, MORPHO_TWAR, HYPERBTC_TWAR;
  try {
    const aaveOracle = await get("TWAPOracle_aave_twar_oracle");
    AAVE_TWAR = aaveOracle.address;
    console.log("✅ AAVE TWAR:", AAVE_TWAR);
  } catch {
    console.log("⚠️ AAVE TWAR not found");
  }

  try {
    const morphoOracle = await get("TWAPOracle_morpho_cbbtc_twar_oracle");
    MORPHO_TWAR = morphoOracle.address;
    console.log("✅ MORPHO TWAR:", MORPHO_TWAR);
  } catch {
    console.log("⚠️ MORPHO TWAR not found");
  }

  try {
    const compoundOracle = await get("TWAPOracle_compound_twar_oracle");
    COMPOUND_TWAR = compoundOracle.address;
    console.log("✅ COMPOUND TWAR:", COMPOUND_TWAR);
  } catch {
    console.log("⚠️ COMPOUND TWAR not found");
  }

  try {
    const hyperBtcOracle = await get("KairosOracle_HyperBTC_TWAR");
    HYPERBTC_TWAR = hyperBtcOracle.address;
    console.log("✅ HYPERBTC TWAR:", HYPERBTC_TWAR);
  } catch {
    console.log("⚠️ HYPERBTC Oracle not found");
  }

  // Build markets array with available oracles
  const markets: Array<{
    referenceRateOracle: string;
    name: string;
    ethUsdPriceOracleAddress: string;
    baseRateOracle: string;
    swapToken: string;
    leverageMultiplier: bigint;
    utilFeeSlopeWad: bigint;
    kinkUtilization: bigint;
    maxKinkFeeWad: bigint;
    earlyExitFee: bigint;
    minTerm?: number;
    liquidationIncentive: bigint;
    rateConvention: number;
  }> = [];

  // if (SOFR_ORACLE) {
  //   markets.push({
  //     referenceRateOracle: SOFR_ORACLE,
  //     name: "SOFR",
  //     ...sharedMarketParams,
  //     minTerm: 60 * 60 * 24, // 1 day
  //   });
  // }

  // if (US10YR_ORACLE) {
  //   markets.push({
  //     referenceRateOracle: US10YR_ORACLE,
  //     name: "US10YR",
  //     ...sharedMarketParams,
  //   });
  // }

  // if (US30YR_MORTGAGE_ORACLE) {
  //   markets.push({
  //     referenceRateOracle: US30YR_MORTGAGE_ORACLE,
  //     name: "US30YR_MORTGAGE",
  //     ...sharedMarketParams,
  //     minTerm: 60 * 60 * 24, // 1 day
  //   });
  // }

  if (AAVE_ORACLE && AAVE_TWAR) {
    markets.push({
      ...sharedMarketParams,
      referenceRateOracle: AAVE_ORACLE,
      baseRateOracle: AAVE_TWAR,
      utilFeeSlopeWad,
      kinkUtilization,
      maxKinkFeeWad,
      earlyExitFee, // 50% early exit fee
      name: "AAVE",
      rateConvention: 2, // SpotCompoundRate
    });
  }

  // if (MORPHO_ORACLE && MORPHO_TWAR) {
  //   markets.push({
  //     referenceRateOracle: MORPHO_ORACLE,
  //     baseRateOracle: MORPHO_TWAR,
  //     name: "MORPHO",
  //     ...sharedMarketParams,
  //   });
  // }

  if (COMPOUND_ORACLE && COMPOUND_TWAR) {
    markets.push({
      ...sharedMarketParams,
      referenceRateOracle: COMPOUND_ORACLE,
      baseRateOracle: COMPOUND_TWAR,
      utilFeeSlopeWad,
      kinkUtilization,
      maxKinkFeeWad,
      earlyExitFee, // 50% early exit fee
      name: "COMPOUND",
      rateConvention: 2, // SpotCompoundRate
    });
  }

  // if (ETHENA_ORACLE) {
  //   markets.push({
  //     referenceRateOracle: ETHENA_ORACLE,
  //     name: "ETHENA",
  //     ...sharedMarketParams,
  //   });
  // }

  // if (HYPERBTC_ORACLE && HYPERBTC_TWAR) {
  //   markets.push({
  //     referenceRateOracle: HYPERBTC_ORACLE,
  //     baseRateOracle: HYPERBTC_TWAR,
  //     name: "HYPERBTC",
  //     ...sharedMarketParams,
  //   });
  // }

  // const goneInSixtySeconds = chainId === chains.sepolia.id ? [60, 60, 60, 60, 60, 60, 60, 60, 60, 60] : [];
  const swapTerms = [
    // ...goneInSixtySeconds,
    // 60 * 60, // 1 hour
    // 60 * 60 * 12, // 12 hours
    // 60 * 60 * 24, // 24 hours
    60 * 60 * 24 * 7, // 7 days
  ];

  console.log(`📊 Found ${markets.length} oracles to create markets for`);

  // Get the deployed SwapCore contract
  const SwapCore = await hre.ethers.getContract<SwapCore>("SwapCore", deployer);

  // Fee acceptance bounds for createMarket: accept exactly the live Admin fee config,
  // valid for 1 hour — stale calldata cannot pay a fee activated after this read.
  const adminForFeeBounds = await hre.ethers.getContractAt("Admin", (await get("Admin")).address);
  const expectedFeeToken = await adminForFeeBounds.CREATE_MARKET_FEE_TOKEN();
  const maxFeeAmount = await adminForFeeBounds.CREATE_MARKET_FEE_AMOUNT();
  const feeDeadline = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;

  // Track newly created markets
  const newlyCreatedMarketIds: string[] = [];

  // Create markets for each oracle and term combination
  for (const market of markets) {
    console.log(`🏗️ Creating markets for ${market.name} oracle...`);

    // Test oracle before creating markets
    try {
      const oracleContract = await hre.ethers.getContractAt("IRateOracle", market.referenceRateOracle);
      const [rate, isValid] = await oracleContract.getRate();
      console.log(`  📊 Oracle rate: ${hre.ethers.formatEther(rate)}, valid: ${isValid}`);

      if (rate <= 0 || !isValid) {
        console.log(`  ⚠️ Skipping ${market.name} - oracle rate is invalid (rate: ${rate}, valid: ${isValid})`);
        continue;
      }
    } catch (error) {
      console.log(`  ⚠️ Skipping ${market.name} - oracle test failed: ${error.message}`);
      continue;
    }

    for (const swapTerm of swapTerms) {
      // Skip if swapTerm is less than minTerm
      if (market?.minTerm && swapTerm < market?.minTerm) {
        const termHours = swapTerm / (60 * 60);
        const minTermHours = market?.minTerm / (60 * 60);
        console.log(`  ⏭️ Skipping ${market.name} market (${termHours}h term) - minimum term is ${minTermHours}h`);
        continue;
      }

      const termHours = swapTerm / (60 * 60);
      console.log(`  🏗️ Creating ${market.name} market (${termHours}h term)...`);

      try {
        // Calculate bucket params: interval = ceil(swapTerm / 6) (E729: interval * MAX_ACTIVE_WINDOWS >= term), plus one extra bucket
        // so coverage (numBuckets * bucketInterval) >= swapTerm + bucketInterval (Utils.validateMarketParams E705).
        const bucketInterval = Math.max(1200, Math.ceil(swapTerm / 6));
        const numBuckets = Math.ceil(swapTerm / bucketInterval) + 1;

        const marketTx = await SwapCore.createMarket(
          market.referenceRateOracle,
          market.baseRateOracle, // fixedBaseSwapRateOracle
          market.baseRateOracle, // floatingBaseSwapRateOracle
          market.swapToken,
          market.leverageMultiplier,
          swapTerm,
          market.utilFeeSlopeWad,
          market.kinkUtilization,
          market.maxKinkFeeWad,
          true, // earlyExitAllowed
          market.earlyExitFee,
          market.liquidationIncentive,
          numBuckets,
          bucketInterval,
          riskPremiumOracleAddress, // fixedRiskPremiumOracle - 0.1% risk premium
          riskPremiumOracleAddress, // floatingRiskPremiumOracle - 0.1% risk premium
          false, // lpWhitelistEnabled
          1, // minCollateral
          market.rateConvention, // rateConvention
          0, // buyRateLimitWad
          false, // capEarlyExitGain
          expectedFeeToken, // expectedFeeToken (live Admin config, read above)
          maxFeeAmount, // maxFeeAmount
          feeDeadline, // deadline
        );
        await marketTx.wait();

        // Get the market IDs that were just created
        const marketIdsAfter = await SwapCore.getAllMarketIds();
        const fixedMarketId = marketIdsAfter[marketIdsAfter.length - 2];
        const floatingMarketId = marketIdsAfter[marketIdsAfter.length - 1];
        newlyCreatedMarketIds.push(fixedMarketId, floatingMarketId);
        console.log(`    ✅ Created ${market.name} ${termHours}h markets: ${fixedMarketId}, ${floatingMarketId}`);
      } catch (error) {
        console.log(`    ❌ Failed to create ${market.name} ${termHours}h market: ${error.message}`);
        // Continue with next term instead of failing completely
      }
    }
  }

  console.log(`📊 Total markets created in this deployment: ${newlyCreatedMarketIds.length}`);

  // Fund markets with LP collateral on Sepolia (uses MockERC20 which is mintable)
  if (chainId === chains.sepolia.id && newlyCreatedMarketIds.length > 0) {
    console.log("💰 Funding Sepolia markets with LP collateral...");

    const tokenContract = await hre.ethers.getContractAt("MockERC20", swapToken);

    // Mint tokens for funding
    const mintAmount = hre.ethers.parseUnits("10000000", 6); // 10M USDC
    await tokenContract.mintOwner(deployer, mintAmount);
    console.log("✅ Minted", hre.ethers.formatUnits(mintAmount, 6), "MockUSDC for LP funding");

    // Approve SwapCore to spend tokens
    const approveAmount = hre.ethers.parseUnits("1000000000", 6);
    const approveTx = await tokenContract.approve(SwapCore.target, approveAmount);
    await approveTx.wait();
    console.log("✅ Approved SwapCore to spend tokens");

    // Fund each market with LP collateral
    for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
      const marketId = newlyCreatedMarketIds[i];
      const marketInfo = await SwapCore.markets(marketId);
      const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

      // Add random liquidity between 10k and 100k USDC
      const liq = Math.random() * 100_000 + 10_000;
      const liquidity = Math.floor(liq > 100_000 ? 100_000 : liq).toString();
      const lpCollateralAmount = hre.ethers.parseUnits(liquidity, 6);

      console.log(`🏦 Funding Market ${i + 1} (ID: ${marketId}, ${rateTypeName}) with ${liquidity} USDC...`);

      const lpTx = await SwapCore.supplyCollateral(marketId, lpCollateralAmount, deployer, 0);
      await lpTx.wait();

      console.log(
        `  ✅ Added ${Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(Number(liquidity))} USDC LP collateral to Market ${i + 1}`,
      );
    }

    console.log("🎉 LP funding completed successfully!");
  }

  // Display market summary
  console.log("📋 Base Test Markets Summary:");
  for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
    const marketId = newlyCreatedMarketIds[i];
    const marketInfo = await SwapCore.markets(marketId);
    const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

    // Get LP position for this market
    const deployerLpPosition = await SwapCore.getLpPosition(marketId, deployer);
    console.log(
      `  Market ${i + 1} (ID: ${marketId}): Rate Type = ${rateTypeName}, LP Shares = ${hre.ethers.formatUnits(deployerLpPosition.shares, 6)}`,
    );
  }

  // Show total markets for reference
  const allMarketIds = await SwapCore.getAllMarketIds();
  console.log(`📊 Total markets on contract: ${allMarketIds.length}`);

  console.log("🎉 Test markets deployment completed successfully!");
};

export default deployBaseUSDCNewMarkets;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags BaseTestMarkets
deployBaseUSDCNewMarkets.tags = ["BaseUSDCNew"];

// Add dependencies to ensure required contracts are deployed first
deployBaseUSDCNewMarkets.dependencies = ["SwapCore"];
