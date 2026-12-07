import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useConfig } from "wagmi";
import { getPublicClient } from "wagmi/actions";
import { MULTICALL3_TIMESTAMP_ABI } from "~~/contracts/multicall3Abi";
import { useNowSeconds } from "~~/hooks/useNowSeconds";

const REFRESH_MS = 15_000;
/** How long a clock reading counts toward the offset estimate. */
const SAMPLE_WINDOW_MS = 60_000;

/** Recent (chain − browser) clock offsets per chain, shared by every caller. */
const samples = new Map<number, { offset: number; at: number }[]>();

/**
 * The chain's clock in unix seconds, ticking every `periodMs`: the latest block's timestamp (Multicall3's
 * getCurrentBlockTimestamp, which the client batches with the page's other reads, or the latest block where the chain
 * has no Multicall3), carried forward by the browser's clock. A browser clock that is off, or a local chain whose time
 * was moved, doesn't matter. Only if the chain's clock can't be read at all does it fall back to the browser's.
 *
 * A latest block is up to one block time old when read, so the offset kept is the largest seen over the last minute:
 * the freshest reading, and a countdown that doesn't jump back. Undefined until the first reading, so the server
 * render and the first client render agree.
 */
export const useChainNow = (chainId: number, periodMs = 1000): number | undefined => {
  const config = useConfig();
  const {
    data: timestamp,
    dataUpdatedAt,
    isError,
  } = useQuery({
    queryKey: ["chainNow", chainId],
    queryFn: async () => {
      const client = getPublicClient(config, { chainId });
      if (!client) throw new Error(`No client for chain ${chainId}`);
      const multicall3 = client.chain.contracts?.multicall3?.address;
      if (multicall3) {
        return Number(
          await client.readContract({
            address: multicall3,
            abi: MULTICALL3_TIMESTAMP_ABI,
            functionName: "getCurrentBlockTimestamp",
          }),
        );
      }
      return Number((await client.getBlock()).timestamp);
    },
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
  });
  const browserNow = useNowSeconds(periodMs);
  const [offset, setOffset] = useState<{ chainId: number; value: number }>();

  useEffect(() => {
    if (timestamp === undefined) return;
    const list = (samples.get(chainId) ?? []).filter(s => s.at > dataUpdatedAt - SAMPLE_WINDOW_MS);
    if (!list.some(s => s.at === dataUpdatedAt))
      list.push({ offset: timestamp - dataUpdatedAt / 1000, at: dataUpdatedAt });
    samples.set(chainId, list);
    setOffset({ chainId, value: Math.max(...list.map(s => s.offset)) });
  }, [chainId, timestamp, dataUpdatedAt]);

  if (browserNow === undefined) return undefined;
  if (offset?.chainId === chainId) return Math.floor(browserNow + offset.value);
  return isError ? browserNow : undefined;
};
