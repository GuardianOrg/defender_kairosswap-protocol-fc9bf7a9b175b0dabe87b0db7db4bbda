/**
 * Quest prizes: build the QuestPrizes claim tree from a quest's final calc and write the file the app's winner sheet
 * reads.
 *
 *   pnpm --filter @se-2/nextjs quest:prizes-tree --results ./horizon-results --contract 0xQuestPrizes
 *   PLAYBOOK_CLAIM_DEADLINE=<unix> pnpm --filter @se-2/nextjs quest:prizes-tree --quest playbook \
 *     --results ./playbook-results --contract 0xPlaybookQuestPrizes
 *
 * --quest horizon (the default) or playbook picks the quest: its config id, claim deadline, raffle (Horizon's; the
 * Playbook Quest has none) and the file it writes. Reads `awards.csv` and `summary.json` from --results (written by
 * `competition --final … --out`, or `quest:playbook-final --final … --out`). Refuses a calc that isn't final, is for
 * another quest or, for a quest with a raffle, drew none (its winners are paid from the same contract), and checks that
 * the awards add up to the summary's payouts. Writes
 * the quest's prizes file under public/ (or --out) and prints the root and total for `setRoot(root, total)`. Commit
 * the file so the app ships it.
 *
 * The claim deadline must be the deployment's: Horizon's as deployed (deploy/quests/01_deploy_quest_prizes.ts), the
 * Playbook Quest's from PLAYBOOK_CLAIM_DEADLINE, the env var its deploy reads (02_deploy_playbook_quest_prizes.ts),
 * checked against the deployment file when it is on disk.
 *
 * Options: --chain-id (default 1), --out.
 */
import { CATEGORY_ORDER, HORIZON_QUEST } from "../utils/competition";
import {
  HORIZON_QUEST_PRIZES,
  PLAYBOOK_QUEST_PRIZES,
  type PrizeCategory,
  type QuestPrizesDescriptor,
  buildQuestPrizes,
  parseAwardsCsv,
} from "../utils/questPrizes";
import { PLAYBOOK_CATEGORIES } from "../utils/quests/playbookFinal";
import { PLAYBOOK_QUEST } from "../utils/quests/playbookQuest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Address, formatUnits, getAddress, isAddress } from "viem";

/** Fri 1 Jan 2027 00:00 UTC, as deployed (packages/hardhat/deploy/quests/01_deploy_quest_prizes.ts). */
const CLAIM_DEADLINE = 1_798_761_600;
/** hardhat-deploy's folder for each chain the prizes are paid on. */
const DEPLOYMENT_NETWORK: Record<number, string> = { 1: "mainnet" };

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

interface QuestTree {
  prizes: QuestPrizesDescriptor;
  categories: readonly PrizeCategory[];
  /** The raffle's winners; null for a quest without one. */
  raffleWinners: number | null;
  claimDeadline: () => number;
}

/** The Playbook Quest's deadline: the env var its deploy reads, matched to the deployment's when it is on disk. */
const playbookDeadline = (chainId: number, contract: string): number => {
  const raw = process.env.PLAYBOOK_CLAIM_DEADLINE;
  const deadline = Number(raw);
  if (!raw || !Number.isInteger(deadline) || deadline <= 0)
    throw new Error("Set PLAYBOOK_CLAIM_DEADLINE (unix seconds), as passed to the PlaybookQuestPrizes deploy");
  const network = DEPLOYMENT_NETWORK[chainId];
  const file = network && join("..", "hardhat", "deployments", network, `${PLAYBOOK_QUEST_PRIZES.deploymentName}.json`);
  if (file && existsSync(file)) {
    const deployment = JSON.parse(readFileSync(file, "utf8")) as { address: string; args?: unknown[] };
    if (getAddress(deployment.address) !== getAddress(contract))
      throw new Error(
        `--contract ${contract} is not the ${PLAYBOOK_QUEST_PRIZES.deploymentName} deployment ${deployment.address}`,
      );
    if (Number(deployment.args?.[2]) !== deadline)
      throw new Error(`PLAYBOOK_CLAIM_DEADLINE ${deadline} is not the deployment's ${String(deployment.args?.[2])}`);
  }
  return deadline;
};

function main() {
  const questId = opt("quest") ?? HORIZON_QUEST.id;
  const results = opt("results");
  const contract = opt("contract");
  if (!results) throw new Error("--results <dir from the final calc's --out> is required");
  if (!contract || !isAddress(contract, { strict: false }))
    throw new Error("--contract <QuestPrizes address> is required");
  const chainId = Number(opt("chain-id") ?? 1);
  const quests: Record<string, QuestTree> = {
    [HORIZON_QUEST.id]: {
      prizes: HORIZON_QUEST_PRIZES,
      categories: [...CATEGORY_ORDER, "raffle"],
      raffleWinners: HORIZON_QUEST.raffle.winners,
      claimDeadline: () => CLAIM_DEADLINE,
    },
    [PLAYBOOK_QUEST.id]: {
      prizes: PLAYBOOK_QUEST_PRIZES,
      categories: PLAYBOOK_CATEGORIES,
      raffleWinners: null,
      claimDeadline: () => playbookDeadline(chainId, contract),
    },
  };
  const quest = quests[questId];
  if (!quest) throw new Error(`--quest must be one of ${Object.keys(quests).join(", ")}`);
  const out = opt("out") ?? `public${quest.prizes.prizesUrl}`;
  const claimDeadline = quest.claimDeadline();

  const summary = JSON.parse(readFileSync(join(results, "summary.json"), "utf8")) as {
    quest: string;
    final: boolean;
    pending: number;
    /** Horizon's raffle draw (a note), or null when none was drawn. The Playbook Quest's summary has none. */
    raffle?: unknown;
    payouts: Record<string, number>;
  };
  if (summary.quest !== quest.prizes.quest)
    throw new Error(`summary.json is for quest ${summary.quest}, not ${quest.prizes.quest} (--quest)`);
  if (!summary.final) throw new Error("summary.json is not a final calc: run the final calc with --final");
  // The raffle winners are paid from the same contract: a calc without the draw would leave them out of the tree.
  if (quest.raffleWinners !== null && !summary.raffle) {
    throw new Error(
      "summary.json has no raffle draw: re-run the final calc with the raffle (see its header for the flags)",
    );
  }
  if (summary.pending > 0) console.warn(`⚠ The final calc scored ${summary.pending} pending valuation(s) as $0.`);

  const awards = parseAwardsCsv(readFileSync(join(results, "awards.csv"), "utf8"));
  const foreign = awards.filter(a => !quest.categories.includes(a.category));
  if (foreign.length > 0) throw new Error(`awards.csv has prizes ${questId} doesn't pay: ${foreign[0].category}`);
  const raffleWinners = awards.filter(a => a.category === "raffle").length;
  if (quest.raffleWinners !== null && raffleWinners !== quest.raffleWinners) {
    console.warn(`⚠ ${raffleWinners} raffle winner(s) drawn, the quest promises ${quest.raffleWinners}.`);
  }
  const file = buildQuestPrizes(awards, {
    quest: quest.prizes.quest,
    chainId,
    contract: contract as Address,
    claimDeadline,
  });

  // The awards must be exactly the payouts the calc reported, wallet by wallet.
  const payouts = new Map(Object.entries(summary.payouts).map(([k, v]) => [k.toLowerCase(), v]));
  for (const [account, claim] of Object.entries(file.claims)) {
    const usd = Number(formatUnits(BigInt(claim.cumulative), 6));
    if (Math.abs((payouts.get(account) ?? 0) - usd) > 0.005) {
      throw new Error(`${account}: awards add up to $${usd}, summary.json pays $${payouts.get(account) ?? 0}`);
    }
  }
  if (payouts.size !== Object.keys(file.claims).length) {
    throw new Error(`summary.json pays ${payouts.size} wallets, awards.csv ${Object.keys(file.claims).length}`);
  }

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`);
  console.log(`${Object.keys(file.claims).length} winners, $${formatUnits(BigInt(file.total), 6)} in prizes`);
  console.log(`Wrote ${out}`);
  console.log(`\nFund the contract with at least ${file.total} USDC units, then the owner calls:`);
  console.log(`  setRoot(${file.root}, ${file.total})`);
}

try {
  main();
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
