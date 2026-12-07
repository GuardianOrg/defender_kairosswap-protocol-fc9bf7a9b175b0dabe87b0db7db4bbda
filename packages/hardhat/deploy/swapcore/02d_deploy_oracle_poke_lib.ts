import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Deploys the OraclePokeLib library (IPokeable detection, bounded best-effort pokes, the
 * shared-ring due check, per-market orchestration). Links nothing. Its two per-market
 * orchestrators are `public` so Utils DELEGATECALLs them instead of inlining the library —
 * the inlined copy pushed Utils over EIP-170. Must land before Utils, which links it.
 *
 * @param hre HardhatRuntimeEnvironment object.
 */
const deployOraclePokeLib: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  // Use 1 confirmation on local networks (autoMine guarantees correctness);
  // 3 on live networks to guard against load-balanced RPC nonce drift.
  // Using >1 on hardhat node deadlocks (only 1 auto-mined block per deploy).
  const isLocalNetwork = hre.network.name === "localhost" || hre.network.name === "hardhat";

  await deploy("OraclePokeLib", {
    from: deployer,
    log: true,
    autoMine: true,
    waitConfirmations: isLocalNetwork ? 1 : 3,
    proxy: false, // Don't use proxy, only deploy if contract changed
  });

  console.log("✅ Deployed OraclePokeLib");
};

export default deployOraclePokeLib;

// Tags are useful if you have multiple deploy files and only want to run one of them.
// e.g. yarn deploy --tags OraclePokeLib
deployOraclePokeLib.tags = ["OraclePokeLib"];

// RateIndexLib defines the RateIndex storage struct this library writes through; keep the
// deploy order explicit even though nothing is linked.
deployOraclePokeLib.dependencies = ["RateIndexLib"];
