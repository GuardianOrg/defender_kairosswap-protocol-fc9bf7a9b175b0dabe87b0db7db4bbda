"use client";

import { useEffect, useRef } from "react";
import { formatUnits } from "viem";
import { useAccount } from "wagmi";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useLatestMarketSwaps } from "~~/hooks/useIndexer";
import { fx } from "~~/services/fx/fx";
import { useFxSettings } from "~~/services/fx/fxSettings";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { useTokenDecimals, useTokenSymbol } from "~~/utils/swapMarkets";

const SIDE = ["Pay Fixed", "Receive Fixed"] as const;

/** Ignore swaps older than this: a cached first poll, or a tab that was asleep, shouldn't replay a backlog. */
const FRESH_SECONDS = 120;

/**
 * Watches the market being viewed and pops a bubble (with a soft sound) when someone else opens a swap
 * in it. Renders nothing; the bubbles draw in <FxLayer />. The first poll only seeds what's already
 * there, so loading the page never replays history, and the connected wallet's own swaps are skipped
 * (those get the full celebration from the order flow instead).
 */
export const MarketSwapBubbles = ({ marketId, token }: { marketId: string; token: string }) => {
  const { targetNetwork } = useTargetNetwork();
  const chain = indexerChainName(targetNetwork);
  const { symbol: tokenSymbol } = useTokenSymbol(token);
  const { data: rawDecimals } = useTokenDecimals(token, targetNetwork.id);
  const tokenDecimals =
    rawDecimals === undefined || rawDecimals === null
      ? undefined
      : Number(Array.isArray(rawDecimals) ? rawDecimals[0] : rawDecimals);
  const effects = useFxSettings(s => s.effects);
  const { address } = useAccount();
  const { data } = useLatestMarketSwaps(chain, marketId, effects);
  const seen = useRef<Set<string> | null>(null);

  // A different market (or chain) starts a fresh baseline.
  useEffect(() => {
    seen.current = null;
  }, [chain, marketId]);

  useEffect(() => {
    if (!data) return;
    if (seen.current === null) {
      seen.current = new Set(data.map(s => s.swapId));
      return;
    }
    const me = address?.toLowerCase();
    const now = Date.now() / 1000;
    // Oldest first, so several arrivals in one poll stack in the order they happened.
    for (const swap of [...data].reverse()) {
      if (seen.current.has(swap.swapId)) continue;
      seen.current.add(swap.swapId);
      if (now - Number(swap.createdTimestamp) > FRESH_SECONDS) continue;
      if (me && (swap.buyer?.toLowerCase() === me || swap.caller?.toLowerCase() === me)) continue;
      let amount: string | undefined;
      if (tokenDecimals !== undefined && Number.isFinite(tokenDecimals)) {
        try {
          amount = `${Number(formatUnits(BigInt(swap.notionalAmount), tokenDecimals)).toLocaleString(undefined, {
            maximumFractionDigits: 0,
          })}${tokenSymbol ? ` ${tokenSymbol}` : ""}`;
        } catch {
          amount = undefined;
        }
      }
      fx.bubble({
        id: `${chain}:${swap.swapId}`,
        trader: swap.caller || swap.buyer,
        amount,
        side: SIDE[swap.rateType],
      });
    }
  }, [data, address, chain, tokenSymbol, tokenDecimals]);

  return null;
};
