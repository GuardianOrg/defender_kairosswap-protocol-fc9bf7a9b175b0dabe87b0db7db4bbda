import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { getAddress, isAddress, parseAbi } from "viem";
import { useReadContract } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import {
  HORIZON_QUEST_PRIZES,
  PLAYBOOK_QUEST_PRIZES,
  QUEST_PRIZES_FORMAT,
  type QuestPrize,
  type QuestPrizesDescriptor,
  type QuestPrizesFile,
} from "~~/utils/questPrizes";

export { HORIZON_QUEST_PRIZES, PLAYBOOK_QUEST_PRIZES, type QuestPrizesDescriptor };

const QUEST_PRIZES_ABI = parseAbi(["function claimed(address account) view returns (bool)"]);

/** The quest's published prizes file (`scripts/questPrizesTree.ts` writes it to public/); null until it exists. */
async function fetchPrizes(quest: QuestPrizesDescriptor): Promise<QuestPrizesFile | null> {
  const res = await fetch(quest.prizesUrl);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Quest prizes HTTP ${res.status}`);
  const file = (await res.json()) as QuestPrizesFile;
  return file.format === QUEST_PRIZES_FORMAT && file.quest === quest.quest ? file : null;
}

/** The quest's QuestPrizes deployment on the file's chain, once generateTsAbis has added it to deployedContracts. */
const deployedPrizes = (chainId: number, deploymentName: string): string | undefined => {
  const address = (deployedContracts as Record<number, Record<string, { address?: string } | undefined>>)[chainId]?.[
    deploymentName
  ]?.address;
  return address && isAddress(address) ? getAddress(address) : undefined;
};

export interface QuestPrizesForWallet {
  /** The quest it was won in: its name and claim contract (the winner sheet reads both). */
  quest: QuestPrizesDescriptor;
  /** Each prize the wallet won. */
  prizes: QuestPrize[];
  totalUsd: number;
  /** Its leaf: the amount in USDC units and the proof. */
  amount: bigint;
  proof: `0x${string}`[];
  chainId: number;
  claimDeadline: number;
  /** Null while the claim status loads. */
  claimed: boolean | null;
  /** Re-reads the claim status from the contract (after a claim, so the banner and prompt clear at once). */
  refetchClaimed: () => void;
}

/**
 * A quest's final results (the Horizon Quest's by default): the published prizes file, once the contract it was built
 * for is the quest's deployed QuestPrizes (a file for another deployment would carry proofs that can't verify). Null
 * until both are in place: a missing file or deployment is no prizes, quietly.
 */
export function useQuestResults(quest: QuestPrizesDescriptor = HORIZON_QUEST_PRIZES): {
  file: QuestPrizesFile | null;
  isLoading: boolean;
} {
  const query = useQuery({
    queryKey: ["questPrizes", quest.prizesUrl],
    queryFn: () => fetchPrizes(quest),
    staleTime: Infinity,
  });
  const data = query.data;
  const live = Boolean(data && deployedPrizes(data.chainId, quest.deploymentName) === getAddress(data.contract));
  return { file: live ? data! : null, isLoading: query.isLoading };
}

/** The wallet's prizes in a quest (the Horizon Quest by default). Null for a wallet that won nothing, and until then. */
export function useQuestPrizes(
  wallet: string | undefined,
  quest: QuestPrizesDescriptor = HORIZON_QUEST_PRIZES,
): QuestPrizesForWallet | null {
  const { file: data } = useQuestResults(quest);
  const account = wallet?.toLowerCase();
  const claim = data && account ? data.claims[account] : undefined;

  const claimed = useReadContract({
    address: data?.contract,
    abi: QUEST_PRIZES_ABI,
    functionName: "claimed",
    args: [wallet as `0x${string}`],
    chainId: data?.chainId,
    // Re-read while unclaimed, so a claim (in this tab or elsewhere) clears the banner and the prompt.
    query: { enabled: Boolean(claim && wallet), refetchInterval: q => (q.state.data === false ? 15_000 : false) },
  });

  const refetchClaimed = claimed.refetch;
  return useMemo(() => {
    if (!data || !claim || !account) return null;
    const prizes = data.prizes[account] ?? [];
    return {
      quest,
      prizes,
      totalUsd: prizes.reduce((sum, p) => sum + p.usd, 0),
      amount: BigInt(claim.cumulative),
      proof: claim.proof,
      chainId: data.chainId,
      claimDeadline: data.claimDeadline,
      claimed: claimed.data ?? null,
      refetchClaimed: () => void refetchClaimed(),
    };
  }, [quest, data, claim, account, claimed.data, refetchClaimed]);
}

/** Session key marking a quest's winner sheet as seen for a wallet (the Horizon Quest's keeps its original key). */
const seenKey = (quest: QuestPrizesDescriptor, wallet: string) =>
  quest.quest === HORIZON_QUEST_PRIZES.quest
    ? `kairos:questPrizePrompt:${wallet.toLowerCase()}`
    : `kairos:questPrizePrompt:${quest.quest}:${wallet.toLowerCase()}`;

/**
 * The winner sheet's open state: opens by itself once per wallet per session while the wallet has an unclaimed prize
 * and claims are open. `claimable` stays true after that, so pages keep a button that reopens the sheet.
 */
export function useQuestPrizePrompt(wallet: string | undefined, quest: QuestPrizesDescriptor = HORIZON_QUEST_PRIZES) {
  const prize = useQuestPrizes(wallet, quest);
  const [open, setOpen] = useState(false);
  const due = Boolean(wallet && prize && prize.claimed === false && Date.now() / 1000 < prize.claimDeadline);

  useEffect(() => {
    if (!due || !wallet) return;
    let seen = false;
    try {
      seen = sessionStorage.getItem(seenKey(quest, wallet)) === "1";
    } catch {}
    if (!seen) setOpen(true);
  }, [due, wallet, quest]);

  const close = useCallback(() => {
    if (wallet) {
      try {
        sessionStorage.setItem(seenKey(quest, wallet), "1");
      } catch {}
    }
    setOpen(false);
  }, [wallet, quest]);

  return { prize, claimable: due, open, setOpen, close };
}
