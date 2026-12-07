import { useCallback, useMemo } from "react";
import { zeroAddress } from "viem";
import { useReadContracts } from "wagmi";
import { CUMULATIVE_INDEX_ABI } from "~~/contracts/cumulativeIndexAbi";
import { FUNDING_RATE_ORDER_BOOK_ABI } from "~~/contracts/fundingRateOrderBookAbi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import { type OrderBookFillEntity, type OrderBookSeriesEntity, fillSeriesId } from "~~/hooks/useIndexer";
import type { BookProfile } from "~~/utils/orderBooks";
import { RAY, Side, UNIT_SCALE, WAD, YEAR, bookMath, carryIndex, clamp, payoff } from "~~/utils/rateOrderBook";

/** How often a series that hasn't settled re-reads its book's index for the estimate. */
const INDEX_REFRESH_MS = 60_000;

export type FillStatus = "Live" | "Ended" | "Settled";

/** One side of a fill: what it holds and how it has done. */
export type FillMark = {
  side: Side;
  rate?: bigint;
  /** The taker's fee, or the maker's rebate. */
  feeOrRebate: bigint;
  status: FillStatus;
  /**
   * The fill's result after its fee or rebate: final once settled, else estimated as if the rate held at the series'
   * mid until it ends.
   */
  pnl?: bigint;
  estimate: boolean;
  /**
   * The variable rate over the fill's time in its series (WAD a year): from the fill to now, or to expiry at the
   * settlement index (held to the band) once settled. None while a funding book's series is live.
   */
  twar?: bigint;
};

/** Each lending book's index now (lowercased book address -> index), read while `enabled`; funding books are left out. */
const useLendingIndexNow = (
  chainId: number,
  books: readonly { profile: BookProfile; book: string }[],
  enabled: boolean,
) => {
  const lendingBooks = useMemo(() => books.filter(b => b.profile.kind !== "funding").map(b => b.book), [books]);
  const { data: sources } = useReadContracts({
    allowFailure: true,
    contracts: lendingBooks.map(
      book => ({ address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "indexSource", chainId }) as const,
    ),
    query: { enabled: enabled && lendingBooks.length > 0, staleTime: Infinity },
  });
  const { data: indices } = useReadContracts({
    allowFailure: true,
    contracts: lendingBooks.map(
      (_, i) =>
        ({
          address: (sources?.[i]?.result as string | undefined) ?? zeroAddress,
          abi: CUMULATIVE_INDEX_ABI,
          functionName: "getCumulativeIndex",
          chainId,
        }) as const,
    ),
    query: { enabled: enabled && !!sources, refetchInterval: INDEX_REFRESH_MS },
  });
  return useMemo(() => {
    const out = new Map<string, bigint>();
    lendingBooks.forEach((book, i) => {
      const read = indices?.[i]?.result as readonly [bigint, boolean] | undefined;
      if (read?.[1]) out.set(book, read[0]);
    });
    return out;
  }, [lendingBooks, indices]);
};

/**
 * The notional today of a net position of `units` index units on a book (RateOrderBookMath.notionalOf), or
 * `undefined` while a lending book's index is still loading. Fills convert notional into index units at the index
 * they fill at, so a position's size is its net units, not the sum of its fills' notionals: closing an Up position
 * after a lending index has grown takes a larger Down notional. Indices are read only while `enabled`.
 */
export const usePositionNotional = (
  chainId: number,
  books: readonly { profile: BookProfile; book: string }[],
  enabled: boolean,
) => {
  const indexNow = useLendingIndexNow(chainId, books, enabled);
  return useCallback(
    (book: string, units: bigint): bigint | undefined => {
      const abs = units < 0n ? -units : units;
      if (books.find(b => b.book === book)?.profile.kind === "funding") return abs / WAD;
      const index = indexNow.get(book);
      return index === undefined ? undefined : (abs * index) / UNIT_SCALE;
    },
    [books, indexNow],
  );
};

/**
 * Marks fills on `books` (lowercased addresses on `chainId`) for either side: each book's tick size (and a
 * funding book's floor rate) turns a tick into its rate, and while any of `fills` is in a series without a
 * settlement, each lending book's index now, carried to the series' end at its mid, gives the estimate. A funding
 * book's estimate would need its hourly funding total, so it shows none.
 */
export const useFillMarks = (
  chainId: number,
  books: readonly { profile: BookProfile; book: string }[],
  fills: readonly OrderBookFillEntity[] | undefined,
  series: Map<string, OrderBookSeriesEntity> | undefined,
) => {
  const fundingBooks = useMemo(() => books.filter(b => b.profile.kind === "funding").map(b => b.book), [books]);
  const { data: tickSizes } = useReadContracts({
    allowFailure: true,
    contracts: books.map(
      ({ book }) => ({ address: book, abi: RATE_ORDER_BOOK_ABI, functionName: "tickSize", chainId }) as const,
    ),
    query: { enabled: books.length > 0, staleTime: Infinity },
  });
  const { data: minRates } = useReadContracts({
    allowFailure: true,
    contracts: fundingBooks.map(
      book => ({ address: book, abi: FUNDING_RATE_ORDER_BOOK_ABI, functionName: "minRate", chainId }) as const,
    ),
    query: { enabled: fundingBooks.length > 0, staleTime: Infinity },
  });
  const maths = useMemo(() => {
    const out = new Map<string, ReturnType<typeof bookMath>>();
    books.forEach(({ profile, book }, i) => {
      const tickSize = tickSizes?.[i]?.result as bigint | undefined;
      const minRate = minRates?.[fundingBooks.indexOf(book)]?.result as bigint | undefined;
      if (tickSize === undefined || (profile.kind === "funding" && minRate === undefined)) return;
      out.set(book, bookMath(profile.kind, tickSize, profile.kind === "funding" ? BigInt(minRate!) : 0n));
    });
    return out;
  }, [books, fundingBooks, tickSizes, minRates]);

  const unsettled = !!fills?.some(f => !series?.get(fillSeriesId(f))?.finalizedAt);
  const indexNow = useLendingIndexNow(chainId, books, unsettled);

  // The lending series still trading, each read for its best bid and ask.
  const liveSeries = useMemo(() => {
    const now = Math.floor(Date.now() / 1000);
    const lending = new Set(books.filter(b => b.profile.kind !== "funding").map(b => b.book));
    const out = new Map<string, { book: string; expiry: number }>();
    for (const f of fills ?? [])
      if (lending.has(f.book) && now < f.expiry && !series?.get(fillSeriesId(f))?.finalizedAt)
        out.set(fillSeriesId(f), { book: f.book, expiry: f.expiry });
    return [...out.values()];
  }, [books, fills, series]);
  const { data: bests } = useReadContracts({
    allowFailure: true,
    contracts: liveSeries.flatMap(({ book, expiry }) =>
      [Side.PAY_FIXED, Side.RECEIVE_FIXED].map(
        side =>
          ({
            address: book,
            abi: RATE_ORDER_BOOK_ABI,
            functionName: "bestTick",
            args: [BigInt(expiry), side],
            chainId,
          }) as const,
      ),
    ),
    query: { enabled: liveSeries.length > 0, refetchInterval: INDEX_REFRESH_MS },
  });
  // Each live series' mid: halfway between its best bid and ask, or the one side resting; null while the book is empty.
  const mids = useMemo(() => {
    const out = new Map<string, bigint | null>();
    if (!bests) return out;
    liveSeries.forEach(({ book, expiry }, i) => {
      const math = maths.get(book);
      if (!math) return;
      const rates = [bests[2 * i], bests[2 * i + 1]].flatMap(read => {
        const best = read?.result as readonly [boolean, number, bigint] | undefined;
        return best?.[0] ? [math.tickRate(best[1])] : [];
      });
      out.set(
        fillSeriesId({ book, expiry }),
        rates.length > 0 ? rates.reduce((a, b) => a + b) / BigInt(rates.length) : null,
      );
    });
    return out;
  }, [liveSeries, bests, maths]);

  return useCallback(
    (fill: OrderBookFillEntity, maker: boolean): FillMark => {
      const now = Math.floor(Date.now() / 1000);
      const side = (maker ? fill.makerSide : 1 - fill.makerSide) as Side;
      const s = series?.get(fillSeriesId(fill));
      const settled = !!s?.finalizedAt && s.settlementIndex !== null;
      const math = maths.get(fill.book);
      const rate = math?.tickRate(fill.tick);

      // The fill's share of the account: paying fixed owes the fixed leg and holds the index units, receiving the reverse.
      const sign = side === Side.PAY_FIXED ? 1n : -1n;
      const cash = -sign * BigInt(fill.fixedLeg);
      const units = sign * BigInt(fill.indexUnits);
      const fees = maker ? BigInt(fill.rebate) : -BigInt(fill.fee);
      let pnl: bigint | undefined;
      let estimate = false;
      if (settled) {
        pnl = payoff(cash, units, BigInt(s.settlementIndex!)) + fees;
      } else {
        // The payout at the index settlement would reach if the rate held at the series' mid for the time left. One
        // rate for every fill in a series, so fills that close each other out sum to the result they locked in, not to
        // what has accrued so far; with no quote on either side there is no shared rate, so no estimate.
        const index = indexNow.get(fill.book);
        const live = now < fill.expiry;
        const mid = mids.get(fillSeriesId(fill));
        if (index !== undefined && rate !== undefined && (!live || (mid !== undefined && mid !== null))) {
          let projected = live ? carryIndex(index, now, fill.expiry, mid!) : index;
          // Settlement clamps the index to the series' band.
          if (s) projected = clamp(projected, BigInt(s.indexLo), BigInt(s.indexHi));
          pnl = payoff(cash, units, projected) + fees;
          estimate = true;
        }
      }
      // A cumulative index grows by itself times the rate; a funding index by a RAY per WAD of it. Over the time the
      // book accrues the fill for: a funding fill from the start of its hour, as its fixed leg.
      const atFill = BigInt(fill.indexAtFill);
      const rateTo = (to: bigint | undefined, end: number) => {
        const seconds = math?.tau(fill.timestamp, end);
        return to === undefined || !math || !seconds || atFill === 0n
          ? undefined
          : ((to - atFill) * WAD * YEAR) / ((math.kind === "funding" ? RAY : atFill) * seconds);
      };
      const twar = settled ? rateTo(BigInt(s.settlementIndex!), fill.expiry) : rateTo(indexNow.get(fill.book), now);
      return {
        side,
        rate,
        feeOrRebate: BigInt(maker ? fill.rebate : fill.fee),
        status: settled ? "Settled" : now < fill.expiry ? "Live" : "Ended",
        pnl,
        estimate,
        twar,
      };
    },
    [series, maths, indexNow, mids],
  );
};
