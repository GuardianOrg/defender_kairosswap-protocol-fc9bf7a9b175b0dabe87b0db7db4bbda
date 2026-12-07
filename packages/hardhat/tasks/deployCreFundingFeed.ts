import { task, types } from "hardhat/config";
import { parseUnits, ZeroAddress, ZeroHash } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";

// CreFundingFeed stack, in the order the chain allows it. The feed alone serves FundingRateOrderBook
// (pass it as the book's indexSource); steps 3-6 add a SwapCore SpotRate reference market on top:
//   1. deploy-cre-funding-feed    — the CRE receiver (point the workflow's `receiver` at it). Off
//                                   production it can start --unpinned; after `cre workflow deploy`,
//                                   the owner pins the printed ID (queue/activateWorkflowIdChange)
//   2. (first report lands)       — the wrapper and createMarket both probe a valid reading
//   3. deploy-cre-feed-adapter    — ChainlinkAdapter over the feed
//   4. deploy-upgradable-wrapper --kind rate --downstream ChainlinkAdapter_<name>
//   5. create the SpotRate market with the wrapper as referenceRateOracle
//   6. set-cre-checkpoint-target  — one-shot: the market whose index each report checkpoints
// Local networks (localhost, sepoliaFork): `npx hardhat <task> --network …`. Public networks:
// `pnpm run deploy <task> --network …` so runHardhatDeployWithPK decrypts the deployer key.

export const PRODUCTION_NETWORKS = new Set(["base", "mainnet"]);
const GOVERNED_NETWORKS = new Set(["sepolia", "base", "mainnet"]);
const L2_NETWORKS = new Set(["base", "baseSepolia"]);
const SPOT_RATE = 1n;
const HOURS_PER_YEAR = 8760n;
const MAX_HOURLY_RATE_BOUND = parseUnits("0.1", 18); // CreFundingFeed.MAX_HOURLY_RATE_BOUND
const LOCAL_NETWORKS = new Set(["hardhat", "localhost", "sepoliaFork"]);

export const hardhatCmd = (networkName: string): string =>
  LOCAL_NETWORKS.has(networkName) ? "npx hardhat" : "pnpm run deploy";

export const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);
export const isBytes32 = (s: string): boolean => /^0x[a-fA-F0-9]{64}$/.test(s);

async function resolveAddress(hre: HardhatRuntimeEnvironment, ref: string, label: string): Promise<string> {
  if (isAddress(ref)) return ref;
  try {
    return (await hre.deployments.get(ref)).address;
  } catch {
    throw new Error(`--${label} "${ref}" is not a 0x-address or a hardhat-deploy artifact on ${hre.network.name}`);
  }
}

export function resolveOwner(networkName: string, deployer: string, ownerArg?: string): string {
  if (ownerArg !== undefined && !isAddress(ownerArg)) throw new Error(`--owner is not an address: ${ownerArg}`);
  if (GOVERNED_NETWORKS.has(networkName) && !ownerArg) {
    throw new Error(`On '${networkName}' pass --owner <governance address>; the deployer EOA must not own the feed`);
  }
  return ownerArg ?? deployer;
}

export async function ensureUndeployed(hre: HardhatRuntimeEnvironment, deploymentName: string): Promise<void> {
  const existing = await hre.deployments.getOrNull(deploymentName);
  if (existing) {
    throw new Error(
      `'${deploymentName}' already exists at ${existing.address} on ${hre.network.name}; pick another --name`,
    );
  }
}

/** Forwarder / workflow-ID / timelock arguments every CRE receiver takes, checked the same way. */
export function checkReceiverAuthArgs(
  networkName: string,
  args: { forwarder: string; workflowId: string; unpinned: boolean; changeDelaySec: number },
): void {
  const production = PRODUCTION_NETWORKS.has(networkName);
  if (!isAddress(args.forwarder) || args.forwarder === ZeroAddress)
    throw new Error("--forwarder must be a nonzero address");
  if (!isBytes32(args.workflowId)) throw new Error("--workflow-id must be a 0x-prefixed bytes32");
  if (args.workflowId === ZeroHash) {
    if (production)
      throw new Error(`A zero workflow ID is refused on '${networkName}': pin the deployed workflow's ID`);
    if (!args.unpinned)
      throw new Error("Zero workflow ID: pass --unpinned to confirm, then pin the deployed workflow's ID");
  }
  if (!Number.isInteger(args.changeDelaySec) || args.changeDelaySec < 0 || args.changeDelaySec > 30 * 86_400) {
    throw new Error("--change-delay-sec must be an integer in [0, 2592000]");
  }
  if (production && args.changeDelaySec < 86_400) throw new Error("--change-delay-sec must be ≥ 1 day on production");
}

task("deploy-cre-funding-feed", "Deploy a CreFundingFeed (CRE receiver keeping a perp's hourly funding)")
  .addParam("name", "Deployment-name suffix; artifact is `CreFundingFeed_<name>`", undefined, types.string)
  .addParam(
    "forwarder",
    "Chainlink forwarder for the target chain: MockKeystoneForwarder for `cre workflow simulate --broadcast`, " +
      "KeystoneForwarder for a deployed workflow. Take it from the official CRE forwarder directory.",
    undefined,
    types.string,
  )
  .addParam("description", "AggregatorV3 description, e.g. 'HL BTC funding (annualized)'", undefined, types.string)
  .addOptionalParam("workflowId", "bytes32 workflow ID reports must carry", ZeroHash, types.string)
  .addFlag(
    "unpinned",
    "Accept a zero workflow ID: any workflow's report passes until the owner pins one (mock forwarder, " +
      "or a feed deployed before its workflow); refused on production",
  )
  .addOptionalParam("maxAbsHourlyRate", "Largest |hourly rate| accepted, decimal fraction (4%/h)", "0.04", types.string)
  .addOptionalParam("changeDelaySec", "Timelock on forwarder / workflow-ID changes", 2 * 86_400, types.int)
  .addOptionalParam("owner", "Feed owner (governance); required on public networks", undefined, types.string)
  .setAction(async (args, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    checkReceiverAuthArgs(networkName, args);
    const maxAbsHourlyRateWad = parseUnits(args.maxAbsHourlyRate, 18);
    if (maxAbsHourlyRateWad <= 0n || maxAbsHourlyRateWad > MAX_HOURLY_RATE_BOUND) {
      throw new Error("--max-abs-hourly-rate must be in (0, 0.1]");
    }

    const owner = resolveOwner(networkName, deployer, args.owner);
    const deploymentName = `CreFundingFeed_${args.name}`;
    await ensureUndeployed(hre, deploymentName);

    console.log(`🌐 ${networkName} (chainId ${await hre.getChainId()}) — deployer ${deployer}`);
    console.log(`🚀 ${deploymentName}`);
    console.log(`   forwarder:    ${args.forwarder}`);
    console.log(`   workflowId:   ${args.workflowId}${args.workflowId === ZeroHash ? " (UNPINNED)" : ""}`);
    console.log(`   maxAbsHourly: ${args.maxAbsHourlyRate} (${maxAbsHourlyRateWad} WAD)`);
    console.log(`   changeDelay:  ${args.changeDelaySec}s`);
    console.log(`   owner:        ${owner}${owner === deployer ? " (deployer)" : ""}`);

    const deployment = await hre.deployments.deploy(deploymentName, {
      from: deployer,
      contract: "CreFundingFeed",
      args: [args.forwarder, args.workflowId, maxAbsHourlyRateWad, args.changeDelaySec, args.description, owner],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });

    console.log(`\n✅ ${deploymentName} at ${deployment.address}`);
    console.log(`   Set "receiver": "${deployment.address}" in the workflow's target config and deploy the workflow.`);
    console.log(`   Order book: pass ${deployment.address} as FundingRateOrderBook's indexSource.`);
    console.log(
      `   SwapCore market, after the first report: ${hardhatCmd(networkName)} deploy-cre-feed-adapter --network ${networkName} --feed ${deploymentName} --name ${args.name}`,
    );
  });

task("deploy-cre-feed-adapter", "Deploy a ChainlinkAdapter over a CreFundingFeed that already holds a report")
  .addParam("feed", "CreFundingFeed: 0x-address or artifact name", undefined, types.string)
  .addParam("name", "Deployment-name suffix; artifact is `ChainlinkAdapter_<name>`", undefined, types.string)
  .addOptionalParam("maxAgeSec", "Staleness bound on the feed's settlement time", 3 * 3600, types.int)
  .addOptionalParam(
    "minRate",
    "Saturating floor, annualized decimal; defaults to the feed's -maxAbsHourlyRateWad × 8760",
    undefined,
    types.string,
  )
  .addOptionalParam("sequencerFeed", "L2 sequencer uptime feed (0x0 skips the check)", ZeroAddress, types.string)
  .addOptionalParam("gracePeriodSec", "Wait after sequencer recovery (only with --sequencer-feed)", 0, types.int)
  .setAction(async (args, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    const feedAddress = await resolveAddress(hre, args.feed, "feed");
    const feed = await hre.ethers.getContractAt("CreFundingFeed", feedAddress);

    const [roundId, , , updatedAt] = await feed.latestRoundData();
    if (updatedAt === 0n) {
      throw new Error(
        "The feed has no report yet: the wrapper and createMarket both probe a valid reading. Deliver one first.",
      );
    }
    if (!Number.isInteger(args.maxAgeSec) || args.maxAgeSec <= 0) throw new Error("--max-age-sec must be > 0");
    if (!isAddress(args.sequencerFeed)) throw new Error("--sequencer-feed must be an address");
    if (L2_NETWORKS.has(networkName) && args.sequencerFeed === ZeroAddress) {
      console.log(
        `⚠️  No sequencer uptime feed on L2 '${networkName}' — pass --sequencer-feed from Chainlink's directory`,
      );
    }

    const maxAbsRateWad = (await feed.maxAbsHourlyRateWad()) * HOURS_PER_YEAR;
    const minRateWad = args.minRate === undefined ? -maxAbsRateWad : parseUnits(args.minRate, 18);
    if (minRateWad > 0n) throw new Error("--min-rate must be ≤ 0");

    const deploymentName = `ChainlinkAdapter_${args.name}`;
    await ensureUndeployed(hre, deploymentName);

    console.log(`🌐 ${networkName} — deployer ${deployer}`);
    console.log(`🚀 ${deploymentName} over ${feedAddress} (latest hour ${roundId}, settled ${updatedAt})`);
    console.log(`   maxAge:       ${args.maxAgeSec}s`);
    console.log(`   minRateWad:   ${minRateWad}`);
    console.log(`   sequencer:    ${args.sequencerFeed} (grace ${args.gracePeriodSec}s)`);

    const deployment = await hre.deployments.deploy(deploymentName, {
      from: deployer,
      contract: "ChainlinkAdapter",
      args: [feedAddress, args.maxAgeSec, args.sequencerFeed, args.gracePeriodSec, minRateWad],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });

    console.log(`\n✅ ${deploymentName} at ${deployment.address}`);
    console.log(
      `   then: ${hardhatCmd(networkName)} deploy-upgradable-wrapper --network ${networkName} --kind rate --name ${args.name} ` +
        `--downstream ${deploymentName}   (no --require-non-negative: funding can be negative)`,
    );
  });

task("set-cre-checkpoint-target", "One-shot: wire the SpotRate market each CreFundingFeed report checkpoints")
  .addParam("feed", "CreFundingFeed: 0x-address or artifact name", undefined, types.string)
  .addParam("marketId", "bytes32 market ID whose reference oracle fronts this feed", undefined, types.string)
  .addOptionalParam("swapCore", "SwapCore (protocol store): 0x-address or artifact name", "SwapCore", types.string)
  .setAction(async (args, hre) => {
    if (!isBytes32(args.marketId)) throw new Error("--market-id must be a 0x-prefixed bytes32");
    const feedAddress = await resolveAddress(hre, args.feed, "feed");
    const swapCoreAddress = await resolveAddress(hre, args.swapCore, "swap-core");
    const feed = await hre.ethers.getContractAt("CreFundingFeed", feedAddress);
    const swapCore = await hre.ethers.getContractAt("SwapCore", swapCoreAddress);

    const existing = await feed.checkpointTarget();
    if (existing !== ZeroAddress) throw new Error(`Checkpoint target already set to ${existing} (one-shot)`);

    // The checkpoint only helps if this market's reference oracle actually reads this feed:
    // market.referenceRateOracle → wrapper.downstream() → adapter.feed() must end at the feed.
    const market = await swapCore.markets(args.marketId);
    const refOracle: string = market[1];
    if (refOracle === ZeroAddress) throw new Error(`No market ${args.marketId} on ${swapCoreAddress}`);
    const wrapper = await hre.ethers.getContractAt("UpgradableRateOracle", refOracle);
    const adapter = await hre.ethers.getContractAt("ChainlinkAdapter", await wrapper.downstream());
    const adapterFeed = await adapter.feed();
    if (adapterFeed.toLowerCase() !== feedAddress.toLowerCase()) {
      throw new Error(
        `Market reference ${refOracle} → adapter ${await adapter.getAddress()} reads ${adapterFeed}, not ${feedAddress}`,
      );
    }
    const [, , convention] = await swapCore.getOracleIndexData(refOracle);
    if (convention !== SPOT_RATE)
      throw new Error(`Reference oracle convention is ${convention}; expected SpotRate (1)`);

    const [signer] = await hre.ethers.getSigners();
    const owner = await feed.owner();
    console.log(
      `✔ market ${args.marketId}: reference ${refOracle} → adapter ${await adapter.getAddress()} → feed ${feedAddress}`,
    );

    if (owner.toLowerCase() !== (await signer.getAddress()).toLowerCase()) {
      const data = feed.interface.encodeFunctionData("setCheckpointTarget", [swapCoreAddress, args.marketId]);
      console.log(`ℹ️  Feed owner is ${owner}; submit from it:\n   to:   ${feedAddress}\n   data: ${data}`);
      return;
    }
    const tx = await feed.setCheckpointTarget(swapCoreAddress, args.marketId);
    await tx.wait();
    console.log(`✅ Checkpoint target set (tx ${tx.hash})`);
  });
