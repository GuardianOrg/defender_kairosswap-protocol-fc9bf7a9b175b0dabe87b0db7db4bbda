import { useEffect, useState } from "react";
import { useBoundToSeries, useOffPageBook } from "./RollModal";
import { DEFAULT_SLIPPAGE_BP, type OrderType, TradeTicket, closingOrder } from "./TradeTicket";
import { isScheduled } from "./useOrderBook";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { LoadingState } from "~~/components/ui/LoadingState";
import type { BookProfile } from "~~/utils/orderBooks";
import { Side } from "~~/utils/rateOrderBook";

/**
 * Closes the account's position in a book's open series from a page without the book (the portfolio): the book's
 * own ticket, set to the closing order as the order book page's Close sets it. Mounted per close.
 */
export const BookCloseModal = ({
  profile,
  book,
  chainId,
  onClose,
  onDone,
}: {
  profile: BookProfile;
  book: string;
  chainId: number;
  onClose: () => void;
  /** Refreshes the caller's reads after the close lands. */
  onDone: () => void;
}) => {
  const data = useOffPageBook(profile, book, chainId);
  useBoundToSeries(data, onClose);
  const [side, setSide] = useState<Side>(Side.RECEIVE_FIXED);
  const [orderType, setOrderType] = useState<OrderType>("market");
  const [rate, setRate] = useState("");
  const [slippage, setSlippage] = useState(String(DEFAULT_SLIPPAGE_BP));
  // The ticket applies a preset when its key changes, so it goes in once the position and the book's fullest view
  // have loaded: the first view holds just the orders near the best price, too few to size a close's slippage, but
  // while the indexer is out those are all there is, as on the order book page.
  const [preset, setPreset] = useState<{ key: number; notional: bigint }>();
  const close = preset || !data.ordersAnswered ? undefined : closingOrder(data);
  useEffect(() => {
    if (!close) return;
    setSide(close.side);
    setSlippage(close.slippage);
    setPreset({ key: 1, notional: close.notional });
  }, [close]);
  // Closed elsewhere since the caller last read it.
  const flat = data.account !== undefined && data.account.indexUnits === 0n;
  // Closed after a trade or not, the caller re-reads: dismissing the sheet skips the confirmation's own close.
  const finish = () => {
    onDone();
    onClose();
  };

  return (
    <BottomSheet open onClose={finish} title="Close position" size="adaptive" desktopMaxWidth="lg:max-w-lg">
      {!preset &&
        (flat ? (
          <p className="m-0 text-sm text-base-content/70">You have no open position in this series.</p>
        ) : (
          <LoadingState size="compact" text="Loading the book..." />
        ))}
      {/* Mounted once the series is known (before its orders, so before the closing order) but shown only once
          the closing order is in: the ticket takes a preset when it changes, never the one it mounts with, and its
          own defaults would offer a new position. */}
      {isScheduled(data) && (
        <div className={preset ? undefined : "hidden"}>
          <TradeTicket
            data={data}
            side={side}
            onSideChange={setSide}
            rate={rate}
            onRateChange={setRate}
            orderType={orderType}
            onOrderTypeChange={setOrderType}
            slippage={slippage}
            onSlippageChange={setSlippage}
            preset={preset}
            onDone={finish}
          />
        </div>
      )}
    </BottomSheet>
  );
};
