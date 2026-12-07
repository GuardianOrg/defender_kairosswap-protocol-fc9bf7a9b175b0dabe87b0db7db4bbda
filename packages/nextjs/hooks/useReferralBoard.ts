import { useQuery } from "@tanstack/react-query";
import type { PublicReferralBoard } from "~~/utils/quests/playbookReferrals";

const fetchBoard = async (): Promise<PublicReferralBoard> => {
  const response = await fetch("/api/quest/referrals", { cache: "no-store" });
  if (!response.ok) throw new Error(`Referral boosts failed: ${response.status}`);
  return (await response.json()) as PublicReferralBoard;
};

/**
 * The Playbook Quest's referral boosts (app/api/quest/referrals): by code, every referrer's count of friends who have
 * traded $100 and their boost, scored on the server, which alone may read who referred whom. Re-read every minute, as the dashboard's own standings
 * are.
 */
export const useReferralBoard = (enabled: boolean) =>
  useQuery({
    queryKey: ["playbookReferralBoard"],
    queryFn: fetchBoard,
    enabled,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: 1,
  });
