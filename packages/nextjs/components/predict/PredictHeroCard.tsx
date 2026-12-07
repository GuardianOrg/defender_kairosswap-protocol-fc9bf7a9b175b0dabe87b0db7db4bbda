"use client";

import { useMemo } from "react";
import { PredictBookCard } from "./PredictBookCard";
import { SWIPE_DECK_QUERY, SwipeDeck } from "./SwipeDeck";
import { useBestBook } from "./useBestBook";
import { useMediaQuery } from "~~/components/trade/ui/hooks";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { ORDER_BOOK_USDC } from "~~/utils/orderBookFlag";
import { bookAddress, marketQuery, orderBookNetwork, predictBooks } from "~~/utils/orderBooks";
import { getAllNetworks, getTargetNetworks } from "~~/utils/scaffold-eth";

/**
 * The homepage's Predict card: the order book market with the best current spread (either side: how far the rate
 * now sits past that side's break-even), as PredictBookCard's hero. Every book loads as a hidden card until each has quoted (or the wait runs
 * out), then the best one shows first, and the card never swaps markets under the cursor. With no book quoting (the
 * series closed, or no orders), the first book shows. The books are a stack (SwipeDeck) on every screen: a touch screen
 * swipes through it, with a nudge to show it moves; a mouse steps through it with the arrows below.
 */
export const PredictHeroCard = () => {
  const { targetNetwork } = useTargetNetwork();
  const network = orderBookNetwork(targetNetwork, getTargetNetworks(), getAllNetworks());
  // Keyed on the network, so a switch starts the pick again.
  return <HeroPick key={network.id} chainId={network.id} />;
};

const HeroPick = ({ chainId }: { chainId: number }) => {
  const books = useMemo(() => predictBooks(chainId, ORDER_BOOK_USDC), [chainId]);
  const { chosen, spreads, report } = useBestBook(books);
  // The card is solid on a phone, where the one beneath can peek out; glass from md would show it through.
  const phone = useMediaQuery(SWIPE_DECK_QUERY);

  if (books.length === 0) return null;
  const top = chosen ? spreads[chosen.id] : undefined;
  const best = top !== null && top !== undefined && top > 0n ? chosen : undefined;
  return (
    <>
      {!chosen && <HeroCardSkeleton />}
      <SwipeDeck
        items={books}
        keyOf={profile => profile.id}
        deck={!!chosen}
        peek={phone}
        start={chosen ? books.indexOf(chosen) : 0}
        label="Live markets"
        render={profile => (
          <PredictBookCard
            variant="hero"
            hidden={!chosen}
            eyebrow={profile.id === best?.id ? "Best current spread" : "Live now"}
            profile={profile}
            book={bookAddress(chainId, profile, ORDER_BOOK_USDC)}
            chainId={chainId}
            bookLink={`/orderbook${marketQuery(chainId, profile.id, ORDER_BOOK_USDC)}`}
            onBestSpread={value => report(profile.id, value)}
          />
        )}
      />
    </>
  );
};

/** The hero card's shape while the books load, so the hero doesn't jump when it arrives. */
export const HeroCardSkeleton = () => (
  <div
    className="w-full rounded-3xl border border-base-content/10 bg-base-content/[0.03] p-4 sm:p-6"
    aria-busy="true"
    aria-label="Loading live markets"
  >
    <div className="flex items-start justify-between gap-4">
      <div className="flex items-center gap-3">
        <div className="skeleton size-11 shrink-0 rounded-xl" />
        <div className="space-y-2">
          <div className="skeleton h-3 w-24" />
          <div className="skeleton h-5 w-40" />
        </div>
      </div>
      <div className="space-y-2">
        <div className="skeleton ml-auto h-3 w-16" />
        <div className="skeleton h-8 w-24" />
      </div>
    </div>
    <div className="mt-5 grid grid-cols-2 gap-2 sm:gap-3">
      <div className="skeleton h-52 rounded-2xl sm:h-56" />
      <div className="skeleton h-52 rounded-2xl sm:h-56" />
    </div>
    <div className="skeleton mt-4 h-3 w-2/3" />
  </div>
);
