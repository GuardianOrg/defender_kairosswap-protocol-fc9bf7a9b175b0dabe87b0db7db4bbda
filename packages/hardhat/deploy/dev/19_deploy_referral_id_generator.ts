import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

const deployReferralIdGenerator: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, log } = hre.deployments;

  log("Deploying ReferralIdGenerator...");

  const referralIdGenerator = await deploy("ReferralIdGenerator", {
    from: deployer,
    args: [], // No constructor arguments needed
    log: true,
    gasLimit: 2000000,
  });

  if (referralIdGenerator.newlyDeployed) {
    log(
      `ReferralIdGenerator deployed at ${referralIdGenerator.address} using ${referralIdGenerator.receipt?.gasUsed} gas`,
    );

    // Log important information about the deployed contract
    log("=== ReferralIdGenerator Deployment Summary ===");
    log(`Contract Address: ${referralIdGenerator.address}`);
    log(`Deployer: ${deployer}`);
    log(`Network: ${hre.network.name}`);
    log(`Block Number: ${referralIdGenerator.receipt?.blockNumber}`);
    log("===========================================");

    // Test the contract with the deployer address
    const ReferralIdGenerator = await hre.ethers.getContractAt("ReferralIdGenerator", referralIdGenerator.address);

    log("\n=== Testing ReferralIdGenerator ===");
    log(`Test Address: ${deployer}`);

    try {
      const referralId = await ReferralIdGenerator.generateReferralId(deployer);
      log(`Generated Referral ID: ${referralId}`);

      // Verify the ID
      const isValid = await ReferralIdGenerator.verifyReferralId(deployer, referralId);
      log(`Verification Result: ${isValid ? "✓ VALID" : "✗ INVALID"}`);

      // Test with wrong ID
      const isInvalid = await ReferralIdGenerator.verifyReferralId(deployer, "wrongid1");
      log(`Wrong ID Test: ${isInvalid ? "✗ FAILED (should be false)" : "✓ PASSED (correctly rejected)"}`);
    } catch (error) {
      log(`Error testing contract: ${error}`);
    }

    log("====================================");

    log("\n=== Usage Examples ===");
    log("1. Generate referral ID:");
    log('   await contract.generateReferralId("0x1234...")');
    log("2. Verify referral ID:");
    log('   await contract.verifyReferralId("0x1234...", "aB3x9Kq2")');
    log("3. Use in claim function:");
    log("   require(verifyReferralId(referrer, referralId), 'Invalid referral');");
    log("======================");
  }
};

export default deployReferralIdGenerator;

// Tag this deployment so it can be run independently
deployReferralIdGenerator.tags = ["ReferralIdGenerator"];

// Skip this deployment if it's already deployed
deployReferralIdGenerator.skip = async (hre: HardhatRuntimeEnvironment) => {
  const { get } = hre.deployments;
  try {
    await get("ReferralIdGenerator");
    return true; // Skip if already deployed
  } catch {
    return false; // Deploy if not found
  }
};
