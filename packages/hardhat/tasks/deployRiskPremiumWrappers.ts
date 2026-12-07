import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const PUBLIC_NETWORKS = new Set(["sepolia", "base", "baseSepolia", "mainnet"]);

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

async function resolveOracle(hre: HardhatRuntimeEnvironment, ref: string): Promise<string> {
  if (isAddress(ref)) return ref;
  try {
    const dep = await hre.deployments.get(ref);
    return dep.address;
  } catch {
    throw new Error(
      `--oracle "${ref}" is not a 0x-address and no hardhat-deploy artifact with that name exists on ${hre.network.name}`,
    );
  }
}

function resolveOwner(networkName: string, deployer: string, ownerArg?: string): string {
  const explicit = ownerArg ?? process.env.WRAPPER_OWNER_ADDRESS ?? "";
  // Literal "deployer" is an explicit opt-in to deployer-as-owner on any network.
  // Useful for early prod launches where governance hand-off happens via
  // transferOwnership later. Logs a warning so the choice is visible.
  if (explicit === "deployer") {
    if (PUBLIC_NETWORKS.has(networkName)) {
      console.warn(
        `⚠️  --owner deployer on '${networkName}': wrapper is owned by the deployer EOA. ` +
          "Plan to transferOwnership to a governance multisig before users see this market.",
      );
    }
    return deployer;
  }
  if (PUBLIC_NETWORKS.has(networkName)) {
    if (!explicit || !isAddress(explicit)) {
      throw new Error(
        `On '${networkName}' you must pass --owner <addr> (or --owner deployer) or set WRAPPER_OWNER_ADDRESS — wrappers on public networks must have an explicit owner`,
      );
    }
    return explicit;
  }
  return explicit && isAddress(explicit) ? explicit : deployer;
}

async function existingDeployment(hre: HardhatRuntimeEnvironment, deploymentName: string): Promise<string | null> {
  try {
    const existing = await hre.deployments.get(deploymentName);
    return existing.address;
  } catch {
    return null;
  }
}

task(
  "deploy-risk-premium-wrappers",
  "Deploy a paired up/lo UpgradableSidedPremiumOracle wrapper around an existing RiskRateOracle, " +
    "anchored at a specific tenor. Run once per market launching.",
)
  .addParam(
    "oracle",
    "RiskRateOracle: 0x-address or hardhat-deploy artifact name (e.g. RiskRateOracle_aave_usdc)",
    undefined,
    types.string,
  )
  .addParam(
    "marketSuffix",
    "Identifier appended to the deployment artifacts; final names are " +
      "`UpgradableSidedPremiumOracle_<marketSuffix>_up` and `_lo`",
    undefined,
    types.string,
  )
  .addParam("tenorDays", "Default tenor in days (used as `defaultTenorSeconds` = days*86400)", undefined, types.int)
  .addOptionalParam(
    "owner",
    "Wrapper owner (governance address). Defaults to $WRAPPER_OWNER_ADDRESS or deployer locally",
    undefined,
    types.string,
  )
  .setAction(async ({ oracle, marketSuffix, tenorDays, owner: ownerArg }, hre) => {
    if (!Number.isInteger(tenorDays) || tenorDays <= 0) {
      throw new Error(`--tenor-days must be a positive integer (got ${tenorDays})`);
    }
    const tenorSeconds = tenorDays * 86_400;

    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    const chainId = Number(await hre.getChainId());
    const owner = resolveOwner(networkName, deployer, ownerArg);
    const oracleAddress = await resolveOracle(hre, oracle);

    const upName = `UpgradableSidedPremiumOracle_${marketSuffix}_up`;
    const loName = `UpgradableSidedPremiumOracle_${marketSuffix}_lo`;
    const [existingUp, existingLo] = await Promise.all([
      existingDeployment(hre, upName),
      existingDeployment(hre, loName),
    ]);

    console.log(`🌐 Network:  ${networkName} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    console.log(`🔗 Oracle:   ${oracleAddress}${isAddress(oracle) ? "" : ` (resolved from "${oracle}")`}`);
    console.log(`👑 Owner:    ${owner}${owner === deployer ? " (deployer)" : ""}`);
    console.log(`⏱  Tenor:    ${tenorDays}d (${tenorSeconds}s)`);
    console.log(`🚀 Deploying paired wrappers:`);
    console.log(
      `     ${upName}  ${existingUp ? `(skip — already at ${existingUp})` : "(isUpperSide=true,  BUY_FIXED side)"}`,
    );
    console.log(
      `     ${loName}  ${existingLo ? `(skip — already at ${existingLo})` : "(isUpperSide=false, BUY_FLOATING side)"}`,
    );

    const upDeployment = await hre.deployments.deploy(upName, {
      from: deployer,
      contract: "UpgradableSidedPremiumOracle",
      args: [true, tenorSeconds, oracleAddress, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });
    console.log(`✅ ${upName} at ${upDeployment.address}`);

    const loDeployment = await hre.deployments.deploy(loName, {
      from: deployer,
      contract: "UpgradableSidedPremiumOracle",
      args: [false, tenorSeconds, oracleAddress, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });
    console.log(`✅ ${loName} at ${loDeployment.address}`);

    console.log("\n📌 Wire into a Market via CreateMarketParams.riskPremiumOracle:");
    console.log(`   BUY_FIXED:    ${upDeployment.address}`);
    console.log(`   BUY_FLOATING: ${loDeployment.address}`);
  });
