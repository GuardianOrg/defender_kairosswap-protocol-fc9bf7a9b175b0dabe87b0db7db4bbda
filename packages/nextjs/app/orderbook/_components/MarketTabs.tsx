import Image from "next/image";
import { useBookSchedules, useSeriesOrders } from "./useOrderBook";
import { zeroAddress } from "viem";
import { useBlock, useReadContract } from "wagmi";
import { RATE_ORDER_BOOK_ABI } from "~~/contracts/rateOrderBookAbi";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { type BookProfile, bookAddress, listedBooks } from "~~/utils/orderBooks";
import { Side, formatCompactUsdc, formatLocal, liveNotional, seriesExpiry } from "~~/utils/rateOrderBook";

/** The other books' figures change slowly enough to poll less often than the open one's. */
const REFRESH_MS = 15_000;

type Props = {
  current: BookProfile;
  /** The open book's address, which a `?book=` override may have set. */
  currentAddress: string | undefined;
  /** The open book's collateral; the other rows are those books on the same one. */
  usdc: boolean;
  chainId: number;
  onPick: (id: string) => void;
};

/**
 * A table of the books deployed on this chain (plus the open one), one row each with its current
 * series' figures, laid out like the markets page's table. Retired books come last; a row opens its book.
 */
export const MarketTabs = ({ current, currentAddress, usdc, chainId, onPick }: Props) => {
  const books = listedBooks(chainId, current, usdc).map(profile => ({
    profile,
    address: profile.id === current.id ? currentAddress : bookAddress(chainId, profile, usdc),
  }));
  const { data: block } = useBlock({ chainId, watch: true, query: { enabled: books.length >= 2 } });
  const { schedules } = useBookSchedules(
    chainId,
    books.length >= 2 ? books.flatMap(b => (b.address ? [b.address] : [])) : [],
  );
  if (books.length < 2) return null;
  // Chain time, as the book view reads it.
  const now = block ? Number(block.timestamp) : Math.floor(Date.now() / 1000);
  const expiryOf = (address: string | undefined) => {
    const schedule = address ? schedules?.get(address.toLowerCase()) : undefined;
    return schedule && seriesExpiry(now, schedule);
  };
  return (
    <section className="mb-6">
      <h2 id="order-book-markets" className="m-0 mb-3 text-center text-xl">
        Markets
      </h2>
      <div className="card table-card">
        <div className="card-body p-0">
          <div className="overflow-x-auto">
            <table className="table table-readable w-full" aria-labelledby="order-book-markets">
              <thead>
                <tr>
                  <th>Market</th>
                  <th className="max-sm:hidden">Series ends</th>
                  <th className="cell-num">Open interest</th>
                  <th className="cell-num">Liquidity</th>
                </tr>
              </thead>
              <tbody>
                {books.map(({ profile, address }) => (
                  <MarketRow
                    key={profile.id}
                    profile={profile}
                    address={address}
                    chainId={chainId}
                    expiry={expiryOf(address)}
                    now={now}
                    active={profile.id === current.id}
                    onPick={() => profile.id !== current.id && onPick(profile.id)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  );
};

const MarketRow = ({
  profile,
  address,
  chainId,
  expiry,
  now,
  active,
  onPick,
}: {
  profile: BookProfile;
  address: string | undefined;
  chainId: number;
  /** The book's current series, once its schedule is read. */
  expiry: number | undefined;
  now: number;
  active: boolean;
  onPick: () => void;
}) => {
  // Same signature on both books: notional of open positions, counted once.
  const { data: openInterest } = useReadContract({
    address: address ?? zeroAddress,
    abi: RATE_ORDER_BOOK_ABI,
    functionName: "openInterest",
    args: [BigInt(expiry ?? 0)],
    chainId,
    query: { enabled: !!address && expiry !== undefined, refetchInterval: REFRESH_MS },
  });
  // A row only totals the book, so it waits for the indexer rather than reading the book's levels first.
  const { orders, loaded } = useSeriesOrders(address, chainId, expiry, REFRESH_MS, { seed: false });
  const liquidity = liveNotional(orders, Side.RECEIVE_FIXED, now) + liveNotional(orders, Side.PAY_FIXED, now);
  const image = MARKET_IMAGES[profile.protocol];

  return (
    <tr
      aria-current={active || undefined}
      tabIndex={active ? undefined : 0}
      onClick={onPick}
      onKeyDown={e => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPick();
        }
      }}
      // The open book is tinted with a primary edge; the others are links (`row-link` adds the hover tint).
      className={
        active
          ? "cursor-default [&>td]:bg-primary/[0.06]! [&>td:first-child]:shadow-[inset_3px_0_0_var(--color-primary)]"
          : "row-link cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
      }
    >
      <td>
        <div className="flex items-center gap-2">
          {image && <Image src={image} alt="" width={24} height={24} className="shrink-0 rounded" />}
          <span>{profile.title}</span>
          {profile.retired && <span className="badge badge-sm badge-ghost">Retired</span>}
        </div>
      </td>
      <td className="max-sm:hidden text-base-content/70">{expiry === undefined ? "—" : formatLocal(expiry)}</td>
      <td className="cell-num">{openInterest === undefined ? "—" : formatCompactUsdc(openInterest)}</td>
      {/* An empty book reads $0 only once its scan has finished: an unread one is not an empty one. */}
      <td className="cell-num">{address && loaded ? formatCompactUsdc(liquidity) : "—"}</td>
    </tr>
  );
};
