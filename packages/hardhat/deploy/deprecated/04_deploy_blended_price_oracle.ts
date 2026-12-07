import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { Contract, Log } from "ethers";
import * as fs from "fs";
import * as path from "path";

/**
 * Deploys a new oracle using the OracleFactory
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployNewOracle: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();

  // Get the deployed OracleFactory contract
  const OracleFactory = await hre.ethers.getContract<Contract>("OracleFactory", deployer);

  // Example oracle addresses - replace these with your actual oracle addresses
  const baseOracle = "0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D"; // cbBTC/usd on base
  const quoteOracle = "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B"; // USDC/usd on base

  try {
    // Deploy a new oracle using the factory
    const tx = await OracleFactory.deployOracle(baseOracle, quoteOracle);
    const receipt = await tx.wait();

    // Get the OracleCreated event to find the new oracle address
    const event = receipt.logs.find((log: Log) => {
      try {
        return OracleFactory.interface.parseLog(log)?.name === "OracleCreated";
      } catch {
        return false;
      }
    });

    if (!event) {
      throw new Error("Could not find OracleCreated event");
    }

    const parsedLog = OracleFactory.interface.parseLog(event);
    const newOracleAddress = parsedLog?.args.newOracle;

    if (!newOracleAddress) {
      throw new Error("Could not find new oracle address in event");
    }

    console.log("✅ Deployed new oracle at:", newOracleAddress);

    // Update externalContracts.ts with the new address
    const externalContractsPath = path.join(__dirname, "../../../nextjs/contracts/externalContracts.ts");
    const content = fs.readFileSync(externalContractsPath, "utf8");

    // Update just the oracleAddress constant
    const updatedContent = content.replace(
      /const oracleAddress = "0x[a-fA-F0-9]+";/,
      `const oracleAddress = "${newOracleAddress}";`,
    );

    fs.writeFileSync(externalContractsPath, updatedContent);
    console.log("✅ Updated externalContracts.ts with new oracle address");
  } catch (error: any) {
    console.log("❌:", error?.message || "Unknown error");
  }
};

export default deployNewOracle;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags NewOracle
deployNewOracle.tags = ["NewOracle"];

// Add dependency to ensure OracleFactory is deployed first
deployNewOracle.dependencies = ["OracleFactory"];
