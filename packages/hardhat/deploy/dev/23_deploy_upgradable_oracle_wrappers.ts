import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";

/**
 * Upgradable oracle wrapper deployment.
 *
 * The wrapper is a thin indirection layer that lets governance replace the
 * downstream oracle (3-day timelocked pointer change) and engage an emergency
 * cutoff (instant) without migrating live markets. See
 * contracts/oracles/wrappers/BaseUpgradableOracleWrapper.sol.
 *
 * Add an entry to the appropriate per-network config below to deploy a wrapper
 * around an existing oracle. Each wrapper is owned by `WRAPPER_OWNER_ADDRESS`
 * (env var) on public networks and by the deployer locally — owner controls
 * upgrades, the cutoff, and (one-way) renouncement.
 *
 * This script deploys `rate` and `tenor` wrappers only — never a cumulative
 * wrapper for the reference-rate slot (see note at KIND_TO_CONTRACT).
 */

type WrapperKind = "rate" | "tenor";

// NOTE: the former `cumulative` kind (UpgradableCumulativeRateOracle) is deliberately
// not deployable. Audit finding: an upgradable wrapper must never front a
// Cumulative-convention referenceRateOracle — repointing its downstream would splice
// two unrelated absolute index levels under one RateIndexLib history key. Cumulative
// reference rates are wired directly to the first-party cumulativeIndex adapters
// (enforced by the create-markets task guard).
const KIND_TO_CONTRACT: Record<WrapperKind, string> = {
  rate: "UpgradableRateOracle",
  tenor: "UpgradableTenorRateOracle",
};

type WrapperSpecBase = {
  /** Deployment-name suffix; final name is `<contract>_<name>`. */
  name: string;
  /**
   * Downstream oracle address, OR the deployment name to look up via
   * `hre.deployments.get`. Strings starting with `0x` are treated as raw
   * addresses; everything else is resolved through hardhat-deploy.
   */
  downstream: string;
};

// Numeric-domain profile (audit L-08): Types.RateConvention enum ordinals for tenor
// wrappers. Cumulative-profile wrappers reject/invalidate negative downstream rates.
const CONVENTIONS = {
  cumulative: 0,
  spot: 1,
  spotCompound: 2,
} as const;

type WrapperSpec =
  | (WrapperSpecBase & {
      kind: "rate";
      /** Reject/invalidate negative downstream rates — use for risk-premium slots (audit L-08). */
      requireNonNegative: boolean;
    })
  | (WrapperSpecBase & {
      kind: "tenor";
      defaultTenorSeconds: number;
      /** Immutable numeric-domain profile of the markets this wrapper serves (audit L-08). */
      convention: keyof typeof CONVENTIONS;
    });

const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);

// ── Per-network configs ───────────────────────────────────────────────────────
//
// Local networks deploy a small demo wrapper around an already-deployed
// BaseSwapRate / pool rate oracle so end-to-end flows can exercise the
// queue/activate path. Public networks (sepolia, base, mainnet) start empty;
// add entries explicitly when governance wants to migrate a live market behind
// a wrapper.

const localDeploy: WrapperSpec[] = [
  {
    name: "demo_base_swap_rate",
    kind: "rate",
    downstream: "BaseSwapRate",
    // Demo wrapper over a generic base-rate mock, not a risk-premium slot — signed domain.
    requireNonNegative: false,
  },
];

const sepoliaDeploy: WrapperSpec[] = [];
const baseDeploy: WrapperSpec[] = [];

const CONFIGS_BY_NETWORK: Record<string, WrapperSpec[]> = {
  hardhat: localDeploy,
  localhost: localDeploy,
  sepolia: sepoliaDeploy,
  base: baseDeploy,
};

const PUBLIC_NETWORKS = new Set(["sepolia", "base", "mainnet"]);

const deployUpgradableOracleWrappers: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const networkName = hre.network.name;
  const chainId = Number(await hre.getChainId());
  console.log(`🔍 Chain ID Upgradable Oracle Wrappers: ${chainId} (${networkName})`);

  const items = CONFIGS_BY_NETWORK[networkName] ?? [];
  if (items.length === 0) {
    console.log(`No upgradable oracle wrapper configs for network '${networkName}'. Skipping.`);
    return;
  }

  // Owner defaults to deployer locally; required to be set explicitly on public networks
  // so the multi-sig / governance address (not the deployer EOA) controls the wrapper.
  const envOwner = process.env.WRAPPER_OWNER_ADDRESS ?? "";
  let owner: string;
  if (PUBLIC_NETWORKS.has(networkName)) {
    if (!envOwner || !isAddress(envOwner)) {
      throw new Error(
        `WRAPPER_OWNER_ADDRESS env var must be set to the governance address for network '${networkName}'`,
      );
    }
    owner = envOwner;
  } else {
    owner = envOwner && isAddress(envOwner) ? envOwner : deployer;
  }
  console.log(`🔑 Wrapper owner: ${owner}${owner === deployer ? " (deployer)" : ""}`);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const contract = KIND_TO_CONTRACT[item.kind];

    if (item.kind === "tenor") {
      if (
        typeof item.defaultTenorSeconds !== "number" ||
        !Number.isFinite(item.defaultTenorSeconds) ||
        !Number.isInteger(item.defaultTenorSeconds) ||
        item.defaultTenorSeconds <= 0
      ) {
        throw new Error(
          `defaultTenorSeconds for '${item.name}' must be a positive integer; got '${item.defaultTenorSeconds}'`,
        );
      }
    }

    let downstreamAddress: string;
    if (isAddress(item.downstream)) {
      downstreamAddress = item.downstream;
    } else {
      try {
        const dep = await hre.deployments.get(item.downstream);
        downstreamAddress = dep.address;
      } catch {
        console.log(`⚠️  Downstream '${item.downstream}' not found for ${item.name}. Skipping.`);
        continue;
      }
    }

    const deploymentName = `${contract}_${item.name}`;

    console.log(`🚀 Deploying ${deploymentName}...`);
    console.log(`📊 Parameters:`);
    console.log(`   - Kind: ${item.kind} (${contract})`);
    console.log(`   - Downstream: ${downstreamAddress} (${item.downstream})`);
    console.log(`   - Owner: ${owner}`);

    let args = [];

    if (item.kind === "tenor") {
      args = [item.defaultTenorSeconds, CONVENTIONS[item.convention], downstreamAddress, owner];
    } else {
      args = [item.requireNonNegative, downstreamAddress, owner];
    }

    try {
      const deployment = await deploy(deploymentName, {
        from: deployer,
        contract,
        args,
        log: true,
        autoMine: true,
        waitConfirmations: 1,
        proxy: false,
      });

      console.log(`✅ Deployed ${deploymentName} at: ${deployment.address}`);
      if (deployment.transactionHash) {
        console.log(`✅ Transaction hash: ${deployment.transactionHash}`);
      }

      if (i < items.length - 1) {
        console.log("⏳ Waiting 2 seconds before next deployment...");
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    } catch (error) {
      console.error(`❌ Failed to deploy ${deploymentName}:`, error);
      throw error;
    }
  }
};

export default deployUpgradableOracleWrappers;

deployUpgradableOracleWrappers.tags = ["UpgradableOracleWrappers"];
// Local demo config wraps BaseSwapRate, so make sure it's deployed first.
deployUpgradableOracleWrappers.dependencies = ["BaseRateOracle"];
