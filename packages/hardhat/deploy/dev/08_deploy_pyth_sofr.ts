import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the PythSOFR oracle contract
 * This oracle fetches SOFR rates from Pyth Network
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployPythOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Add a delay to ensure proper nonce management after OracleFactory
  console.log("⏳ Waiting 5 seconds for nonce synchronization...");
  await new Promise(resolve => setTimeout(resolve, 5000));

  console.log("🚀 Deploying PythSOFR Oracle Wrapper...");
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
  // SOFR price feed id
  const priceFeedId = "0x0f5fd558019a7cad9eaa012cd7228c65f2b7ed31db3f66ec557087a769df0f67";
  // ETH/USD price feed id
  // const priceFeedId = "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
  const maxAge = 60 * 60 * 24 * 4; // 4 days
  const description = "Secured Overnight Financing Rate (SOFR)";
  console.log(`🌐 Network: ${currentNetwork}`);
  console.log(`📡 Pyth Contract Address: ${pythAddress}`);
  console.log(`📡 Price Feed ID: ${priceFeedId}`);

  // Confidence gate settings — see PythAdapter.confDenominatorFloorWad natspec for the
  // full explanation of how to choose these.
  // maxConfRatioBps: 0 = gate disabled (every fresh print accepted regardless of conf).
  const maxConfRatioBps = 0;
  // confDenominatorFloorWad: the rate level (percentage-wad, 1e16 = one percentage point)
  // below which the gate stops judging conf in proportion to the rate and instead allows a
  // fixed absolute band of maxConfRatioBps/10000 * floor. Keeps 0%/near-0% regimes usable.
  // Inert while the gate is disabled, but keep the recommended 1e16 so enabling the gate
  // later doesn't need a second decision.
  const confDenominatorFloorWad = "10000000000000000"; // 1e16 = one percentage point

  // Saturating negative floor (percentage-wad) — see PythAdapter.minRateWad natspec. Required of
  // any adapter backing a SpotRate/SpotCompoundRate market so unbounded negative accrual can't pin
  // the rate index at MIN_INDEX and silently drop the floating leg below it. -10%/yr sits an order
  // of magnitude below the deepest negative policy rate ever printed, so it never binds in practice.
  const minRateWad = "-100000000000000000"; // -0.1e18 = -10%/yr

  // Deploy the PythSOFR contract
  const pythOracle = await deploy("PythAdapter", {
    from: deployer,
    args: [pythAddress, priceFeedId, maxAge, description, maxConfRatioBps, confDenominatorFloorWad, minRateWad],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    // skipIfAlreadyDeployed: true,
  });

  console.log("✅ PythSOFR Oracle deployed successfully!");
  console.log("Contract Address:", pythOracle.address);
  console.log("Contract Name: PythSOFR");
  console.log("Network:", currentNetwork);

  // Log important contract details
  console.log("\n📋 Contract Details:");
  console.log("- Description: SOFR Rate Oracle");
  console.log("- Pyth Contract:", pythAddress);
  console.log("- Price Feed ID: ", priceFeedId, "(SOFR)");
  console.log("- Decimals: 18");

  console.log("\n⚠️  Important Notes:");
  console.log("- This contract fetches SOFR rates from Pyth Network");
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
deployPythOracle.tags = ["PythOracle"];
