import { useEffect, useRef, useState } from "react";
import { DEFAULT_SLIPPAGE_BP, TradeTicket } from "./TradeTicket";
import { holdBookChain } from "./useBookWrite";
import { type OrderBookData, isScheduled, useOrderBook } from "./useOrderBook";
import { useAccount } from "wagmi";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { LoadingState } from "~~/components/ui/LoadingState";
import type { BookProfile } from "~~/utils/orderBooks";
import { Side, formatUsdc } from "~~/utils/rateOrderBook";

/**
 * Ended series to roll into the open one: their expiries, what they pay in all, and the newest one's position
 * (signed index units, 0 for none), whose side the ticket opens on.
 */
export type Roll = { expiries: number[]; amount: bigint; units: bigint };

type Props = {
  data: OrderBookData;
  /** Taken when the roll starts, so it stands while the claims it moves are read as gone. */
  roll: Roll;
  onClose: () => void;
  /** Refreshes the caller's reads after the roll lands. */
  onDone: () => void;
};

/**
 * Rolls ended series into the open one: the book's own ticket as a market order on the last position's side,
 * spending the whole payout, which counts as collateral, so the claim and the trade go in one transaction.
 * Mounted per roll, so each opens fresh.
 */
export const RollModal = ({ data, roll, onClose, onDone }: Props) => {
  useBoundToSeries(data, onClose);
  const [side, setSide] = useState(roll.units < 0n ? Side.RECEIVE_FIXED : Side.PAY_FIXED);
  const [slippage, setSlippage] = useState(String(DEFAULT_SLIPPAGE_BP));
  // Closed after a trade or not, the caller re-reads: dismissing the sheet skips the confirmation's own close.
  const finish = () => {
    onDone();
    onClose();
  };

  return (
    <BottomSheet open onClose={finish} title="Roll into current series" size="adaptive" desktopMaxWidth="lg:max-w-lg">
      <div className="flex flex-col gap-3">
        <p className="m-0 text-sm text-base-content/70">
          Trade with the {formatUsdc(roll.amount)} USDC from your ended series in one transaction.
        </p>
        {isScheduled(data) ? (
          <TradeTicket
            data={data}
            side={side}
            onSideChange={setSide}
            rate=""
            onRateChange={() => undefined}
            orderType="market"
            onOrderTypeChange={() => undefined}
            slippage={slippage}
            onSlippageChange={setSlippage}
            roll={{ expiries: roll.expiries, amount: roll.amount }}
            onDone={finish}
          />
        ) : (
          <LoadingState size="compact" text="Loading the book..." />
        )}
      </div>
    </BottomSheet>
  );
};

/**
 * Closes a book's modal once the wallet or the open series changes from those it opened on: the book's reads follow
 * both (the next series at its expiry), but the order it set up was for the position it opened with. The
 * series counts from the chain's clock, so a fork's warped time doesn't read as a change.
 */
export const useBoundToSeries = (data: OrderBookData, onClose: () => void) => {
  const { address } = useAccount();
  const opened = useRef<{ address: string | undefined; expiry: number | undefined }>({ address, expiry: undefined });
  if (data.chainTime && data.expiry !== undefined && opened.current.expiry === undefined)
    opened.current.expiry = data.expiry;
  const moved =
    address !== opened.current.address ||
    (opened.current.expiry !== undefined && data.expiry !== opened.current.expiry);
  useEffect(() => {
    if (moved) onClose();
  }, [moved, onClose]);
};

/**
 * A book read for a modal on a page without it (the portfolio): without its fill history, and holding the network
 * guard's exemption for the book's chain while mounted, so the wallet stays on it through a write.
 */
export const useOffPageBook = (profile: BookProfile, book: string, chainId: number) => {
  useEffect(() => holdBookChain(chainId), [chainId]);
  return useOrderBook(profile, book, chainId, { trades: false });
};

/** The roll for a page without the book loaded (the portfolio), reading the book only while open. */
export const BookRollModal = ({
  profile,
  book,
  chainId,
  ...rest
}: { profile: BookProfile; book: string; chainId: number } & Omit<Props, "data">) => {
  const data = useOffPageBook(profile, book, chainId);
  return <RollModal data={data} {...rest} />;
};
