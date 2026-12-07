import { task } from "hardhat/config";
import { execFileSync } from "child_process";
import { existsSync, readFileSync, readdirSync } from "fs";
import path from "path";

// Fails when a committed CRE workflow config targets a receiver whose recorded deployment was compiled
// from different code than the current source, so fixing a receiver contract cannot leave a workflow
// pointed at the unfixed bytecode. Runtime bytecode is compared without its trailing CBOR metadata,
// which comment-only edits change.

// CRE chain selector name → hardhat-deploy network folder.
const DEPLOYMENT_DIRS: Record<string, string> = {
  "ethereum-testnet-sepolia": "sepolia",
  "ethereum-testnet-sepolia-base-1": "baseSepolia",
  "ethereum-mainnet": "mainnet",
  "ethereum-mainnet-base-1": "base",
};

interface DeploymentRecord {
  file: string;
  address: string;
  deployedBytecode: string;
  metadata: string;
}

function stripMetadata(code: string): string {
  const hex = code.toLowerCase().replace(/^0x/, "");
  if (hex.length < 4) return hex;
  const cut = (parseInt(hex.slice(-4), 16) + 2) * 2;
  return cut <= hex.length ? hex.slice(0, -cut) : hex;
}

function findDeployment(dir: string, address: string): DeploymentRecord | undefined {
  if (!existsSync(dir)) return undefined;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const record = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
    if (typeof record.address === "string" && record.address.toLowerCase() === address.toLowerCase()) {
      return { file: name, ...record };
    }
  }
  return undefined;
}

task("check-cre-deployments", "Check that CRE workflow receivers match the current contract source").setAction(
  async (_args, hre) => {
    await hre.run("compile", { quiet: true });

    const creDir = path.join(hre.config.paths.root, "..", "cre");
    const configs = execFileSync("git", ["ls-files", "--", "*/config.*.json"], { cwd: creDir, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);

    const failures: string[] = [];
    let checked = 0;
    for (const config of configs) {
      const { receiver, chainSelectorName } = JSON.parse(readFileSync(path.join(creDir, config), "utf8"));
      if (!receiver) continue;
      const label = `packages/cre/${config} → ${receiver}`;

      const network = DEPLOYMENT_DIRS[chainSelectorName];
      if (!network) {
        failures.push(`${label}: no deployments folder mapped for chain "${chainSelectorName}"`);
        continue;
      }
      const record = findDeployment(path.join(hre.config.paths.root, "deployments", network), receiver);
      if (!record) {
        failures.push(`${label}: no deployment record in deployments/${network}/`);
        continue;
      }

      const [[source, contractName]] = Object.entries(JSON.parse(record.metadata).settings.compilationTarget);
      const artifact = await hre.artifacts.readArtifact(`${source}:${contractName}`);
      checked++;
      if (stripMetadata(artifact.deployedBytecode) !== stripMetadata(record.deployedBytecode)) {
        failures.push(
          `${label}: deployments/${network}/${record.file} was compiled from different code than ` +
            `${source}:${contractName}; redeploy the receiver and repoint the workflow`,
        );
        continue;
      }
      console.log(`✅ ${label} matches ${contractName}`);
    }

    if (failures.length > 0) throw new Error(`CRE receiver drift:\n  ${failures.join("\n  ")}`);
    console.log(`Checked ${checked} CRE receiver deployment(s).`);
  },
);
