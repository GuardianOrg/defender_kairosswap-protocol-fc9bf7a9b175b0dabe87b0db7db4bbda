/**
 * Funds a quest's QuestPrizes deployment and sets its root from the published prizes file. Idempotent: tops the
 * balance up to QUEST_PRIZES_FUND_USD (default: the file's total), then sets the root; once a root is set it does
 * nothing. QUEST_PRIZES_DEPLOYMENT names the deployment (default QuestPrizes, the Horizon Quest's;
 * PlaybookQuestPrizes for the Playbook Quest). Run as the owner:
 *
 *   QUEST_PRIZES_FILE=../nextjs/public/quests/horizon-prizes.json QUEST_PRIZES_FUND_USD=1000 \
 *     TS_NODE_TRANSPILE_ONLY=1 pnpm run deploy run scripts/questPrizesFund.ts --network mainnet
 *
 * Whatever is funded above the total stays in the contract until the owner withdraws it after the deadline.
 */
import { readFileSync } from "node:fs";
import { deployments, ethers } from "hardhat";

const PRIZES_ABI = [
  "function owner() view returns (address)",
  "function token() view returns (address)",
  "function merkleRoot() view returns (bytes32)",
  "function totalPrizes() view returns (uint256)",
  "function setRoot(bytes32 root, uint256 total)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

async function main() {
  const path = process.env.QUEST_PRIZES_FILE;
  if (!path) throw new Error("Set QUEST_PRIZES_FILE to the prizes file quest:prizes-tree wrote");
  const file = JSON.parse(readFileSync(path, "utf8")) as { contract: string; root: string; total: string };

  const [signer] = await ethers.getSigners();
  const deploymentName = process.env.QUEST_PRIZES_DEPLOYMENT || "QuestPrizes";
  const address = (await deployments.get(deploymentName)).address;
  if (address.toLowerCase() !== file.contract.toLowerCase()) {
    throw new Error(`prizes file is for ${file.contract}, the ${deploymentName} deployment is ${address}`);
  }
  const prizes = new ethers.Contract(address, PRIZES_ABI, signer);
  const owner = await prizes.owner();
  if (owner.toLowerCase() !== signer.address.toLowerCase()) {
    throw new Error(`signer ${signer.address} is not the QuestPrizes owner ${owner}`);
  }
  const token = new ethers.Contract(await prizes.token(), ERC20_ABI, signer);
  const decimals = Number(await token.decimals());
  const total = BigInt(file.total);
  const fund = process.env.QUEST_PRIZES_FUND_USD
    ? ethers.parseUnits(process.env.QUEST_PRIZES_FUND_USD, decimals)
    : total;
  if (fund < total)
    throw new Error(`QUEST_PRIZES_FUND_USD is below the prizes' total ${ethers.formatUnits(total, decimals)}`);

  // An initialized distribution is never funded again: once winners claim, the balance is meant to fall below the
  // fund, and topping it up would lock the paid amounts in the contract until the deadline.
  const current: string = await prizes.merkleRoot();
  if (current !== ethers.ZeroHash) {
    if (current.toLowerCase() !== file.root.toLowerCase())
      throw new Error(`a different root is already set: ${current}`);
    console.log(`root already set: ${current}; nothing to do`);
    return;
  }

  const balance: bigint = await token.balanceOf(address);
  if (balance < fund) {
    const topUp = fund - balance;
    const own: bigint = await token.balanceOf(signer.address);
    if (own < topUp) {
      throw new Error(
        `owner holds ${ethers.formatUnits(own, decimals)}, the top-up needs ${ethers.formatUnits(topUp, decimals)}`,
      );
    }
    const tx = await token.transfer(address, topUp);
    console.log(`transfer ${ethers.formatUnits(topUp, decimals)} to ${address}: ${tx.hash}`);
    await tx.wait();
  } else {
    console.log(`contract already holds ${ethers.formatUnits(balance, decimals)}; no transfer`);
  }

  const tx = await prizes.setRoot(file.root, total);
  console.log(`setRoot(${file.root}, ${total}): ${tx.hash}`);
  await tx.wait();
  console.log(`claims are open: ${ethers.formatUnits(total, decimals)} across the winners`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
