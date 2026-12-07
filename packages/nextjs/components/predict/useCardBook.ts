import { useEffect, useMemo, useState } from "react";
import {
  type CardBookData,
  type ReceivedSnapshot,
  mergeSnapshot,
  snapshotCurrent,
  snapshotNow,
  usableSnapshot,
} from "./cardBook";
import { useQuery } from "@tanstack/react-query";
import { useAccount } from "wagmi";
import { useOrderBook } from "~~/app/orderbook/_components/useOrderBook";
import { type BooksSnapshot, snapshotFromJson } from "~~/utils/orderBookReads";
import { type BookProfile, bookAddress } from "~~/utils/orderBooks";
import { bookMath, deriveBook } from "~~/utils/rateOrderBook";

/** How often the snapshot is read again; the route serves one a few seconds old at most. */
const SNAPSHOT_REFRESH_MS = 10_000;
/** How long a card waits for its snapshot before it reads its book itself. */
const SNAPSHOT_WAIT_MS = 3_000;
/** A snapshot read that takes longer fails, so a hung request counts as one. */
const SNAPSHOT_TIMEOUT_MS = 8_000;

const fetchSnapshots = async (
  chainId: number,
  collateral: string,
  signal: AbortSignal,
): Promise<ReceivedSnapshot[]> => {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), SNAPSHOT_TIMEOUT_MS);
  const abort = () => timeout.abort();
  signal.addEventListener("abort", abort);
  // The timeout covers the body too: a response that sends its headers and stalls still fails.
  let text: string;
  try {
    const response = await fetch(`/api/predict/books/${chainId}/${collateral}`, { signal: timeout.signal });
    if (!response.ok) throw new Error(`Order book snapshot failed: ${response.status}`);
    text = await response.text();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
  const { books } = snapshotFromJson<BooksSnapshot>(text);
  const receivedAt = Date.now();
  return books.map(b => ({ ...b, receivedAt }));
};

/**
 * A Predict card's book (CardBookData): every card on a page shares one snapshot of the books from the server, so each
 * quotes at once, and reads its own book (useOrderBook) only once `live` (a visitor about to trade) or when the
 * snapshot can't do: it failed or is late, lacks this book, is yesterday's, or holds only the orders near the best
 * prices; once reading it again has failed for SNAPSHOT_MAX_AGE_MS, the card drops it for its own reads. Once reading, a card keeps reading; until its reads arrive the snapshot fills in for them.
 * `refetchInterval` is useOrderBook's, for the reads.
 */
export const useCardBook = (
  profile: BookProfile,
  book: string | undefined,
  chainId: number,
  { live: wanted, refetchInterval }: { live: boolean; refetchInterval?: number },
): CardBookData => {
  const { address } = useAccount();
  const usdc = !!book && bookAddress(chainId, profile, true)?.toLowerCase() === book.toLowerCase();
  const collateral = usdc ? "usdc" : "kusd";
  // `errorUpdatedAt` is read so each failed read re-renders the card (React Query re-renders only for what is read),
  // which is what drops a snapshot once it has been failing past SNAPSHOT_MAX_AGE_MS.
  const {
    data: snapshots,
    isError,
    errorUpdatedAt,
  } = useQuery({
    queryKey: ["predictBooks", chainId, collateral],
    queryFn: ({ signal }) => fetchSnapshots(chainId, collateral, signal),
    enabled: !!book,
    staleTime: 3_000,
    refetchInterval: SNAPSHOT_REFRESH_MS,
    // A hidden tab doesn't poll: back in view, it reads at once (the app turns this off by default).
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const snapshot = usableSnapshot(
    snapshots?.find(s => s.book.toLowerCase() === book?.toLowerCase()),
    isError,
    Math.max(Date.now(), errorUpdatedAt),
  );

  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), SNAPSHOT_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const needed =
    wanted ||
    isError ||
    (snapshots === undefined ? late : snapshot === undefined) ||
    (snapshot !== undefined && (!snapshotCurrent(snapshot, snapshotNow(snapshot)) || !snapshot.complete));
  // Switching back would drop what the reads have found, and start them over on the next visit.
  const [latched, setLatched] = useState(false);
  useEffect(() => {
    if (needed) setLatched(true);
  }, [needed]);
  const liveOn = needed || latched;

  const live = useOrderBook(profile, liveOn ? book : undefined, chainId, {
    trades: false,
    refetchInterval,
    pollWhenClosed: false,
  });
  const tickSize = snapshot?.tickSize;
  const minRate = snapshot?.minRate;
  const math = useMemo(
    () => (tickSize === undefined ? undefined : bookMath(profile.kind, tickSize, minRate ?? 0n)),
    [profile.kind, tickSize, minRate],
  );
  // The same book object while the snapshot's orders, the account and the second are unchanged, so what the trade
  // modal works out from the orders isn't worked out again on every render.
  const derive = useMemo(() => {
    let last: { args: Parameters<typeof deriveBook>; book: ReturnType<typeof deriveBook> } | undefined;
    return (...args: Parameters<typeof deriveBook>) => {
      if (!last || args.some((a, i) => a !== last!.args[i])) last = { args, book: deriveBook(...args) };
      return last.book;
    };
  }, []);
  return mergeSnapshot(live, snapshot, { book, address, liveOn, math, derive });
};
