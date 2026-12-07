import { AccountCard } from "./AccountCard";
import { OpenOrdersCard } from "./OpenOrdersCard";
import { PositionCard } from "./PositionCard";
import { SettlementCard, useUnclaimedSeries } from "./SettlementCard";
import { ScheduledBook } from "./useOrderBook";
import { useAccount } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { EmptyState } from "~~/components/ui/EmptyState";
import { accountHolds } from "~~/utils/rateOrderBook";

/**
 * A retired book, withdraw-only: the open series' position (it runs to settlement), orders to cancel
 * and free collateral to withdraw, then every recently ended series with something left to claim.
 */
export const RetiredBook = ({
  data,
  usdc,
  isLocalFork,
}: {
  data: ScheduledBook;
  usdc: boolean;
  isLocalFork: boolean;
}) => {
  const { address } = useAccount();
  const { account } = data;
  const { unclaimed, loaded: scanned } = useUnclaimedSeries(data);

  const inOpenSeries = !!account && (accountHolds(account) || data.myOrders.length > 0);
  const loaded = scanned && account !== undefined;

  return (
    <>
      <div className="alert mb-6 text-sm">
        <span>
          This book is retired: trading and deposits are closed. Cancel your orders, withdraw free collateral, and claim
          each series once it settles.
        </span>
      </div>
      {!address ? (
        <EmptyState title="Connect a wallet" subtitle="to see what you have left in this book.">
          <ConnectGate className="btn btn-primary">{() => null}</ConnectGate>
        </EmptyState>
      ) : loaded && !inOpenSeries && unclaimed.length === 0 ? (
        <EmptyState
          title="Nothing left in this book"
          subtitle="You have no orders, collateral or unclaimed series here."
        />
      ) : (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="space-y-6">
            <div className="empty:hidden">
              <PositionCard data={data} />
            </div>
            <div className="empty:hidden">
              <OpenOrdersCard data={data} />
            </div>
            <div className="empty:hidden">
              <AccountCard data={data} usdc={usdc} />
            </div>
          </div>
          <div className="space-y-6">
            <SettlementCard data={data} isLocalFork={isLocalFork} rollTo={undefined} />
          </div>
        </div>
      )}
    </>
  );
};
