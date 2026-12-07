import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the PythUS10YR oracle contract
 * This oracle fetches US10YR rates from Pyth Network
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployPythOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Add a delay to ensure proper nonce management after OracleFactory
  console.log("⏳ Waiting 5 seconds for nonce synchronization...");
  await new Promise(resolve => setTimeout(resolve, 5000));

  console.log("🚀 Deploying PythUS10YR Oracle Wrapper...");
  console.log("Deployer:", deployer);

  // Pyth contract addresses for different networks
  const pythAddresses = {
    mainnet: "0x4305FB66699C3B2702D4d05CF36551390A4c69C6",
    sepolia: "0x26DD80569a8B23768A1d80869Ed7339e07595E85",
    // arbitrum: "0xff1a0f4744e8582DF1aE09D5611b887B6a12925C",
    base: "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a",

    localhost: "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a", // Use Sepolia address for local testing
    hardhat: "0x8250f4aF4B972684F7b336503E2D6dFeDeB1487a", // Use Sepolia address for hardhat testing
  };

  const currentNetwork = hre.network.name;
  const pythAddress = pythAddresses[currentNetwork as keyof typeof pythAddresses] || pythAddresses.sepolia;
  // US10YR price feed id
  const priceFeedId = "0x9c196541230ba421baa2a499214564312a46bb47fb6b61ef63db2f70d3ce34c1";

  const maxAge = 60 * 60 * 24 * 4; // 4 days, lambda will be set to 10 minutes
  const description = "US 10YR Treasury Rate";
  console.log(`🌐 Network: ${currentNetwork}`);
  console.log(`📡 Pyth Contract Address: ${pythAddress}`);
  console.log(`📡 Price Feed ID: ${priceFeedId}`);

  // Confidence gate settings — see PythAdapter.confDenominatorFloorWad natspec for the
  // full explanation of how to choose these.
  // maxConfRatioBps: 500 = reject a print when its conf (Pyth's ± uncertainty) exceeds
  // 5% of max(|rate|, confDenominatorFloorWad).
  const maxConfRatioBps = 500;
  // confDenominatorFloorWad: the rate level (percentage-wad, 1e16 = one percentage point)
  // below which the gate stops judging conf in proportion to the rate and instead allows a
  // fixed absolute band of maxConfRatioBps/10000 * floor — here 5% of 1pp = ±0.05
  // percentage points. Without it, a purely relative gate rejects every conf > 0 print
  // while the feed sits at/near 0%, stalling the market for the whole low-rate regime.
  const confDenominatorFloorWad = "10000000000000000"; // 1e16 = one percentage point (recommended default)

  // Saturating negative floor (percentage-wad) — see PythAdapter.minRateWad natspec. Required of
  // any adapter backing a SpotRate/SpotCompoundRate market so unbounded negative accrual can't pin
  // the rate index at MIN_INDEX and silently drop the floating leg below it. -10%/yr sits an order
  // of magnitude below the deepest negative long-bond yield ever printed, so it never binds in practice.
  const minRateWad = "-100000000000000000"; // -0.1e18 = -10%/yr

  // Deploy the PythUS10YR contract with a unique deployment name to avoid conflicts
  const pythOracle = await deploy("PythAdapter_US10YR", {
    contract: "PythAdapter",
    from: deployer,
    args: [pythAddress, priceFeedId, maxAge, description, maxConfRatioBps, confDenominatorFloorWad, minRateWad],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    // skipIfAlreadyDeployed: true,
  });

  console.log("✅ PythUS10YR Oracle deployed successfully!");
  console.log("Contract Address:", pythOracle.address);
  console.log("Contract Name: PythUS10YR");
  console.log("Network:", currentNetwork);

  // Log important contract details
  console.log("\n📋 Contract Details:");
  console.log("- Description: US 10YR Treasury Rate Oracle");
  console.log("- Pyth Contract:", pythAddress);
  console.log("- Price Feed ID: ", priceFeedId, "(US10YR)");
  console.log("- Decimals: 18");

  console.log("\n⚠️  Important Notes:");
  console.log("- This contract fetches US10YR rates from Pyth Network");
  console.log("- The contract uses getPriceUnsafe() for immediate price access");
  console.log("- For production, consider using getPriceNoOlderThan() with staleness checks");
  console.log("- Pyth prices are updated by off-chain price providers");

  console.log("\n🔗 Next Steps:");
  console.log("1. Verify the contract on the block explorer");
  console.log("2. Test the _getPrice() function");
  console.log("3. Integrate with your SwapCore contract if needed");
};

export default deployPythOracle;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags PythOracle
deployPythOracle.tags = ["PythOracle10YrTreasury"];
