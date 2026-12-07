import { useQuery } from "@tanstack/react-query";
import { API_BASE } from "~~/utils/apiBase";

/**
 * How many wallets a referral code has referred — GET /referral/:rid/count on the Kairos API
 * (`users.referred_by` matches, distinct wallets). `null` when the API answers 404: the code is
 * not (yet) a user's — e.g. a wallet that signed before its `referral_id` was backfilled. A
 * failed fetch is an error, not a count, so the UI can show "—" instead of a guessed 0.
 *
 * `retry: false` overrides the app-wide `retry: 2` (ScaffoldEthAppWithProviders): a 404 or 429
 * would only be replayed, and the endpoint is rate-limited per IP.
 */
const fetchReferralCount = async (rid: string): Promise<number | null> => {
  const response = await fetch(`${API_BASE}/referral/${encodeURIComponent(rid)}/count`, { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Referral count failed: ${response.status}`);
  const { count } = (await response.json()) as { count: unknown };
  if (typeof count !== "number" || !Number.isFinite(count)) throw new Error("Referral count malformed");
  return count;
};

export function useReferralCount(rid: string | undefined) {
  return useQuery({
    queryKey: ["referralCount", rid],
    queryFn: () => fetchReferralCount(rid as string),
    enabled: !!rid,
    staleTime: 60_000,
    retry: false,
  });
}
