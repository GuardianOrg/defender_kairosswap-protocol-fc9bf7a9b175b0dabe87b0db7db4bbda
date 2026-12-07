import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { isAddress } from "ethers";

/**
 * Deploys QuestPrizes (contracts/quests) for the Horizon Quest: winners claim their USDC from it until
 * 1 Jan 2027 00:00 UTC, then the owner withdraws what is left. Run explicitly:
 *
 *   pnpm deploy:quest-prizes                     # mainnet, with the deployer's key (runHardhatDeployWithPK)
 *   QUEST_PRIZES_TOKEN=<mock> pnpm hardhat deploy --network sepolia --deploy-scripts deploy/quests --tags QuestPrizes
 *
 * Owner: QUEST_PRIZES_OWNER, or the deployer. The token is USDC on mainnet; elsewhere set QUEST_PRIZES_TOKEN.
 *
 * After deploying:
 *   1. Run the final calc (packages/nextjs: `competition --final … --out ./horizon-results`).
 *   2. Build the winners' tree for this deployment (packages/nextjs: `quest:prizes-tree`), which prints the
 *      root and the total, and publish the tree file it writes with the app.
 *   3. Transfer the prize money (at least the total) to the contract.
 *   4. Owner: setRoot(root, total). It refuses until the contract holds the total, and can only be set once.
 *   5. Regenerate the frontend ABIs (generateTsAbis) so deployedContracts carries QuestPrizes.
 */
const CLAIM_DEADLINE = 1_798_761_600; // Fri 1 Jan 2027 00:00 UTC
const USDC_BY_CHAIN: Record<string, string> = {
  "1": "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
};

const deployQuestPrizes: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const chainId = await hre.getChainId();

  const token = process.env.QUEST_PRIZES_TOKEN ?? USDC_BY_CHAIN[chainId];
  if (!token || !isAddress(token)) {
    throw new Error(`No prize token for chain ${chainId}: set QUEST_PRIZES_TOKEN to an ERC20 address`);
  }
  const owner = process.env.QUEST_PRIZES_OWNER ?? deployer;
  if (!isAddress(owner)) throw new Error(`QUEST_PRIZES_OWNER is not an address: ${owner}`);

  console.log("🚀 Deploying QuestPrizes...");
  console.log("   Token:    ", token);
  console.log("   Owner:    ", owner);
  console.log("   Deadline: ", new Date(CLAIM_DEADLINE * 1000).toISOString());

  await hre.deployments.deploy("QuestPrizes", {
    from: deployer,
    args: [token, owner, CLAIM_DEADLINE],
    log: true,
    autoMine: true,
  });
};

export default deployQuestPrizes;
deployQuestPrizes.tags = ["QuestPrizes"];
