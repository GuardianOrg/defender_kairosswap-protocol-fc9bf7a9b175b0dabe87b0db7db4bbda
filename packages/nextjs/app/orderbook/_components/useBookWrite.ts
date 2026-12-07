import { useEffect, useRef, useState } from "react";
import type { Offset } from "./TradeSuccess";
import { useQueryClient } from "@tanstack/react-query";
import { type TransactionReceipt } from "viem";
import { usePublicClient, useWriteContract } from "wagmi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { useTransactor } from "~~/hooks/scaffold-eth";
import { useWalletOnChain } from "~~/hooks/useWalletOnChain";
import { useGlobalState } from "~~/services/store/store";
import type { TxAnalytics } from "~~/utils/analytics";
import { Side } from "~~/utils/rateOrderBook";
import { getFriendlyErrorMessage } from "~~/utils/scaffold-eth/friendlyError";

type BookFunction = Extract<
  (typeof RATE_ORDER_BOOK_ABI)[number],
  { type: "function"; stateMutability: "nonpayable" }
>["name"];

/** A book side as an analytics value; Predict's Up is `pay_fixed`, Down `receive_fixed`. */
export const bookSide = (side: Side) => (side === Side.PAY_FIXED ? "pay_fixed" : "receive_fixed");

/**
 * A trade's analytics action: `book_offset` when it closes all or part of the position held, else `order`
 * (`book_take`, or `book_place` for a limit order that rests). A flip opens the other side, so it is not an offset.
 */
export const tradeAction = (offset: Offset | undefined, order: "book_take" | "book_place") =>
  offset?.kind === "close" || offset?.kind === "reduce" ? "book_offset" : order;

/**
 * Sends a RateOrderBook write with the app's transaction toasts, then refreshes the page's reads. A
 * wallet on another network is asked to switch to the book's first. `analytics` names the product and
 * the book (its title) for the Transaction events; each send adds its action.
 */
export const useBookWrite = (
  book: string | undefined,
  chainId: number,
  onDone: () => void,
  analytics: { product: string; market?: string },
) => {
  const writeTx = useTransactor();
  const wallet = useWalletOnChain(chainId);
  const client = usePublicClient({ chainId });
  const { writeContractAsync } = useWriteContract();
  const [pending, setPending] = useState<string | null>(null);
  const queryClient = useQueryClient();
  // Every card on the page reading this book's accounts (a series claimed from one is gone from the others), not just
  // the caller's.
  const refreshAccounts = () =>
    book &&
    void queryClient.invalidateQueries({
      predicate: q =>
        q.queryKey[0] === "readContracts" &&
        ((q.queryKey[1] as { contracts?: { address?: string; functionName?: string }[] })?.contracts ?? []).some(
          c => c.functionName === "getAccount" && c.address?.toLowerCase() === book.toLowerCase(),
        ),
    });
  // `pending` is state, read from the render a click came from; the ref refuses a second send synchronously.
  const inFlight = useRef(false);

  const send = async (
    key: string,
    functionName: BookFunction,
    args: readonly unknown[],
    tx: Pick<TxAnalytics, "action" | "side">,
  ) => {
    if (!book || inFlight.current) return;
    inFlight.current = true;
    setPending(key);
    // A receipt doesn't record why a transaction reverted: re-run the call on the state of the block before it.
    // The book can move between a quote and the block a trade lands in (FillBelowMinimum when a maker re-quotes).
    const explainRevert = async (receipt: TransactionReceipt) => {
      if (!client) return null;
      try {
        await client.simulateContract({
          address: book,
          abi: RATE_ORDER_BOOK_ABI,
          functionName,
          args,
          account: receipt.from,
          blockNumber: receipt.blockNumber - 1n,
        } as any);
        return null;
      } catch (error) {
        return getFriendlyErrorMessage(error);
      }
    };
    try {
      if (!(await wallet.ensure())) return;
      return await writeTx(
        () => writeContractAsync({ address: book, abi: RATE_ORDER_BOOK_ABI, functionName, args, chainId } as any),
        { explainRevert, analytics: { ...analytics, ...tx } },
      );
    } finally {
      inFlight.current = false;
      setPending(null);
      onDone();
      refreshAccounts();
    }
  };

  return { send, pending };
};

/**
 * Holders of the network guard's exemption for an order book's chain, off the book's own page (the portfolio isn't
 * one, and a mainnet-only deployment doesn't enable the book's chain): the last to let go clears it, so one write
 * finishing can't take it from another still in flight.
 */
let exemptionHolds = 0;
export const holdBookChain = (chainId: number) => {
  exemptionHolds++;
  useGlobalState.getState().setCrossChainClaimChainId(chainId);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    exemptionHolds--;
    if (exemptionHolds === 0) useGlobalState.getState().setCrossChainClaimChainId(null);
  };
};

/**
 * useBookWrite off the book's page: each send holds the exemption through its receipt, so the guard doesn't switch
 * the wallet off the book's chain mid-write; a send that never settles lets go when the caller unmounts.
 */
export const useOffPageBookWrite = (...args: Parameters<typeof useBookWrite>) => {
  const { send: sendOnBook, pending } = useBookWrite(...args);
  const release = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => release.current?.(), []);
  const send = async (...sendArgs: Parameters<typeof sendOnBook>) => {
    release.current?.();
    release.current = holdBookChain(args[1]);
    try {
      return await sendOnBook(...sendArgs);
    } finally {
      release.current?.();
      release.current = undefined;
    }
  };
  return { send, pending };
};
