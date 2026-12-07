import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { isAddress } from "ethers";

/**
 * Deploys QuestPrizes (contracts/quests) for the Playbook Quest, under its own deployment name so the Horizon
 * Quest's (`QuestPrizes`, 01_deploy_quest_prizes.ts, claims still open) is never touched. Winners claim their USDC
 * until PLAYBOOK_CLAIM_DEADLINE, then the owner withdraws what is left. Its own tag, so `--tags QuestPrizes` never
 * runs it. Run explicitly:
 *
 *   PLAYBOOK_CLAIM_DEADLINE=<unix seconds> pnpm deploy:playbook-quest-prizes   # mainnet, deployer's key
 *   PLAYBOOK_CLAIM_DEADLINE=<unix> QUEST_PRIZES_TOKEN=<mock> pnpm hardhat deploy --network sepolia \
 *     --deploy-scripts deploy/quests --tags PlaybookQuestPrizes
 *
 * Owner: QUEST_PRIZES_OWNER, or the deployer. The token is USDC on mainnet; elsewhere set QUEST_PRIZES_TOKEN. The prizes
 * tree (packages/nextjs `quest:prizes-tree --quest playbook`) reads the same PLAYBOOK_CLAIM_DEADLINE, so the winner
 * sheet shows the deadline this deploy sets. After deploying, follow packages/nextjs/scripts/questPlaybookFinal.md.
 */
const DEPLOYMENT_NAME = "PlaybookQuestPrizes";
const USDC_BY_CHAIN: Record<string, string> = {
  "1": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
};

const deployPlaybookQuestPrizes: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const chainId = await hre.getChainId();

  const raw = process.env.PLAYBOOK_CLAIM_DEADLINE;
  const deadline = Number(raw);
  if (!raw || !Number.isInteger(deadline) || deadline <= Math.floor(Date.now() / 1000)) {
    throw new Error(`PLAYBOOK_CLAIM_DEADLINE must be a future unix time in seconds (got ${raw ?? "nothing"})`);
  }
  const token = process.env.QUEST_PRIZES_TOKEN ?? USDC_BY_CHAIN[chainId];
  if (!token || !isAddress(token)) {
    throw new Error(`No prize token for chain ${chainId}: set QUEST_PRIZES_TOKEN to an ERC20 address`);
  }
  const owner = process.env.QUEST_PRIZES_OWNER ?? deployer;
  if (!isAddress(owner)) throw new Error(`QUEST_PRIZES_OWNER is not an address: ${owner}`);

  console.log(`🚀 Deploying QuestPrizes as ${DEPLOYMENT_NAME}...`);
  console.log("   Token:    ", token);
  console.log("   Owner:    ", owner);
  console.log("   Deadline: ", new Date(deadline * 1000).toISOString());

  await hre.deployments.deploy(DEPLOYMENT_NAME, {
    contract: "QuestPrizes",
    from: deployer,
    args: [token, owner, deadline],
    log: true,
    autoMine: true,
  });
};

export default deployPlaybookQuestPrizes;
deployPlaybookQuestPrizes.tags = [DEPLOYMENT_NAME];
