import { CATEGORY_ORDER, type CategoryId, HORIZON_QUEST } from "./competition";
import { type KrystalsClaim, auditKrystalsTree, buildKrystalsTree } from "./krystals/merkle";
import { PLAYBOOK_CATEGORIES, type PlaybookCategory } from "./quests/playbookFinal";
import { PLAYBOOK_QUEST } from "./quests/playbookQuest";
import { type Address, type Hex, getAddress, parseUnits } from "viem";

/**
 * A quest's prizes as QuestPrizes (packages/hardhat/contracts/quests) pays them: one claim per winning wallet, its
 * total in USDC units, against a merkle root of `(account, amount)`. The leaf is KrystalsDistributor's
 * `(chainid, contract, account, amount)`, so the tree is built by the same code (`krystals/merkle.ts`), with the
 * prize contract as its domain and each wallet's total as its "cumulative".
 *
 * The file is built once from the final calc's awards (`scripts/questPrizesTree.ts`) and published with the app,
 * where the winner sheet reads it. It holds the winners and their prizes, which their claims make public anyway.
 *
 * Pure and import-light so `questPrizes.test.ts` runs under plain tsx.
 */

export const QUEST_PRIZES_FORMAT = "kairos-quest-prizes-v1";
/** USDC's decimals: prizes are paid in it. */
export const PRIZE_DECIMALS = 6;

/** A prize category of any quest: the Horizon Quest's (`competition.ts`) or the Playbook Quest's (`playbookFinal.ts`). */
export type PrizeCategory = CategoryId | "raffle" | PlaybookCategory;

/** How a prize reads to its winner. */
export const PRIZE_LABELS: Readonly<Record<PrizeCategory, string>> = {
  pnl: "Top P/L",
  committed: "Most committed",
  holders: "Long-dated holders pool",
  loser: "Booby prize",
  points: "Points",
  "playbook-club": `All ${PLAYBOOK_QUEST.tasks.length} quests done`,
  "streak-club": "A 24h prediction every day",
  raffle: "Raffle",
};

/** Display order across quests: each quest's prize table (P/L, which both quests pay, once), the raffle last. */
export const PRIZE_ORDER: readonly PrizeCategory[] = [
  ...new Set<PrizeCategory>([...CATEGORY_ORDER, ...PLAYBOOK_CATEGORIES, "raffle"]),
];

/** Prizes awarded by place, shown with their rank; pools, clubs and draws aren't. */
export const isPlacedPrize = (category: PrizeCategory): boolean =>
  category === "pnl" || category === "committed" || category === "loser" || category === "points";

export interface QuestPrize {
  category: PrizeCategory;
  /** Place in a ranked category; null for the holders pool and the clubs; the draw position for a raffle. */
  rank: number | null;
  usd: number;
}

/** One award as the final calcs write it (awards.csv), any quest's. */
export interface QuestAward extends QuestPrize {
  trader: string;
}

/**
 * Where a quest's prizes live: its published file (written by `scripts/questPrizesTree.ts` to public/) and the
 * QuestPrizes deployment it was built for (the name in deployedContracts). The claim hook and sheet take one.
 */
export interface QuestPrizesDescriptor {
  /** The config id, which the file's `quest` must match. */
  quest: string;
  name: string;
  prizesUrl: string;
  deploymentName: string;
  /** The feedback-call bonus the claim sheet offers its winners, USD; none for a quest whose rules don't promise one. */
  feedbackCallUsd?: number;
}

export const HORIZON_QUEST_PRIZES: QuestPrizesDescriptor = {
  quest: HORIZON_QUEST.id,
  name: HORIZON_QUEST.name,
  prizesUrl: "/quests/horizon-prizes.json",
  deploymentName: "QuestPrizes",
  feedbackCallUsd: 25,
};

export const PLAYBOOK_QUEST_PRIZES: QuestPrizesDescriptor = {
  quest: PLAYBOOK_QUEST.id,
  name: PLAYBOOK_QUEST.name,
  prizesUrl: "/quests/playbook-prizes.json",
  deploymentName: "PlaybookQuestPrizes",
};

export interface QuestPrizesFile {
  format: typeof QUEST_PRIZES_FORMAT;
  quest: string;
  chainId: number;
  contract: Address;
  /** Unix seconds: claims are open strictly before it. */
  claimDeadline: number;
  root: Hex;
  /** Sum of every winner's amount, USDC units, as passed to `setRoot`. Decimal string. */
  total: string;
  /** Keyed by lowercased winner: its total in USDC units ("cumulative") and proof. */
  claims: Record<string, KrystalsClaim>;
  /** Keyed by lowercased winner: each prize it won. */
  prizes: Record<string, QuestPrize[]>;
}

const isPrizeCategory = (category: string): category is PrizeCategory => Object.hasOwn(PRIZE_LABELS, category);

/** Awards as `awardsCsv` writes them ("Category,Rank,Trader,USD"). */
export function parseAwardsCsv(csv: string): QuestAward[] {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  if (header !== "Category,Rank,Trader,USD") throw new Error(`Unexpected awards header: ${header}`);
  return lines.map(line => {
    const [category, rank, trader, usd] = line.split(",");
    const value = Number(usd);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Bad award amount: ${line}`);
    if (!isPrizeCategory(category)) throw new Error(`Unknown prize category: ${line}`);
    return {
      category,
      rank: rank ? Number(rank) : null,
      trader: getAddress(trader).toLowerCase(),
      usd: value,
    };
  });
}

/** Dollars to USDC units, exact to the cent (awards are paid in whole cents). */
const toUnits = (usd: number) => parseUnits(usd.toFixed(2), PRIZE_DECIMALS);

/** Build the published prizes file: one leaf per winner, its prizes summed. Throws if the tree doesn't audit clean. */
export function buildQuestPrizes(
  awards: readonly QuestAward[],
  {
    quest,
    chainId,
    contract,
    claimDeadline,
  }: { quest: string; chainId: number; contract: Address; claimDeadline: number },
): QuestPrizesFile {
  const prizes: Record<string, QuestPrize[]> = {};
  const totals = new Map<string, bigint>();
  for (const a of awards) {
    const account = getAddress(a.trader).toLowerCase();
    (prizes[account] ??= []).push({ category: a.category, rank: a.rank, usd: Number(a.usd.toFixed(2)) });
    totals.set(account, (totals.get(account) ?? 0n) + toUnits(a.usd));
  }
  const tree = buildKrystalsTree(
    { chainId, distributor: contract },
    [...totals].map(([account, amount]) => ({ account: account as Address, cumulative: amount })),
  );
  const problems = auditKrystalsTree(tree);
  if (problems.length > 0) throw new Error(`Prize tree does not audit clean: ${problems.join("; ")}`);
  return {
    format: QUEST_PRIZES_FORMAT,
    quest,
    chainId,
    contract: getAddress(contract),
    claimDeadline,
    root: tree.root,
    total: tree.totalCumulative,
    claims: tree.claims,
    prizes,
  };
}
