import { ethers } from "hardhat";

async function main() {
  console.log("Testing debug functions on ReferenceRateAave...");

  // Get the deployed contract
  const ReferenceRateAave = await ethers.getContractFactory("ReferenceRateAave");
  const oracleAddress = "0x95cFcD85fE1C3e2B837Fe05ED5cc06e8193E843a"; // From recent deployment
  const oracle = ReferenceRateAave.attach(oracleAddress);

  console.log("Oracle address:", oracleAddress);

  // The real Aave Protocol Data Provider address on Base
  const aaveDataProviderAddress = "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A";

  console.log("\n=== Testing Debug Functions ===");

  try {
    // Test debugStepByStep
    console.log("\n1. Testing debugStepByStep...");
    const stepResult = await oracle.debugStepByStep(aaveDataProviderAddress);
    console.log("Pool exists:", stepResult.poolExists);
    console.log("Borrow token set:", stepResult.borrowTokenSet);
    console.log("Pool address:", stepResult.poolAddress);
    console.log("Borrow token address:", stepResult.borrowTokenAddress);
    console.log("Description:", stepResult.description);

    // Test debugAaveCall
    console.log("\n2. Testing debugAaveCall...");
    const callResult = await oracle.debugAaveCall(aaveDataProviderAddress);
    console.log("Can call Aave contract:", callResult.canCall);
    console.log("Code size:", callResult.codeSize.toString());

    // Test debugGetReserveData
    console.log("\n3. Testing debugGetReserveData...");
    const reserveResult = await oracle.debugGetReserveData(aaveDataProviderAddress);
    console.log("Call successful:", reserveResult.success);
    console.log("Array length:", reserveResult.arrayLength.toString());

    if (reserveResult.success && reserveResult.arrayLength > 0) {
      console.log("Variable borrow rate (raw):", reserveResult.variableBorrowRate.toString());
      console.log("Rate in WAD:", reserveResult.rateInWad.toString());
      console.log("Rate in WAD (formatted):", ethers.formatUnits(reserveResult.rateInWad, 18));

      // Show first few elements of the array
      console.log("\nFirst 10 elements of reserve data:");
      for (let i = 0; i < Math.min(10, reserveResult.arrayLength); i++) {
        console.log(`  [${i}]: ${reserveResult.reserveData[i].toString()}`);
      }
    } else {
      console.log("❌ Failed to get reserve data");
    }

    // Test the actual getRate function
    console.log("\n4. Testing getRate function...");
    try {
      const rate = await oracle.getRate(aaveDataProviderAddress);
      console.log("✅ getRate successful!");
      console.log("Rate returned:", rate.toString());
      console.log("Rate in WAD format:", ethers.formatUnits(rate, 18));
    } catch (error: any) {
      console.log("❌ getRate failed:", error.message);
    }

    // Test latestRoundData
    console.log("\n5. Testing latestRoundData...");
    try {
      const [roundId, answer, startedAt, updatedAt, answeredInRound] = await oracle.latestRoundData();
      console.log("✅ latestRoundData successful!");
      console.log("Round ID:", roundId.toString());
      console.log("Answer:", answer.toString());
      console.log("Answer in WAD format:", ethers.formatUnits(answer, 18));
      console.log("Started at:", startedAt.toString());
      console.log("Updated at:", updatedAt.toString());
      console.log("Answered in round:", answeredInRound.toString());
    } catch (error: any) {
      console.log("❌ latestRoundData failed:", error.message);
    }
  } catch (error: any) {
    console.error("❌ Error in main test:", error.message);

    if (error.data) {
      console.error("Error data:", error.data);
    }
    if (error.reason) {
      console.error("Error reason:", error.reason);
    }
  }
}

main()
  .then(() => process.exit(0))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
