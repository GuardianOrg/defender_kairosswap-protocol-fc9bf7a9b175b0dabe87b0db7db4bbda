import { ethers } from "hardhat";

async function main() {
  console.log("Testing Aave Oracle...");

  // Get the deployed contract - use the address from the recent deployment
  const ReferenceRateAave = await ethers.getContractFactory("ReferenceRateAave");
  const oracleAddress = "0x95cFcD85fE1C3e2B837Fe05ED5cc06e8193E843a"; // From recent deployment
  const oracle = ReferenceRateAave.attach(oracleAddress);

  console.log("Oracle address:", oracleAddress);
  console.log("Pool address:", await oracle.pool());
  console.log("Borrow token:", await oracle.borrowToken());
  console.log("Description:", await oracle.description());

  try {
    // Test calling getRate with the actual pool address
    const poolAddress = await oracle.pool();
    console.log("Calling getRate with pool address:", poolAddress);

    const rate = await oracle.getRate(poolAddress);
    console.log("Rate returned:", rate.toString());
    console.log("Rate in WAD format:", ethers.formatUnits(rate, 18));

    // Test latestRoundData
    console.log("Calling latestRoundData...");
    const [roundId, answer, startedAt, updatedAt, answeredInRound] = await oracle.latestRoundData();

    console.log("Round ID:", roundId.toString());
    console.log("Answer:", answer.toString());
    console.log("Answer in WAD format:", ethers.formatUnits(answer, 18));
    console.log("Started at:", startedAt.toString());
    console.log("Updated at:", updatedAt.toString());
    console.log("Answered in round:", answeredInRound.toString());

    console.log("✅ Aave Oracle is working correctly!");
  } catch (error: any) {
    console.error("❌ Error calling Aave Oracle:", error.message);

    // Try to get more details about the error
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
