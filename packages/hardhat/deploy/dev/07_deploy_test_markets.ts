import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { SwapCore } from "../../typechain-types/contracts/SwapCore";
import * as chains from "wagmi/chains";

const testNetworks = ["localhost", "hardhat", "sepolia"]; // Include Sepolia for testing
const testChainIds = [31337, 1337, 11155111]; // Include Sepolia chain ID

const sofrOracle = "0xDEB63f99cd5A28E8D5fd1eD53C70b42bd189f4c7"; // SOFR 24hr
const us30yrOracle = "0x76C63eCb07432A68b8E7bae9A9EAd64485353bDD"; //30YR 1wk

/**
 * Deploys test markets and funds them for testing purposes
 * This script only runs on test networks (localhost, hardhat, sepolia)
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployTestMarkets: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  // Only run on test networks
  if (!testNetworks.includes(hre.network.name) && !testChainIds.includes(Number(hre.network.config.chainId))) {
    console.log("⏭️ Skipping test markets deployment on production network");
    return;
  }

  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;
  const id = await hre.getChainId();
  const chainId = Number(id);
  console.log("🔍 Chain ID:", chainId);

  // Get the deployed SwapCore contract
  const SwapCore = await hre.ethers.getContract<SwapCore>("SwapCore", deployer);

  // Fee acceptance bounds for createMarket: accept exactly the live Admin fee config,
  // valid for 1 hour — stale calldata cannot pay a fee activated after this read.
  const adminForFeeBounds = await hre.ethers.getContractAt("Admin", (await get("Admin")).address);
  const expectedFeeToken = await adminForFeeBounds.CREATE_MARKET_FEE_TOKEN();
  const maxFeeAmount = await adminForFeeBounds.CREATE_MARKET_FEE_AMOUNT();
  const feeDeadline = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;

  // Get the deployed oracle addresses
  const referenceRateOracle = await get("ReferenceRate");

  const mockUSDC = await get("MockERC20");
  const swapToken = mockUSDC.address;
  // Get deployed MockERC20 (MockUSDC) address for local/test networks
  const leverageMultiplier = hre.ethers.parseUnits("0.95", 18); // 95% in WAD format (0.95 * 1e18)

  // Bucket geometry rules (Utils.validateMarketParams): E704 needs bucketInterval in
  // [1200s, swapTerm]; E729 needs bucketInterval * MAX_ACTIVE_WINDOWS(6) >= swapTerm (a DoS
  // ceiling on active windows); E705 needs numBuckets * bucketInterval >= swapTerm +
  // bucketInterval. The ceil(term/6) intervals + ceil(...)+1 bucket counts below satisfy all three.
  const swapTerm1d = 60 * 60 * 24; // 1 day
  const swapTerm3d = 60 * 60 * 24 * 3; // 3 days
  const swapTerm7d = 60 * 60 * 24 * 7; // 7 days

  const swapFormulas = await get("SwapFormulas");
  await deploy("MockOracle", {
    from: deployer,
    log: true,
    autoMine: true,
    proxy: false, // Don't use proxy, only deploy if contract changed
    libraries: {
      SwapFormulas: swapFormulas.address,
    },
  });

  const mockOracle = await get("MockOracle");
  // MockOracle implements IBaseRateOracle, so use it as baseSwapRateOracle
  const baseSwapRateOracle = mockOracle.address;
  // const ETH_USD_PRICE_ORACLE_ADDRESS_BASE = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";
  const ETH_USD_PRICE_ORACLE = {
    [chains.mainnet.id]: "0x5147eA642CAEF7BD9c1265AadcA78f997AbB9649",
    // no feed for sepolia
    [chains.sepolia.id]: mockOracle.address,
    [chains.base.id]: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70",
    [chains.arbitrum.id]: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612",
    [chains.optimism.id]: "0x13e3Ee699D1909E989722E753853AE30b17e08c5",
    [chains.polygon.id]: "0xF9680D99D6C9589e2a93a78A04A279e509205945",
    // Use mockOracle for local forking
    [1337]: mockOracle.address,
    [31337]: mockOracle.address,
  };

  console.log("🔍 Chain ID:", chainId);
  const ethUsdPriceOracleAddress =
    ETH_USD_PRICE_ORACLE[chainId.toString() as unknown as keyof typeof ETH_USD_PRICE_ORACLE];
  console.log("✅ MockOracle deployed at:", ethUsdPriceOracleAddress);

  // Optionally set initial price for the mock oracle
  const MockOracle = await hre.ethers.getContractAt("MockOracle", mockOracle.address);
  const initialPrice = hre.ethers.parseEther("3000"); // Set ETH price to $3000
  await MockOracle.setValue(initialPrice);
  console.log("📊 Mock oracle price set to:", hre.ethers.formatEther(initialPrice), "USD");

  // const baseSwapRateBps = 680; // 6.8%

  // const poolFeeBps = 10; // 0.1%
  // Kinked utilization fee model parameters
  const utilFeeSlopeWad = hre.ethers.parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
  const kinkUtilization = hre.ethers.parseUnits("0.9", 18); // 90% kink point
  const maxKinkFeeWad = hre.ethers.parseUnits("0.05", 18); // 5% max additional fee from quadratic portion
  const earlyExitFee = hre.ethers.parseUnits("0", 18); // 0% fee
  const liquidationIncentive = hre.ethers.parseUnits(".01", 18);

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

  try {
    // Track newly created markets in this deployment
    const newlyCreatedMarketIds: string[] = [];

    if (chainId === chains.sepolia.id || chainId === chains.hardhat.id || chainId === chains.localhost.id) {
      // Get Admin contract to check if market creation fee is configured
      const adminContract = await hre.ethers.getContractAt("Admin", (await get("Admin")).address);
      const feeAmount = await adminContract.CREATE_MARKET_FEE_AMOUNT();

      // If market creation fee is configured, mint and approve tokens for deployer
      if (feeAmount > 0) {
        const feeToken = await adminContract.CREATE_MARKET_FEE_TOKEN();
        console.log("💰 Market creation fee is configured");
        console.log("   Fee Token:", feeToken);
        console.log("   Fee Amount:", ethers.formatUnits(feeAmount, 6), "USDC");

        const feeTokenContract = await hre.ethers.getContractAt("MockERC20", feeToken);

        // Calculate total fee needed for all markets to be created
        // Each createMarket call creates 2 markets (fixed + floating), so 1 fee per call
        // Estimate: ~10 market creation calls in this script
        const totalFeesNeeded = feeAmount * BigInt(15); // Buffer for 15 calls

        // Mint fee tokens to deployer
        console.log("🏦 Minting fee tokens for market creation...");
        const mintFeeTx = await feeTokenContract.mintOwner(deployer, totalFeesNeeded);
        await mintFeeTx.wait();
        console.log("✅ Minted", ethers.formatUnits(totalFeesNeeded, 6), "USDC for fees");

        // Approve SwapCore to spend fee tokens
        const approveFeeTx = await feeTokenContract.approve(SwapCore.target, totalFeesNeeded);
        await approveFeeTx.wait();
        console.log("✅ Approved SwapCore to spend fee tokens");
      }

      // 4. Call createMarket after deploy (only on local/test if desired)
      console.log("🏗️ Creating both BUY_FIXED and BUY_FLOATING market using default ReferenceRate oracle...");
      // Calculate bucket params: interval = ceil(swapTerm / 6) (E729: interval * MAX_ACTIVE_WINDOWS >= term), plus one extra bucket
      // so coverage (numBuckets * bucketInterval) >= swapTerm + bucketInterval (Utils.validateMarketParams E705).
      const bucketInterval1d = Math.max(1200, Math.ceil(swapTerm1d / 6));
      const numBuckets1d = Math.ceil(swapTerm1d / bucketInterval1d) + 1;

      const txWETH = await SwapCore.createMarket(
        // ETH_USD_PRICE_ORACLE_ADDRESS_BASE,
        referenceRateOracle.address,
        baseSwapRateOracle, // fixedBaseSwapRateOracle
        baseSwapRateOracle, // floatingBaseSwapRateOracle

        swapToken,

        leverageMultiplier,
        swapTerm1d,
        utilFeeSlopeWad,
        kinkUtilization,
        maxKinkFeeWad,
        true, // earlyExitAllowed
        earlyExitFee,
        liquidationIncentive,
        numBuckets1d,
        bucketInterval1d,
        riskPremiumOracleAddress, // fixedRiskPremiumOracle - 0.1% risk premium
        riskPremiumOracleAddress, // floatingRiskPremiumOracle - 0.1% risk premium
        false, // lpWhitelistEnabled
        1, // minCollateral
        2, // rateConvention: SpotCompoundRate
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        expectedFeeToken, // expectedFeeToken (live Admin config, read above)
        maxFeeAmount, // maxFeeAmount
        feeDeadline, // deadline
      );
      await txWETH.wait();

      // Get the market ID that was just created
      const marketIdsAfterFirst = await SwapCore.getAllMarketIds();
      const firstMarketId = marketIdsAfterFirst[marketIdsAfterFirst.length - 2]; // Get the last (newest) market
      const secondMarketId = marketIdsAfterFirst[marketIdsAfterFirst.length - 1]; // Get the last (newest) market
      newlyCreatedMarketIds.push(firstMarketId, secondMarketId);
      console.log(
        "✅ Created both BUY_FIXED and BUY_FLOATING market using default ReferenceRate oracle! ID:",
        firstMarketId,
      );
      console.log("📊 Newly created markets in this deployment:", newlyCreatedMarketIds);
    }
    // ===== CREATE kETH AND kBTC MARKETS =====
    const additionalTokens = [
      { deployName: "MockERC20_kETH", symbol: "kETH", decimals: 18 },
      { deployName: "MockERC20_kBTC", symbol: "kBTC", decimals: 8 },
    ];

    for (const tkn of additionalTokens) {
      try {
        const tokenDeploy = await get(tkn.deployName);
        const tokenContract = await hre.ethers.getContractAt("MockERC20", tokenDeploy.address);

        console.log(`🏗️ Creating ${tkn.symbol} market (${tkn.decimals} decimals, 1-day term)...`);
        const bucketIntervalTkn = Math.max(1200, Math.ceil(swapTerm1d / 6));
        const numBucketsTkn = Math.ceil(swapTerm1d / bucketIntervalTkn) + 1;

        const tknMarketTx = await SwapCore.createMarket(
          referenceRateOracle.address,
          baseSwapRateOracle, // fixedBaseSwapRateOracle
          baseSwapRateOracle, // floatingBaseSwapRateOracle
          tokenDeploy.address,
          leverageMultiplier,
          swapTerm1d,
          utilFeeSlopeWad,
          kinkUtilization,
          maxKinkFeeWad,
          true, // earlyExitAllowed
          earlyExitFee,
          liquidationIncentive,
          numBucketsTkn,
          bucketIntervalTkn,
          riskPremiumOracleAddress,
          riskPremiumOracleAddress,
          false,
          0,
          2, // rateConvention: SpotCompoundRate
          0, // buyRateLimitWad
          false, // capEarlyExitGain
          expectedFeeToken, // expectedFeeToken (live Admin config, read above)
          maxFeeAmount, // maxFeeAmount
          feeDeadline, // deadline
        );
        await tknMarketTx.wait();

        const marketIdsAfterTkn = await SwapCore.getAllMarketIds();
        const tknFixedId = marketIdsAfterTkn[marketIdsAfterTkn.length - 2];
        const tknFloatingId = marketIdsAfterTkn[marketIdsAfterTkn.length - 1];
        newlyCreatedMarketIds.push(tknFixedId, tknFloatingId);

        console.log(`  ✅ Created ${tkn.symbol} BUY_FIXED market: ${tknFixedId}`);
        console.log(`  ✅ Created ${tkn.symbol} BUY_FLOATING market: ${tknFloatingId}`);

        // Fund the markets with LP collateral
        const mintAmount = hre.ethers.parseUnits("10000000", tkn.decimals);
        await tokenContract.mintOwner(deployer, mintAmount);
        const approveAmount = hre.ethers.parseUnits("1000000000", tkn.decimals);
        await tokenContract.approve(SwapCore.target, approveAmount);

        for (const mktId of [tknFixedId, tknFloatingId]) {
          const liq = Math.floor(Math.random() * 90_000 + 10_000);
          const lpAmount = hre.ethers.parseUnits(liq.toString(), tkn.decimals);
          await SwapCore.supplyCollateral(mktId, lpAmount, deployer, 0);
          console.log(`  ✅ Added ${liq.toLocaleString()} ${tkn.symbol} LP collateral`);
        }
      } catch (e: any) {
        console.log(
          `⚠️ Skipping ${tkn.symbol} market — ${e.shortMessage ?? e.message?.slice(0, 80) ?? "createMarket reverted"}`,
        );
      }
    }

    // ===== CREATE ADDITIONAL MARKETS FOR EACH POOL RATE ORACLE =====
    console.log("🏗️ Creating additional markets for each pool rate oracle...");

    // Get all deployed pool rate oracles
    const deployedOracles = [];

    // Try to get each oracle type - they may not all exist on every network
    try {
      const compoundOracle = await get("ReferenceRateCompound_compound_usdc_borrow_apr");
      deployedOracles.push({
        name: "ReferenceRateCompound",
        address: compoundOracle.address,
        description: "Compound USDC Borrow APR",
      });
    } catch {
      console.log("⚠️ ReferenceRateCompound not found, skipping...");
    }

    try {
      const aaveOracle = await get("ReferenceRateAave_aave_usdc_borrow_apr");
      deployedOracles.push({
        name: "ReferenceRateAave",
        address: aaveOracle.address,
        description: "AAVE USDC Borrow APR",
      });
    } catch {
      console.log("⚠️ ReferenceRateAave not found, skipping...");
    }

    if (chainId === chains.hardhat.id || chainId === chains.localhost.id) {
      try {
        const morphoOracle = await get("ReferenceRateMorpho_morpho_usdc_cbbtc_borrow_apr");
        deployedOracles.push({
          name: "ReferenceRateMorpho",
          address: morphoOracle.address,
          description: "MORPHO USDC/cbBTC Borrow APR",
        });
      } catch {
        console.log("⚠️ ReferenceRateMorpho cbBTC not found, skipping...");
      }

      try {
        const morphoOracle = await get("ReferenceRateMorpho_morpho_usdc_eth_borrow_apr");
        deployedOracles.push({
          name: "ReferenceRateMorpho",
          address: morphoOracle.address,
          description: "MORPHO USDC/ETH Borrow APR",
        });
      } catch {
        console.log("⚠️ ReferenceRateMorpho ETH not found, skipping...");
      }
    }
    console.log(`📊 Found ${deployedOracles.length} pool rate oracles to create markets for`);

    // Create 3-day markets for each oracle (BUY_FIXED and BUY_FLOATING)
    for (const oracle of deployedOracles) {
      console.log(`🏗️ Creating markets for ${oracle.name} (${oracle.description})...`);
      const referenceRateOracle = oracle.address;
      // Create BUY_FIXED market
      console.log(`    🏗️ Creating BUY_FIXED market using ${oracle.name} oracle...`);
      console.log("referenceRateOracle", referenceRateOracle);
      // Calculate bucket params for 3-day swap term
      const bucketInterval3d = Math.max(1200, Math.ceil(swapTerm3d / 6));
      const numBuckets3d = Math.ceil(swapTerm3d / bucketInterval3d) + 1;

      const fixedMarketTx = await SwapCore.createMarket(
        referenceRateOracle,
        // baseSwapRateOracle.address,
        baseSwapRateOracle, // fixedBaseSwapRateOracle
        baseSwapRateOracle, // floatingBaseSwapRateOracle
        swapToken,
        leverageMultiplier,
        swapTerm3d,
        utilFeeSlopeWad,
        kinkUtilization,
        maxKinkFeeWad,
        true, // earlyExitAllowed
        earlyExitFee,
        liquidationIncentive,
        numBuckets3d,
        bucketInterval3d,
        riskPremiumOracleAddress, // fixedRiskPremiumOracle - 0.1% risk premium
        riskPremiumOracleAddress, // floatingRiskPremiumOracle - 0.1% risk premium
        false, // lpWhitelistEnabled
        1, // minCollateral
        2, // rateConvention: SpotCompoundRate
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        expectedFeeToken, // expectedFeeToken (live Admin config, read above)
        maxFeeAmount, // maxFeeAmount
        feeDeadline, // deadline
      );
      await fixedMarketTx.wait();

      // Get the market ID that was just created
      const marketIdsAfterFixed = await SwapCore.getAllMarketIds();
      const fixedMarketId = marketIdsAfterFixed[marketIdsAfterFixed.length - 2];
      const floatingMarketId = marketIdsAfterFixed[marketIdsAfterFixed.length - 1];

      newlyCreatedMarketIds.push(fixedMarketId, floatingMarketId);
      console.log(`    ✅ Created BUY_FIXED market for ${oracle.name}: ${fixedMarketId}`);
      console.log(`    ✅ Created BUY_FLOATING market for ${oracle.name}: ${floatingMarketId}`);
    }

    // Create 7-day markets for each oracle (BUY_FIXED and BUY_FLOATING)
    for (const oracle of deployedOracles) {
      console.log(`🏗️ Creating markets for ${oracle.name} (${oracle.description})...`);
      const referenceRateOracle = oracle.address;
      // Create BUY_FIXED market
      console.log(`    🏗️ Creating BUY_FIXED market using ${oracle.name} oracle...`);
      console.log("referenceRateOracle", referenceRateOracle);
      // Calculate bucket params for 7-day swap term
      const bucketInterval7d = Math.max(1200, Math.ceil(swapTerm7d / 6));
      const numBuckets7d = Math.ceil(swapTerm7d / bucketInterval7d) + 1;

      const fixedMarketTx = await SwapCore.createMarket(
        referenceRateOracle,
        // baseSwapRateOracle.address,
        baseSwapRateOracle, // fixedBaseSwapRateOracle
        baseSwapRateOracle, // floatingBaseSwapRateOracle
        swapToken,
        leverageMultiplier,
        swapTerm7d,
        utilFeeSlopeWad,
        kinkUtilization,
        maxKinkFeeWad,
        true, // earlyExitAllowed
        earlyExitFee,
        liquidationIncentive,
        numBuckets7d,
        bucketInterval7d,
        riskPremiumOracleAddress, // fixedRiskPremiumOracle - 0.1% risk premium
        riskPremiumOracleAddress, // floatingRiskPremiumOracle - 0.1% risk premium
        false, // lpWhitelistEnabled
        1, // minCollateral
        2, // rateConvention: SpotCompoundRate
        0, // buyRateLimitWad
        false, // capEarlyExitGain
        expectedFeeToken, // expectedFeeToken (live Admin config, read above)
        maxFeeAmount, // maxFeeAmount
        feeDeadline, // deadline
      );
      await fixedMarketTx.wait();

      // Get the market ID that was just created
      const marketIdsAfterFixed = await SwapCore.getAllMarketIds();
      const fixedMarketId = marketIdsAfterFixed[marketIdsAfterFixed.length - 2];
      const floatingMarketId = marketIdsAfterFixed[marketIdsAfterFixed.length - 1];

      newlyCreatedMarketIds.push(fixedMarketId, floatingMarketId);
      console.log(`    ✅ Created BUY_FIXED market for ${oracle.name}: ${fixedMarketId}`);
      console.log(`    ✅ Created BUY_FLOATING market for ${oracle.name}: ${floatingMarketId}`);
    }

    // ===== CREATE SOFR AND US30YR MARKETS FOR SEPOLIA =====
    if (chainId === chains.sepolia.id) {
      console.log("🏗️ Creating SOFR and US30yr markets for Sepolia...");

      // SOFR market - 1 day term
      const sofrSwapTerm = 60 * 60 * 24; // 24 hours (1 day)
      // Calculate bucket params for SOFR: 8 buckets, interval = ceil(swapTerm / 6)
      const sofrBucketInterval = Math.max(1200, Math.ceil(sofrSwapTerm / 6));
      const sofrNumBuckets = Math.ceil(sofrSwapTerm / sofrBucketInterval) + 1;

      try {
        console.log("🏗️ Creating SOFR market (1 day term)...");
        const sofrMarketTx = await SwapCore.createMarket(
          sofrOracle,
          // baseSwapRateOracle,
          sofrOracle, // fixedBaseSwapRateOracle
          sofrOracle, // floatingBaseSwapRateOracle
          swapToken,
          leverageMultiplier,
          sofrSwapTerm,
          utilFeeSlopeWad,
          kinkUtilization,
          maxKinkFeeWad,
          true, // earlyExitAllowed
          earlyExitFee,
          liquidationIncentive,
          sofrNumBuckets,
          sofrBucketInterval,
          riskPremiumOracleAddress, // fixedRiskPremiumOracle - 0.1% risk premium
          riskPremiumOracleAddress, // floatingRiskPremiumOracle - 0.1% risk premium
          false, // lpWhitelistEnabled
          1, // minCollateral
          1, // rateConvention: SpotRate
          0, // buyRateLimitWad
          false, // capEarlyExitGain
          expectedFeeToken, // expectedFeeToken (live Admin config, read above)
          maxFeeAmount, // maxFeeAmount
          feeDeadline, // deadline
        );
        await sofrMarketTx.wait();

        // Get the SOFR market IDs that were just created
        const marketIdsAfterSofr = await SwapCore.getAllMarketIds();
        const sofrFixedMarketId = marketIdsAfterSofr[marketIdsAfterSofr.length - 2];
        const sofrFloatingMarketId = marketIdsAfterSofr[marketIdsAfterSofr.length - 1];
        newlyCreatedMarketIds.push(sofrFixedMarketId, sofrFloatingMarketId);
        console.log(`✅ Created SOFR BUY_FIXED market: ${sofrFixedMarketId}`);
        console.log(`✅ Created SOFR BUY_FLOATING market: ${sofrFloatingMarketId}`);
      } catch (e: any) {
        console.log(
          `⚠️ Skipping SOFR market — ${e.shortMessage ?? e.message?.slice(0, 80) ?? "createMarket reverted"}`,
        );
      }

      // US30yr market - 1 week term
      const us30yrSwapTerm = 60 * 60 * 24 * 7; // 7 days (1 week)
      // Calculate bucket params for US30yr: 8 buckets, interval = ceil(swapTerm / 6)
      const us30yrBucketInterval = Math.max(1200, Math.ceil(us30yrSwapTerm / 6));
      const us30yrNumBuckets = Math.ceil(us30yrSwapTerm / us30yrBucketInterval) + 1;

      try {
        console.log("🏗️ Creating US30yr market (1 week term)...");
        const us30yrMarketTx = await SwapCore.createMarket(
          us30yrOracle,
          // baseSwapRateOracle,
          us30yrOracle, // fixedBaseSwapRateOracle
          us30yrOracle, // floatingBaseSwapRateOracle
          swapToken,
          leverageMultiplier,
          us30yrSwapTerm,
          utilFeeSlopeWad,
          kinkUtilization,
          maxKinkFeeWad,
          true, // earlyExitAllowed
          earlyExitFee,
          liquidationIncentive,
          us30yrNumBuckets,
          us30yrBucketInterval,
          riskPremiumOracleAddress, // fixedRiskPremiumOracle - 0.1% risk premium
          riskPremiumOracleAddress, // floatingRiskPremiumOracle - 0.1% risk premium
          false, // lpWhitelistEnabled
          1, // minCollateral
          1, // rateConvention: SpotRate
          0, // buyRateLimitWad
          false, // capEarlyExitGain
          expectedFeeToken, // expectedFeeToken (live Admin config, read above)
          maxFeeAmount, // maxFeeAmount
          feeDeadline, // deadline
        );
        await us30yrMarketTx.wait();

        // Get the US30yr market IDs that were just created
        const marketIdsAfterUs30yr = await SwapCore.getAllMarketIds();
        const us30yrFixedMarketId = marketIdsAfterUs30yr[marketIdsAfterUs30yr.length - 2];
        const us30yrFloatingMarketId = marketIdsAfterUs30yr[marketIdsAfterUs30yr.length - 1];
        newlyCreatedMarketIds.push(us30yrFixedMarketId, us30yrFloatingMarketId);
        console.log(`✅ Created US30yr BUY_FIXED market: ${us30yrFixedMarketId}`);
        console.log(`✅ Created US30yr BUY_FLOATING market: ${us30yrFloatingMarketId}`);
      } catch (e: any) {
        console.log(
          `⚠️ Skipping US30yr market — ${e.shortMessage ?? e.message?.slice(0, 80) ?? "createMarket reverted"}`,
        );
      }
    }

    console.log(`📊 Total markets created in this deployment: ${newlyCreatedMarketIds.length}`);

    // Display oracle usage summary
    console.log("🔍 Oracle Usage Summary:");
    for (const oracle of deployedOracles) {
      console.log(`  📊 ${oracle.name}: Used for 2 markets (BUY_FIXED + BUY_FLOATING)`);
    }

    if (chainId === chains.sepolia.id) {
      console.log(`  📊 SOFR Oracle: Used for 2 markets (BUY_FIXED + BUY_FLOATING) - 1 day term`);
      console.log(`  📊 US30yr Oracle: Used for 2 markets (BUY_FIXED + BUY_FLOATING) - 1 week term`);
    }

    // ===== TESTING SECTION =====
    // Run testing on local networks and Sepolia (for SOFR and US30yr markets)
    if (
      testNetworks.includes(hre.network.name) ||
      testChainIds.includes(Number(hre.network.config.chainId)) ||
      chainId === chains.sepolia.id
    ) {
      console.log("🧪 Starting testing with two hardhat wallets...");

      // For testing, we'll use the deployer account for all transactions
      // In a real scenario, you'd want to use different accounts
      console.log("🔑 Using deployer account for all testing transactions:", deployer);

      // Always use MockUSDC for funding
      const tokenContract = await hre.ethers.getContractAt("MockERC20", mockUSDC.address);

      // Step 1: Mint some MockUSDC tokens for testing
      console.log("💰 Minting MockUSDC tokens for testing...");
      const mintAmount = hre.ethers.parseUnits("10000000", 6); // 10M USDC (6 decimals)
      await tokenContract.mintOwner(deployer, mintAmount);
      console.log("✅ Minted", hre.ethers.formatUnits(mintAmount, 6), "MockUSDC");

      // Only fund the newly created markets
      console.log("📊 Funding only newly created markets:", newlyCreatedMarketIds.length);

      // Step 2: Deployer approves SwapCore to spend tokens
      console.log("🔐 Approving SwapCore to spend tokens...");
      const approveAmount = hre.ethers.parseUnits("1000000000", 6); // Approve 1B USDC
      const approveTx1 = await tokenContract.approve(SwapCore.target, approveAmount);
      await approveTx1.wait();
      console.log("✅ Deployer approved SwapCore to spend tokens");

      console.log(`📊 About to fund ${newlyCreatedMarketIds.length} markets:`, newlyCreatedMarketIds);

      // Step 3: Fund ONLY the newly created markets with LP collateral and buyer collateral
      for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
        const marketId = newlyCreatedMarketIds[i];
        console.log(`🏦 Starting to fund Market ${i + 1} (ID: ${marketId})...`);

        const marketInfo = await SwapCore.markets(marketId);
        const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

        console.log(`🏦 Funding Market ${i + 1} (ID: ${marketId}, Rate Type: ${rateTypeName})...`);

        // add random liquidity between 10k and 100k USDC
        const liq = Math.random() * 100_000 + 10_000;
        const liquidity = Math.floor(liq > 100_000 ? 100_000 : liq).toString();

        // Add LP collateral to this market
        const lpCollateralAmount = hre.ethers.parseUnits(liquidity, 6); // 100k USDC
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

        // Add buyer collateral to this market
        // const buyerCollateralAmount = hre.ethers.parseUnits("10000", 6); // 10k USDC
        // const buyerRole = 1; // Buyer role from Types.MarketRole
        // const buyerTx = await SwapCore.supplyCollateral(marketId, buyerRole, buyerCollateralAmount);
        // await buyerTx.wait();
        // console.log(`  ✅ Added 10,000 USDC buyer collateral to Market ${i + 1}`);
      }

      // Step 4: Verify positions in the newly created markets
      console.log("🔍 Verifying positions in newly created markets...");
      for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
        const marketId = newlyCreatedMarketIds[i];
        const marketInfo = await SwapCore.markets(marketId);
        const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

        console.log(`📊 Market ${i + 1} (ID: ${marketId}, Rate Type: ${rateTypeName}):`);

        const deployerLpPosition = await SwapCore.getLpPosition(marketId, deployer);

        console.log(`  LP Position: ${hre.ethers.formatUnits(deployerLpPosition.shares, 6)} shares`);
      }

      // Step 6: Check token balance
      const deployerTokenBalance = await tokenContract.balanceOf(deployer);
      console.log("💰 Deployer token balance:", hre.ethers.formatUnits(deployerTokenBalance, 6), "USDC");

      // Step 7: Display market information
      console.log("📋 Newly Created Markets Summary:");
      for (let i = 0; i < newlyCreatedMarketIds.length; i++) {
        const marketId = newlyCreatedMarketIds[i];
        const marketInfo = await SwapCore.markets(marketId);
        const rateTypeName = marketInfo.rateType === 0n ? "BUY_FIXED" : "BUY_FLOATING";

        // Try to identify which oracle this market is using
        let oracleName = "Unknown";
        const referenceRateOracleAddress = marketInfo[2].toLowerCase();

        // Check deployed oracles first
        for (const oracle of deployedOracles) {
          if (oracle.address.toLowerCase() === referenceRateOracleAddress) {
            oracleName = oracle.name;
            break;
          }
        }

        // Check SOFR and US30yr oracles
        if (oracleName === "Unknown") {
          if (referenceRateOracleAddress === sofrOracle.toLowerCase()) {
            oracleName = "SOFR";
          } else if (referenceRateOracleAddress === us30yrOracle.toLowerCase()) {
            oracleName = "US30yr";
          }
        }

        console.log(`  Market ${i + 1} (ID: ${marketId}): Rate Type = ${rateTypeName}, Oracle = ${oracleName}`);
      }

      // Also show total markets for reference
      const allMarketIds = await SwapCore.getAllMarketIds();
      console.log(`📊 Total markets on contract: ${allMarketIds.length}`);

      console.log("🎉 Testing completed successfully!");
    } // Close the if statement for local networks

    // ===== UPDATE TWAR ORACLES TO PREVENT STALENESS =====
    // Sepolia uses ReferenceRate mocks (never stale), so only update on Base
    if (chainId === chains.base.id) {
      console.log("🔄 Updating TWAR oracles to prevent staleness...");
      const twarNames = [
        "TWAPOracle_compound_twar_oracle",
        "TWAPOracle_aave_twar_oracle",
        "TWAPOracle_morpho_cbbtc_twar_oracle",
        "TWAPOracle_morpho_eth_twar_oracle",
      ];
      for (const name of twarNames) {
        try {
          const twarDeploy = await get(name);
          const twarOracle = await hre.ethers.getContractAt("TWAPOracle", twarDeploy.address);
          const tx = await twarOracle.updateTWAPRate();
          await tx.wait();
          console.log(`  ✅ Updated ${name}`);
        } catch (e: any) {
          console.log(`  ⏭️  ${name} — skipped (${e.message?.slice(0, 60)})`);
        }
      }
    }
  } catch (error: any) {
    console.log("❌:", error?.message || "Unknown error");
  }
  console.log("✅ Deployed test markets");
};

export default deployTestMarkets;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags TestMarkets
deployTestMarkets.tags = ["TestMarkets"];

// Add dependency to ensure SwapCore and Admin are deployed first
deployTestMarkets.dependencies = ["SwapCore", "Oracles", "MockUSDC", "MockTokens"];
