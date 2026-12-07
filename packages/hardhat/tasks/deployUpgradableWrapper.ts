import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";

type WrapperKind = "rate" | "tenor";

// The former `cumulative` kind (UpgradableCumulativeRateOracle) was removed — an
// upgradable wrapper must never front a Cumulative-convention referenceRateOracle.
// See the note at KIND_TO_CONTRACT in deploy/dev/23_deploy_upgradable_oracle_wrappers.ts.
const KIND_TO_CONTRACT: Record<WrapperKind, string> = {
  rate: "UpgradableRateOracle",
  tenor: "UpgradableTenorRateOracle",
};

const PUBLIC_NETWORKS = new Set(["sepolia", "base", "mainnet"]);

// Numeric-domain profile for --kind=tenor (audit L-08): Types.RateConvention enum ordinals.
// Required, no default — the deployer must declare which convention's markets the wrapper
// serves; Cumulative-profile wrappers reject/invalidate negative downstream rates.
const CONVENTIONS: Record<string, number> = {
  cumulative: 0,
  spot: 1,
  spotCompound: 2,
};

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

async function resolveDownstream(hre: HardhatRuntimeEnvironment, ref: string): Promise<string> {
  if (isAddress(ref)) return ref;
  try {
    const dep = await hre.deployments.get(ref);
    return dep.address;
  } catch {
    throw new Error(
      `--downstream "${ref}" is not a 0x-address and no hardhat-deploy artifact with that name exists on ${hre.network.name}`,
    );
  }
}

function resolveOwner(networkName: string, deployer: string, ownerArg?: string): string {
  const explicit = ownerArg ?? process.env.WRAPPER_OWNER_ADDRESS ?? "";
  if (PUBLIC_NETWORKS.has(networkName)) {
    if (!explicit || !isAddress(explicit)) {
      throw new Error(
        `On '${networkName}' you must pass --owner <addr> or set WRAPPER_OWNER_ADDRESS — wrappers on public networks must be owned by governance, not the deployer EOA`,
      );
    }
    return explicit;
  }
  return explicit && isAddress(explicit) ? explicit : deployer;
}

task("deploy-upgradable-wrapper", "Deploy a single Upgradable*RateOracle wrapper around a downstream oracle")
  .addParam("kind", "Wrapper kind: rate | tenor", undefined, types.string)
  .addParam("name", "Deployment-name suffix; final artifact name is `<contract>_<name>`", undefined, types.string)
  .addParam("downstream", "Downstream oracle: 0x-address or hardhat-deploy artifact name", undefined, types.string)
  .addOptionalParam(
    "owner",
    "Wrapper owner (governance address). Defaults to $WRAPPER_OWNER_ADDRESS or deployer locally",
    undefined,
    types.string,
  )
  .addOptionalParam("tenor", "Default tenor in seconds (required when --kind=tenor)", undefined, types.int)
  .addOptionalParam(
    "convention",
    "Rate convention profile: cumulative | spot | spotCompound (required when --kind=tenor; audit L-08)",
    undefined,
    types.string,
  )
  .addFlag(
    "requireNonNegative",
    "For --kind=rate: reject/invalidate negative downstream rates (use for risk-premium slots; audit L-08)",
  )
  .setAction(async ({ kind, name, downstream, owner: ownerArg, tenor, convention, requireNonNegative }, hre) => {
    if (kind === "cumulative") {
      throw new Error(
        "--kind cumulative has been removed (audit finding): UpgradableCumulativeRateOracle must not " +
          "front an index reference rate. Wire the first-party cumulativeIndex adapter directly " +
          "as referenceRateOracle.",
      );
    }
    if (!(kind in KIND_TO_CONTRACT)) {
      throw new Error(`--kind must be one of: rate, tenor (got "${kind}")`);
    }
    const wrapperKind = kind as WrapperKind;
    const contract = KIND_TO_CONTRACT[wrapperKind];

    if (wrapperKind === "tenor") {
      if (!Number.isInteger(tenor) || tenor <= 0) {
        throw new Error(`--tenor must be a positive integer when --kind=tenor (got ${tenor})`);
      }
      if (convention === undefined || !(convention in CONVENTIONS)) {
        throw new Error(
          `--convention is required when --kind=tenor and must be one of: ${Object.keys(CONVENTIONS).join(" | ")} ` +
            `(got "${convention}"). It is the wrapper's immutable numeric-domain profile (audit L-08): ` +
            `cumulative-profile wrappers reject negative downstream rates at activation and invalidate ` +
            `them at runtime.`,
        );
      }
      if (requireNonNegative) console.log(`ℹ️  --require-non-negative is ignored for --kind=tenor`);
    } else {
      if (tenor !== undefined) console.log(`ℹ️  --tenor is ignored for --kind=${wrapperKind}`);
      if (convention !== undefined) console.log(`ℹ️  --convention is ignored for --kind=${wrapperKind}`);
    }

    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    const chainId = Number(await hre.getChainId());
    const owner = resolveOwner(networkName, deployer, ownerArg);
    const downstreamAddress = await resolveDownstream(hre, downstream);
    const deploymentName = `${contract}_${name}`;

    console.log(`🌐 Network: ${networkName} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    console.log(`🚀 Deploying ${deploymentName}`);
    console.log(`   kind:       ${wrapperKind} (${contract})`);
    console.log(
      `   downstream: ${downstreamAddress}${isAddress(downstream) ? "" : ` (resolved from "${downstream}")`}`,
    );
    console.log(`   owner:      ${owner}${owner === deployer ? " (deployer)" : ""}`);
    if (wrapperKind === "tenor") {
      console.log(`   tenor (s):  ${tenor}`);
      console.log(`   convention: ${convention} (${CONVENTIONS[convention]})`);
    } else {
      console.log(`   requireNonNegative: ${!!requireNonNegative}`);
    }

    const args =
      wrapperKind === "tenor"
        ? [tenor, CONVENTIONS[convention], downstreamAddress, owner]
        : [!!requireNonNegative, downstreamAddress, owner];

    const deployment = await hre.deployments.deploy(deploymentName, {
      from: deployer,
      contract,
      args,
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });

    console.log(`\n✅ Deployed ${deploymentName} at ${deployment.address}`);
    if (deployment.transactionHash) console.log(`   tx: ${deployment.transactionHash}`);
    console.log(`   Look up later via: hre.deployments.get("${deploymentName}")`);
  });
