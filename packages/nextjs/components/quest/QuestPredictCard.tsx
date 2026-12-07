"use client";

import { useMemo } from "react";
import type { TradeResult } from "~~/app/orderbook/_components/TradeSuccess";
import { useBookSchedules } from "~~/app/orderbook/_components/useOrderBook";
import { PredictBookCard } from "~~/components/predict/PredictBookCard";
import { HeroCardSkeleton } from "~~/components/predict/PredictHeroCard";
import { useBestBook } from "~~/components/predict/useBestBook";
import { EmptyState } from "~~/components/ui/EmptyState";
import { competitionBooks } from "~~/utils/competitionBooks";
import { ORDER_BOOK_ENABLED, ORDER_BOOK_PATH, PREDICT_PATH } from "~~/utils/orderBookFlag";
import { bookAddress, marketQuery, predictBooks } from "~~/utils/orderBooks";
import { PLAYBOOK_QUEST, dailySeriesSeconds } from "~~/utils/quests/playbookQuest";

/**
 * The daily section's "See all": Predict's every book. That is /predict once the order book is on; before it (a dev or
 * local build), /predict is still the old swap cards and the books are previewed at /orderbook/predict.
 */
export const PREDICT_SEE_ALL_HREF = ORDER_BOOK_ENABLED ? PREDICT_PATH : `${ORDER_BOOK_PATH}/predict`;

/**
 * Today's best Predict card: the homepage hero's pick (the book with the best current spread, `useBestBook`) among
 * the books the quest scores, the real-USDC 1-day books on its order book chain (`dailySeriesSeconds`: Predict's
 * 7-day books aren't today's swap), shown as that one card. Its Up and Down open Predict's own trade ticket. Every
 * book quotes as a hidden card until the pick; the others then unmount, so only the chosen book keeps reading.
 */
export const QuestPredictCard = ({ onFilled }: { onFilled: (fill: TradeResult) => void }) => {
  const chainId = PLAYBOOK_QUEST.orderBookChainId;
  // Predict's live books that the quest also scores (`competitionBooks`, what the final calc reads), so a trade on
  // the card always counts.
  const listed = useMemo(() => {
    const scored = new Set(competitionBooks(chainId).map(b => b.book));
    return predictBooks(chainId, true).flatMap(profile => {
      const book = bookAddress(chainId, profile, true);
      return book && scored.has(book.toLowerCase()) ? [{ profile, book }] : [];
    });
  }, [chainId]);
  const addresses = useMemo(() => listed.map(l => l.book), [listed]);
  const { schedules, failed, retry } = useBookSchedules(chainId, addresses);
  const books = useMemo(
    () =>
      schedules
        ? listed
            .filter(l => schedules.get(l.book.toLowerCase())?.spacing === dailySeriesSeconds(PLAYBOOK_QUEST))
            .map(l => l.profile)
        : [],
    [listed, schedules],
  );
  const { chosen, spreads, report } = useBestBook(books);
  // "Best" only when the chosen book quoted a spread (of any sign); the fallback first book is just today's market.
  const quoted = chosen !== undefined && spreads[chosen.id] !== null && spreads[chosen.id] !== undefined;
  if (failed)
    return (
      <EmptyState title="Couldn't load today's markets" subtitle="Check your connection and try again.">
        {/* The read goes back to loading while it retries, so the card's skeleton shows meanwhile. */}
        <button type="button" className="btn btn-primary rounded-full!" onClick={retry}>
          Try again
        </button>
      </EmptyState>
    );
  if (listed.length === 0 || (schedules && books.length === 0))
    return <EmptyState title="No 24h markets open right now" />;
  const shown = books.filter(b => !chosen || b.id === chosen.id);
  return (
    <>
      {!chosen && <HeroCardSkeleton />}
      {shown.map(profile => (
        <PredictBookCard
          key={profile.id}
          variant="hero"
          hidden={!chosen}
          eyebrow={quoted ? "Best spread today" : "Today's market"}
          profile={profile}
          book={bookAddress(chainId, profile, true)}
          chainId={chainId}
          bookLink={`/orderbook${marketQuery(chainId, profile.id, true)}`}
          onBestSpread={value => report(profile.id, value)}
          onFilled={onFilled}
          surface="quest_predict"
        />
      ))}
    </>
  );
};
