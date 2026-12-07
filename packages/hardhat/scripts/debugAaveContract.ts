import { ethers } from "hardhat";

async function main() {
  console.log("Debugging Aave Protocol Data Provider contract...");

  // The real Aave Protocol Data Provider address on Base
  const aaveDataProviderAddress = "0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A";

  console.log("Aave Protocol Data Provider address:", aaveDataProviderAddress);

  try {
    // Try to get the contract code to see if it exists
    const code = await ethers.provider.getCode(aaveDataProviderAddress);
    console.log("Contract code exists:", code !== "0x");
    console.log("Code length:", code.length);

    if (code === "0x") {
      console.log("❌ No contract found at this address");
      return;
    }

    // Try to call a simple function to see if we can interact with it
    // Let's try to call a function that might exist
    console.log("Testing basic contract interaction...");

    // Try to call a function that might exist on the contract
    // We'll use a low-level call to see what happens
    const data = ethers.Interface.encodeFunctionData("getReserveData", ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"]); // USDC on Base

    console.log("Encoded function data:", data);

    const result = await ethers.provider.call({
      to: aaveDataProviderAddress,
      data: data,
    });

    console.log("Function call result:", result);

    if (result && result !== "0x") {
      console.log("✅ Function call successful!");
      console.log("Result length:", result.length);

      // Try to decode the result
      try {
        // The function should return an array, let's see what we get
        const decoded = ethers.AbiCoder.defaultAbiCoder().decode(["uint256[]"], result);
        console.log("Decoded result:", decoded);

        if (decoded[0] && decoded[0].length > 6) {
          console.log("Variable borrow rate at index 6:", decoded[0][6].toString());
        } else {
          console.log("Result array too short:", decoded[0]?.length || 0);
        }
      } catch (decodeError: any) {
        console.log("❌ Failed to decode result:", decodeError.message);
        console.log("Raw result:", result);
      }
    } else {
      console.log("❌ Function call failed or returned empty result");
    }
  } catch (error: any) {
    console.error("❌ Error:", error.message);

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
