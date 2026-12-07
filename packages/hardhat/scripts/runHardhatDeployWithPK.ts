import * as dotenv from "dotenv";
dotenv.config();
import { Wallet } from "ethers";
import password from "@inquirer/password";
import { spawn } from "child_process";
import { config } from "hardhat";

/**
 * Unencrypts the private key and runs a hardhat task. Defaults to `deploy` for
 * backwards compatibility with `pnpm deploy --network <net>`. Pass a different
 * task name as the first non-flag positional to invoke any task with the
 * decrypted deployer PK loaded into the env, e.g.:
 *   pnpm deploy deploy-risk-rate-oracle --network base --name foo ...
 */
function resolveTask(): { taskName: string; taskArgs: string[] } {
  const rest = process.argv.slice(2);
  const first = rest[0];
  if (first && !first.startsWith("-")) {
    return { taskName: first, taskArgs: rest.slice(1) };
  }
  return { taskName: "deploy", taskArgs: rest };
}

async function main() {
  const { taskName, taskArgs } = resolveTask();

  const networkIndex = taskArgs.indexOf("--network");
  const networkName = networkIndex !== -1 ? taskArgs[networkIndex + 1] : config.defaultNetwork;

  if (networkName === "localhost" || networkName === "hardhat") {
    const hardhat = spawn("hardhat", [taskName, ...taskArgs], {
      stdio: "inherit",
      env: process.env,
      shell: process.platform === "win32",
    });

    hardhat.on("exit", code => {
      process.exit(code || 0);
    });
    return;
  }

  const encryptedKey = process.env.DEPLOYER_PRIVATE_KEY_ENCRYPTED;

  if (!encryptedKey) {
    console.log("🚫️ You don't have a deployer account. Run `yarn generate` or `yarn account:import` first");
    return;
  }

  const pass = await password({ message: "Enter password to decrypt private key:" });

  try {
    const wallet = await Wallet.fromEncryptedJson(encryptedKey, pass);
    process.env.__RUNTIME_DEPLOYER_PRIVATE_KEY = wallet.privateKey;
    console.log(`Using deployer wallet: ${wallet.address}`);

    const hardhat = spawn("hardhat", [taskName, ...taskArgs], {
      stdio: "inherit",
      env: process.env,
      shell: process.platform === "win32",
    });

    hardhat.on("exit", code => {
      process.exit(code || 0);
    });
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
  } catch (e) {
    console.error("Failed to decrypt private key. Wrong password?");
    process.exit(1);
  }
}

main().catch(console.error);
