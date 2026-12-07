"use client";

import { Suspense } from "react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { QueueListIcon } from "@heroicons/react/24/outline";
import { PredictPage } from "~~/components/PredictPage";
import { TermSegmentedControl } from "~~/components/TermSegmentedControl";
import { PredictBookCard } from "~~/components/predict/PredictBookCard";
import { SWIPE_DECK_QUERY, SwipeDeck } from "~~/components/predict/SwipeDeck";
import { useMediaQueryOnClient } from "~~/components/trade/ui/hooks";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { marketClickAttrs, track } from "~~/utils/analytics";
import { ORDER_BOOK_USDC } from "~~/utils/orderBookFlag";
import { bookAddress, marketQuery, orderBookNetwork, predictBooks } from "~~/utils/orderBooks";
import { getAllNetworks, getTargetNetworks } from "~~/utils/scaffold-eth";

/**
 * Up/Down cards on the order books' current series (components/predict/PredictBookCard), a stack to swipe
 * through on a phone. "All markets" adds the main protocol's markets as prediction cards, at every term, once
 * LONGER_TERMS is on.
 */
/** The Predict page on the order books: /predict once the order book is on, /orderbook/predict before. */
export const PredictBooksPage = () => (
  <Suspense fallback={<LoadingState />}>
    <PredictContent />
  </Suspense>
);

/**
 * `?collateral=usdc` or `?collateral=kusd` picks the real-USDC or the kUSD test books (the order book page
 * switches one book with `?book=`); anything else, the build's own (real USDC in production).
 */
const collateralParam = (value: string | null) =>
  value === "usdc" ? true : value === "kusd" ? false : ORDER_BOOK_USDC;

/**
 * Off for now, with the "1 day | All markets" toggle hidden: the longer-term markets are the main protocol's, on
 * mainnet, priced and traded differently from the order books, so they can't yet show as the same cards. Until they
 * can, the page shows the order books' current series alone, and `?view=all` opens on it too.
 */
const LONGER_TERMS = false;

/** `?view=all` adds the main protocol's markets; the page opens on the current order book series alone. */
const ALL_VIEW = "all";
const VIEWS = [
  { value: "1d", label: "1 day" },
  { value: ALL_VIEW, label: "All markets" },
];

const PredictContent = () => {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const usdc = collateralParam(params.get("collateral"));
  const view = LONGER_TERMS && params.get("view") === ALL_VIEW ? ALL_VIEW : "1d";
  const { targetNetwork } = useTargetNetwork();
  const network = orderBookNetwork(targetNetwork, getTargetNetworks(), getAllNetworks());
  const books = predictBooks(network.id, usdc);
  const deck = useMediaQueryOnClient(SWIPE_DECK_QUERY) === true;
  const proModeLink = books[0] ? `/orderbook${marketQuery(network.id, books[0].id, usdc)}` : "/orderbook";

  // Only a pick away from the default is kept in the URL, so /predict stays the order books alone.
  const setView = (value: string) => {
    track("Filter Used", { filter: "view", value });
    const next = new URLSearchParams(params.toString());
    if (value === ALL_VIEW) next.set("view", ALL_VIEW);
    else next.delete("view");
    router.replace(next.size > 0 ? `${pathname}?${next}` : (pathname ?? "/predict"), { scroll: false });
  };

  return (
    <div className="container mx-auto px-4 py-12 max-w-6xl">
      <SectionHeader
        title="Predict the rate"
        subtitle="Up profits if the rate averages above its quote by the end of its series; Down profits if it averages below. The quotes are the order book's best prices."
      />
      {LONGER_TERMS && (
        <div className="mx-auto mb-8 w-full max-w-xs lg:flex lg:max-w-none lg:justify-center">
          <TermSegmentedControl options={VIEWS} value={view} onChange={setView} ariaLabel="Markets" />
        </div>
      )}
      {/* The cards are the default; pro mode is the same books on the order book page, with limit orders and the full
          depth. */}
      <div className="mb-8 flex justify-center">
        <Link
          href={proModeLink}
          className="btn btn-outline btn-sm gap-1.5"
          {...(books[0] && marketClickAttrs(books[0].title, "predict_pro_mode"))}
        >
          <QueueListIcon className="size-4" aria-hidden="true" />
          Pro mode
          <span className="font-normal text-base-content/60">· order book</span>
        </Link>
      </div>
      {books.length === 0 ? (
        <EmptyState title={`No order books on ${network.name}`} subtitle="Nothing to predict on this network yet." />
      ) : (
        <SwipeDeck
          items={books}
          keyOf={profile => profile.id}
          deck={deck}
          gridClassName="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3"
          label="Live markets"
          render={profile => (
            <PredictBookCard
              profile={profile}
              book={bookAddress(network.id, profile, usdc)}
              chainId={network.id}
              bookLink={`/orderbook${marketQuery(network.id, profile.id, usdc)}`}
            />
          )}
        />
      )}
      {view === ALL_VIEW && (
        <section className="mt-12" aria-labelledby="predict-longer-terms">
          <h2 id="predict-longer-terms" className="text-2xl font-bold">
            Longer-term markets
          </h2>
          <p className="mt-2 mb-6 max-w-3xl text-sm text-base-content/70">
            The main protocol&apos;s markets, at every term. Up profits if the rate averages above Up&apos;s break-even
            over the term; Down profits if it averages below Down&apos;s. Longer terms usually start with a negative
            return and can be liquidated before expiry, so they suit experienced traders.
          </p>
          <PredictPage embedded />
        </section>
      )}
    </div>
  );
};
