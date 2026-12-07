import * as dotenv from "dotenv";
dotenv.config();
import { Wallet } from "ethers";
import password from "@inquirer/password";
import { spawn } from "child_process";

/**
 * Decrypts deployer key, then runs the TWAR oracle update via Hardhat.
 * Usage: npx ts-node scripts/updateTwarOracles.ts --network sepolia
 */
async function main() {
  const networkIndex = process.argv.indexOf("--network");
  const networkName = networkIndex !== -1 ? process.argv[networkIndex + 1] : "localhost";

  if (networkName === "localhost" || networkName === "hardhat") {
    // No decryption needed for local
    const hardhat = spawn("npx", ["hardhat", "run", "scripts/updateTwarOraclesTask.ts", "--network", networkName], {
      stdio: "inherit",
      env: process.env,
      shell: true,
    });
    hardhat.on("exit", code => process.exit(code || 0));
    return;
  }

  const encryptedKey = process.env.DEPLOYER_PRIVATE_KEY_ENCRYPTED;
  if (!encryptedKey) {
    console.log("🚫 No DEPLOYER_PRIVATE_KEY_ENCRYPTED found. Run `yarn generate` or `yarn account:import` first");
    return;
  }

  const pass = await password({ message: "Enter password to decrypt deployer key:" });

  try {
    const wallet = await Wallet.fromEncryptedJson(encryptedKey, pass);
    process.env.__RUNTIME_DEPLOYER_PRIVATE_KEY = wallet.privateKey;
    console.log(`🔑 Using deployer: ${wallet.address}`);

    const hardhat = spawn("npx", ["hardhat", "run", "scripts/updateTwarOraclesTask.ts", "--network", networkName], {
      stdio: "inherit",
      env: process.env,
      shell: true,
    });
    hardhat.on("exit", code => process.exit(code || 0));
  } catch {
    console.error("Failed to decrypt private key. Wrong password?");
    process.exit(1);
  }
}

main().catch(console.error);
