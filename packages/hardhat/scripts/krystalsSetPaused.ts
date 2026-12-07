/**
 * Pauses or unpauses claims on the KrystalsDistributor deployment. Idempotent. Run as its owner:
 *
 *   KRYSTALS_PAUSED=false TS_NODE_TRANSPILE_ONLY=1 pnpm run deploy run scripts/krystalsSetPaused.ts --network base
 *
 * Unpause only after checking the current root: the tree it names is published, its total matches
 * the chain, and sample claims succeed.
 */
import { ethers, deployments } from "hardhat";

const DISTRIBUTOR_ABI = [
  "function owner() view returns (address)",
  "function paused() view returns (bool)",
  "function merkleRoot() view returns (bytes32)",
  "function totalCumulative() view returns (uint256)",
  "function pause()",
  "function unpause()",
];

async function main() {
  const wanted = process.env.KRYSTALS_PAUSED;
  if (wanted !== "true" && wanted !== "false") throw new Error("KRYSTALS_PAUSED must be true or false");
  const [signer] = await ethers.getSigners();
  const address = (await deployments.get("KrystalsDistributor")).address;
  const distributor = new ethers.Contract(address, DISTRIBUTOR_ABI, signer);

  const owner = await distributor.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`signer ${signer.address} is not the distributor owner ${owner}`);
  }
  console.log(
    `distributor ${address}: root ${await distributor.merkleRoot()}, total ${await distributor.totalCumulative()}`,
  );
  const pause = wanted === "true";
  if ((await distributor.paused()) === pause) {
    console.log(`already ${pause ? "paused" : "unpaused"}; nothing to do`);
    return;
  }
  const tx = pause ? await distributor.pause() : await distributor.unpause();
  console.log(`${pause ? "pause" : "unpause"}() tx: ${tx.hash}`);
  await tx.wait();
  console.log(`paused: ${await distributor.paused()}`);
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
