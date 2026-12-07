import { useQuery } from "@tanstack/react-query";
import { type Address, type Hex, isHex } from "viem";
import { useConfig } from "wagmi";
import { readContracts } from "wagmi/actions";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { CATALOGUE_RETRY_MS, isUnanswered } from "~~/hooks/trade/useTradeCatalogue";
import { contracts } from "~~/utils/scaffold-eth/contract";

/** `SwapCore.earlyExitGainCapped(bytes32)`, the public mapping's getter, alone: it is not in the frontend's ABI. */
const EARLY_EXIT_GAIN_CAPPED_ABI = [
  {
    type: "function",
    name: "earlyExitGainCapped",
    stateMutability: "view",
    inputs: [{ name: "marketId", type: "bytes32" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

/**
 * Whether an early exit on this market can only cut a loss (tasks/plan-guided-trade.md §3 caveat 4): on a market
 * created with `capEarlyExitGain`, Utils.calculateEarlyExitSettlement keeps the whole of a buyer-favourable net, so
 * an early exit pays back what was posted and no gain. The flag is immutable, so the answer is read once per market
 * and kept for the session (`staleTime: Infinity`), like useTradeCatalogue's labels, through the same
 * `readContracts` multicall and the same failure rules.
 *
 * True while it is not known (loading, or a read that got no answer, which is retried every `CATALOGUE_RETRY_MS`):
 * the copy then promises nothing an early exit might not pay. False when the chain says false, and when it answers
 * the call with a revert or no data: a public mapping getter cannot revert, so that SwapCore was deployed before the
 * cap existed (the mainnet implementation recorded in packages/hardhat/deployments/mainnet predates it) and none of
 * its markets is capped.
 *
 * `enabled` false (a market without early exit, where the flag is inert) skips the read.
 */
export const useEarlyExitGainCapped = (marketId: string, enabled = true): boolean => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const config = useConfig();
  const swapCore = contracts?.[chainId]?.SwapCore?.address as Address | undefined;
  const id = isHex(marketId) && marketId.length === 66 ? (marketId.toLowerCase() as Hex) : undefined;

  const { data } = useQuery({
    queryKey: ["earlyExitGainCapped", chainId, swapCore, id],
    enabled: enabled && !!swapCore && !!id,
    queryFn: async (): Promise<boolean> => {
      const [result] = await readContracts(config, {
        allowFailure: true,
        contracts: [
          {
            address: swapCore as Address,
            abi: EARLY_EXIT_GAIN_CAPPED_ABI,
            functionName: "earlyExitGainCapped",
            args: [id as Hex],
            chainId,
          },
        ],
      });
      if (result.status === "success") return result.result;
      // No answer: throw, so react-query retries and the caller keeps the capped wording meanwhile.
      if (isUnanswered(result.error)) throw result.error;
      // Answered with a revert or no data: no such getter on this deployment, and so no cap.
      return false;
    },
    staleTime: Infinity,
    gcTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchInterval: query => (query.state.status === "error" ? CATALOGUE_RETRY_MS : false),
  });
  return data ?? true;
};
