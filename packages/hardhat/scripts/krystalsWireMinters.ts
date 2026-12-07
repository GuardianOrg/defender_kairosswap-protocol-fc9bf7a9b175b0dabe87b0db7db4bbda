/**
 * Makes KrystalsDistributor the only KTK minter on this network. Idempotent: every step checks
 * the chain first and is skipped when already done. Run as the KTK owner (the deployer):
 *
 *   TS_NODE_TRANSPILE_ONLY=1 pnpm run deploy run scripts/krystalsWireMinters.ts --network base
 *
 * 1. Pause every retired Klaim contract (v1 0x7A42…d740, v2 0x30ff…b6f5) that is still claimable.
 * 2. Remove each of them as a KTK minter.
 * 3. Approve the KrystalsDistributor deployment as a KTK minter.
 * Finally it lists every minter the indexer has seen with its on-chain status, so nothing else is left.
 */
import { ethers, deployments, network as hardhatNetwork } from "hardhat";

const RETIRED_KLAIMS: Record<string, string[]> = {
  base: ["0x7A429D05Dd08471C364C4532F3FA15d4696Ad740", "0x30ff7136fe6d3730ab44ce204ca2cb56d9f9b6f5"],
};

const KTK_ABI = [
  "function owner() view returns (address)",
  "function isApprovedMinter(address) view returns (bool)",
  "function addApprovedMinter(address)",
  "function removeApprovedMinter(address)",
  "function mintingEnabled() view returns (bool)",
];
const KLAIM_ABI = [
  "function paused() view returns (bool)",
  "function pauseClaiming()",
  "function owner() view returns (address)",
];

async function main() {
  const network = hardhatNetwork.name;
  const [signer] = await ethers.getSigners();
  const ktkAddress = (await deployments.get("KairosTimeKrystals")).address;
  const distributor = (await deployments.get("KrystalsDistributor")).address;
  const ktk = new ethers.Contract(ktkAddress, KTK_ABI, signer);

  const owner = await ktk.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`signer ${signer.address} is not the KTK owner ${owner}`);
  }
  console.log(`KTK ${ktkAddress} on ${network}, owner ${owner}; distributor ${distributor}`);

  for (const address of RETIRED_KLAIMS[network] ?? []) {
    const klaim = new ethers.Contract(address, KLAIM_ABI, signer);
    if (await klaim.paused()) {
      console.log(`  ${address}: already paused`);
    } else {
      const tx = await klaim.pauseClaiming();
      await tx.wait(1);
      console.log(`  ${address}: paused (${tx.hash})`);
    }
    if (await ktk.isApprovedMinter(address)) {
      const tx = await ktk.removeApprovedMinter(address);
      await tx.wait(1);
      console.log(`  ${address}: removed as KTK minter (${tx.hash})`);
    } else {
      console.log(`  ${address}: not a KTK minter`);
    }
  }

  if (await ktk.isApprovedMinter(distributor)) {
    console.log(`  distributor: already a KTK minter`);
  } else {
    const tx = await ktk.addApprovedMinter(distributor);
    await tx.wait(1);
    console.log(`  distributor: approved as KTK minter (${tx.hash})`);
  }

  console.log(`mintingEnabled: ${await ktk.mintingEnabled()}`);
  for (const address of [...(RETIRED_KLAIMS[network] ?? []), distributor]) {
    console.log(`  isApprovedMinter(${address}) = ${await ktk.isApprovedMinter(address)}`);
  }
}

main().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
