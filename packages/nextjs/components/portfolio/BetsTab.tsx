"use client";

import Link from "next/link";
import { usePreviewHost } from "~~/components/PreviewHostGate";
import { MyBets } from "~~/components/bet/MyBets";
import { EmptyState } from "~~/components/ui/EmptyState";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";
import { BET_ENABLED } from "~~/utils/rateUpDown/betEnabled";
import { BET_CHAIN, betMarketsOn } from "~~/utils/rateUpDown/markets";

// Static (env + deployedContracts), so the server and the client agree.
const CHAIN_ID = BET_ENABLED ? BET_CHAIN?.id : undefined;
const MARKETS = CHAIN_ID !== undefined ? betMarketsOn(CHAIN_ID) : [];

/** Whether the Portfolio offers a Bets tab: the bet page is on and a market is listed. */
export const BETS_TAB_ENABLED = CHAIN_ID !== undefined && MARKETS.length > 0;

/**
 * The Portfolio's Bets tab: the connected wallet's rate up/down bets, each open one as a card with how to claim, and
 * the finished ones below, per market (the same MyBets the bet page shows). The bets are read for the connected wallet,
 * so viewing another address's portfolio says so instead.
 */
export const BetsTab = ({ isOwnWallet }: { isOwnWallet: boolean }) => {
  // Once the order book has Predict, the bet page is /predict/bet on preview hosts only; elsewhere the tab just keeps
  // claims reachable.
  const previewHost = usePreviewHost();
  const betPage = !ORDER_BOOK_ENABLED ? "/predict" : previewHost ? "/predict/bet" : undefined;
  if (CHAIN_ID === undefined) return null;
  if (!isOwnWallet) {
    return (
      <EmptyState
        title="Bets show for your own wallet"
        subtitle="Rate up/down bets are listed for the connected wallet only. Open your own portfolio to see yours."
      />
    );
  }
  return (
    <section>
      <div className="flex flex-wrap items-end justify-between gap-3 mb-6">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Rate bets</h2>
          <p className="text-sm text-base-content/60 mt-1 max-w-2xl">
            Your daily up-or-down bets on Aave borrow rates. Winnings and refunds wait here until you claim them; claims
            never expire.
          </p>
        </div>
        {betPage && (
          <Link href={betPage} className="btn btn-primary btn-sm">
            Place a bet
          </Link>
        )}
      </div>
      <div
        className={
          MARKETS.length > 1 ? "grid grid-cols-1 lg:grid-cols-2 gap-8 items-start" : "grid grid-cols-1 gap-6 max-w-xl"
        }
      >
        {MARKETS.map(m => (
          <MyBets key={m.deploymentName} market={m} chainId={CHAIN_ID} />
        ))}
      </div>
    </section>
  );
};
