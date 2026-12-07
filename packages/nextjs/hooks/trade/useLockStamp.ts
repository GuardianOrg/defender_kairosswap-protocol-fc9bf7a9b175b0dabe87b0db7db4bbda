"use client";

import { useMemo } from "react";
import { useBlock, useTransactionReceipt } from "wagmi";
import type { GlassLock } from "~~/components/trade/glass/types";
import type { TicketDone } from "~~/components/trade/types";
import { getBlockExplorerTxLink } from "~~/utils/scaffold-eth";

/**
 * A position's ID as the success names it, short enough for a card's meta line and an eyebrow: a plain number as it
 * is ("1284", grouped where shown), a bytes32 ID (SwapCore's swapId) by its first and last four hex digits
 * ("3f2a…9c1b"). "Copy ID" copies the whole ID.
 */
export const positionRef = (id: string) => {
  if (/^\d{1,12}$/.test(id)) return id;
  const hex = /^0x([0-9a-f]+)$/i.exec(id)?.[1];
  if (hex && hex.length > 8) return `${hex.slice(0, 4)}…${hex.slice(-4)}`.toLowerCase();
  return id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id;
};

/** A unix time in seconds, or null when it is not a usable one. */
const seconds = (value: unknown): number | null => {
  const n = typeof value === "bigint" ? Number(value) : typeof value === "number" ? value : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};

/**
 * The open position's stamp for the glass (tasks/plan-get-started.md §1.2, §6.3): the block it opened in and that
 * block's time, read from the chain, **never the client clock**.
 *
 * `SwapOrderSubmitResult` carries the hash but no block, and useSwapOrder is not edited, so the block number comes
 * from a second read of the same receipt (`useTransactionReceipt`, already mined, so it answers at once). The time is
 * the SwapCreated event's `entryTimestamp`, which SwapCore sets to `block.timestamp`; when the event could not be read,
 * it is that block's own timestamp (`useBlock`). With neither, the time stays null and the stamp shows the block only;
 * with no block either, it shows no stamp ("— OPENED"). Under a Safe the result's hash can be the proposal's, which
 * has no receipt: then there is no block and no explorer link, and still never a guessed time.
 *
 * `positionId` is the short form the card's meta shows (positionRef). Null until the buy has filled (`done`); the order
 * reports its own `sending` lock while it is being sent.
 */
export const useLockStamp = (done: TicketDone | null, chainId: number): GlassLock | null => {
  const hash = done?.result.hash;
  const sentOn = done?.snapshot.chainId ?? chainId;
  const receipt = useTransactionReceipt({
    hash,
    chainId: sentOn,
    query: { enabled: Boolean(hash), staleTime: Infinity, gcTime: Infinity },
  });
  const blockNumber = receipt.data?.blockNumber ?? null;
  const eventTime = seconds(done?.result.successDetails?.entryTimestamp);
  const block = useBlock({
    blockNumber: blockNumber ?? undefined,
    chainId: sentOn,
    query: { enabled: blockNumber !== null && eventTime === null, staleTime: Infinity, gcTime: Infinity },
  });
  const blockTimeSec = eventTime ?? seconds(block.data?.timestamp);
  const noReceipt = receipt.isError;
  const fullId = done?.result.successDetails?.swapId ?? done?.result.createdSwapId ?? null;
  const positionId = fullId ? positionRef(fullId) : null;

  return useMemo<GlassLock | null>(() => {
    if (!hash) return null;
    const txUrl = noReceipt ? null : getBlockExplorerTxLink(sentOn, hash) || null;
    return { phase: "mined", txHash: hash, blockNumber, blockTimeSec, txUrl, positionId };
  }, [hash, sentOn, blockNumber, blockTimeSec, noReceipt, positionId]);
};
