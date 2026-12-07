import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { isAddress, parseUnits } from "ethers";

/**
 * Deploys KrystalsDistributor (contracts/krystals): the cumulative merkle claim that mints KTK for
 * Season 1. It lives next to KTK (Base for prod, Sepolia for dev). Run explicitly; no network's
 * default deploy folders include this one:
 *
 *   KRYSTALS_DISTRIBUTOR_ROOT_POSTER=<krystals lambda KMS address> \
 *     pnpm hardhat deploy --network sepolia --deploy-scripts deploy/krystals --tags KrystalsDistributor
 *
 * The root poster publishes roots and can do nothing else; on a live network it must be the krystals
 * lambda's KMS signer (packages/lambdas/krystals). The script refuses to run without it.
 * The owner (KRYSTALS_DISTRIBUTOR_OWNER, required on a live network) pauses and unpauses claims and
 * replaces the root poster; ownership moves in two steps. The contract deploys paused: the owner
 * unpauses once the first root has been checked.
 *
 * maxTotalCumulative (immutable) = the 21B season cap less the KTK already minted elsewhere, read
 * from KTK.totalSupply() at deploy. Nothing can ever be minted through the distributor beyond it,
 * whoever holds the owner key.
 *
 * After deploying:
 *   1. KTK owner: retire KlaimKrystals v1 (pauseClaiming, removeApprovedMinter), then
 *      KTK.addApprovedMinter(distributor).
 *   2. Set the distributor address in the krystals lambda's secret and deploy the lambda.
 *   3. Regenerate the frontend ABIs (generateTsAbis) so deployedContracts carries KrystalsDistributor.
 */
const SEASON_CAP = parseUnits("21000000000", 18);

const deployKrystalsDistributor: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get, read } = hre.deployments;

  const krystals = await get("KairosTimeKrystals");
  const configuredPoster = process.env.KRYSTALS_DISTRIBUTOR_ROOT_POSTER;
  if (hre.network.live && !configuredPoster) {
    throw new Error(
      "KRYSTALS_DISTRIBUTOR_ROOT_POSTER must be set (the krystals lambda's KMS address) on a live network",
    );
  }
  if (configuredPoster && !isAddress(configuredPoster)) {
    throw new Error(`KRYSTALS_DISTRIBUTOR_ROOT_POSTER is not an address: ${configuredPoster}`);
  }
  const rootPoster = configuredPoster ?? deployer;
  const configuredOwner = process.env.KRYSTALS_DISTRIBUTOR_OWNER;
  if (hre.network.live && !configuredOwner) {
    throw new Error("KRYSTALS_DISTRIBUTOR_OWNER must be set (the wallet that pauses claims) on a live network");
  }
  if (configuredOwner && !isAddress(configuredOwner)) {
    throw new Error(`KRYSTALS_DISTRIBUTOR_OWNER is not an address: ${configuredOwner}`);
  }
  const owner = configuredOwner ?? deployer;

  // hardhat-deploy returns a BigNumber-like value; normalise to a native bigint.
  const existingSupply = BigInt((await read("KairosTimeKrystals", "totalSupply")).toString());
  if (existingSupply >= SEASON_CAP) throw new Error(`KTK supply ${existingSupply} already at or above the cap`);
  const maxTotalCumulative = SEASON_CAP - existingSupply;

  console.log("🚀 Deploying KrystalsDistributor...");
  console.log("   KTK:                ", krystals.address);
  console.log("   Owner:              ", owner);
  console.log("   Root poster:        ", rootPoster);
  console.log("   KTK supply now:     ", existingSupply.toString());
  console.log("   maxTotalCumulative: ", maxTotalCumulative.toString());

  await deploy("KrystalsDistributor", {
    from: deployer,
    args: [krystals.address, owner, rootPoster, maxTotalCumulative],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });

  const distributor = await get("KrystalsDistributor");
  console.log("✅ Deployed KrystalsDistributor at:", distributor.address);
  console.log("   Next: KTK owner retires any previous distributor (scripts/krystalsRetireDistributor.ts),");
  console.log("         then runs scripts/krystalsWireMinters.ts to approve this one.");
  console.log("   Claims stay paused until the owner calls unpause().");
};

export default deployKrystalsDistributor;

deployKrystalsDistributor.tags = ["KrystalsDistributor"];
deployKrystalsDistributor.skip = async (hre: HardhatRuntimeEnvironment) =>
  (await hre.deployments.getOrNull("KairosTimeKrystals")) === null;
