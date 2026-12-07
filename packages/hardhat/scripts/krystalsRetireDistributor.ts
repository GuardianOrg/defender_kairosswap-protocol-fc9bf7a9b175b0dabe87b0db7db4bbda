/**
 * Stops a KrystalsDistributor from minting by removing it as a KTK minter, so every claim() through
 * it reverts. Idempotent. Run as the KTK owner (the deployer):
 *
 *   KRYSTALS_RETIRE=0x... TS_NODE_TRANSPILE_ONLY=1 pnpm run deploy run scripts/krystalsRetireDistributor.ts --network base
 *
 * Undo with krystalsWireMinters.ts while that address is still the KrystalsDistributor deployment.
 */
import { ethers, deployments } from "hardhat";

const KTK_ABI = [
  "function owner() view returns (address)",
  "function isApprovedMinter(address) view returns (bool)",
  "function removeApprovedMinter(address)",
];

async function main() {
  const target = process.env.KRYSTALS_RETIRE;
  if (!target || !ethers.isAddress(target)) throw new Error("KRYSTALS_RETIRE must be the distributor address");
  const [signer] = await ethers.getSigners();
  const ktk = new ethers.Contract((await deployments.get("KairosTimeKrystals")).address, KTK_ABI, signer);

  const owner = await ktk.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`signer ${signer.address} is not the KTK owner ${owner}`);
  }
  if (!(await ktk.isApprovedMinter(target))) {
    console.log(`${target} is not a KTK minter; nothing to do`);
    return;
  }
  const tx = await ktk.removeApprovedMinter(target);
  console.log(`removeApprovedMinter(${target}) tx: ${tx.hash}`);
  await tx.wait();
  console.log(`${target} minter: ${await ktk.isApprovedMinter(target)}`);
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
