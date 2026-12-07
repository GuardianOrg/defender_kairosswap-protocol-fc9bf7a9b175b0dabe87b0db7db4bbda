"use client";

import { type CSSProperties, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { RatesBoardSkeleton, RatesUnavailable } from "./ratesBoard/RatesBoardParts";
import { mainnet } from "viem/chains";
import { ArrowRightIcon } from "@heroicons/react/20/solid";
import { Eyebrow, Reveal, SERIF, TEXT_1, TEXT_2, TEXT_3 } from "~~/components/landing/UseCaseSection";
import { getUseCaseCta } from "~~/components/landing/useCases";
import { useIntersectionObserver } from "~~/hooks/useIntersectionObserver";
import { getTargetNetworks } from "~~/utils/scaffold-eth/networks";

/** The page's teal for the eyebrow bar (UseCaseSection reads `--uc`); the board belongs to no single use case. */
const SECTION_ACCENT = { "--uc": "var(--l-accent)" } as CSSProperties;

const marketsCta = getUseCaseCta("markets");
const earnCta = getUseCaseCta("earn");

/**
 * The live half (market list, quotes, variable rate, row labels and logos) is a separate chunk, fetched only once the
 * board is about to scroll into view, so none of its code or RPC reads reach the first paint. What loads statically
 * is this shell and RatesBoardParts (skeleton, footnote), whose imports the homepage already carries.
 */
const RatesBoardLive = dynamic(() => import("./ratesBoard/RatesBoardLive"), {
  ssr: false,
  loading: () => <RatesBoardSkeleton />,
});

/**
 * Homepage §4.4 / §6 (tasks/plan-homepage-use-cases.md): "Today's rates", the page's "shop all markets" section and
 * its only live element in v1. One row per rate index, one fixed rate per term, plus the variable rate today.
 *
 * - Lazy: nothing is read until the board is within ~200px of the viewport.
 * - Mainnet only: every allowlisted market is on Ethereum, and the "$10k" basis assumes dollar stablecoins, so on any
 *   other network (dev and preview builds default to Base) the numbers are not shown.
 * - Loan terms only: the 1-day markets are Predict's rate-signal markets, not fixed-rate terms (see
 *   useHomeRatesBoard), so the copy says "every rate Kairos fixes" rather than "every market".
 * - No listed markets hides the section; a failed read keeps the heading and buttons and drops the numbers.
 */
export default function LandingRatesBoard() {
  // The build's network, read from the dependency-free networks module: useTargetNetwork (and the store) import the
  // scaffold-eth barrel, which would drag the deployed-contracts bundle into this page's own entry.
  const onMainnet = getTargetNetworks()[0]?.id === mainnet.id;
  const [boardRef, nearViewport] = useIntersectionObserver({ rootMargin: "200px 0px", threshold: 0 });
  const [empty, setEmpty] = useState(false);

  // The network the numbers come from, which is only Ethereum: other networks (dev and preview builds) show no rates,
  // so they get no network badge either.
  const badge = onMainnet ? "Ethereum mainnet" : undefined;

  const live = onMainnet && nearViewport;
  const hidden = live && empty;

  return (
    <section
      id="markets"
      aria-labelledby="markets-title"
      hidden={hidden}
      style={SECTION_ACCENT}
      className="border-t border-[var(--l-glass-border)] py-16 md:py-24"
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <Reveal>
          <div className="flex flex-col gap-5 md:flex-row md:items-end md:justify-between md:gap-10">
            <div className="min-w-0 max-w-2xl">
              <Eyebrow>Markets</Eyebrow>
              <h2 id="markets-title" className={`${SERIF} mt-4 text-4xl leading-[1.08] md:text-5xl ${TEXT_1}`}>
                Today&apos;s rates
              </h2>
              <p className={`m-0 mt-5 text-lg leading-relaxed ${TEXT_2}`}>
                {/* No "live" and no "every market": true off mainnet and without the 1-day markets. */}
                Every rate Kairos fixes, the terms on offer, and today&apos;s fixed rate for each.
              </p>
            </div>
            {badge && (
              <p className="badge badge-outline m-0 h-auto shrink-0 gap-2 self-start border-[var(--l-glass-border)] px-3 py-1.5 text-[var(--l-text-2)]! md:self-auto">
                <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--l-accent)]" />
                {badge}
              </p>
            )}
          </div>
        </Reveal>

        <div ref={boardRef} className="mt-10 md:mt-12">
          {!onMainnet ? (
            <RatesUnavailable>Live rates are shown for Ethereum markets only.</RatesUnavailable>
          ) : live ? (
            <RatesBoardLive onEmptyChange={setEmpty} />
          ) : (
            <RatesBoardSkeleton />
          )}
        </div>

        <div className="mt-8 flex flex-col gap-x-8 gap-y-3 sm:flex-row sm:flex-wrap sm:items-center">
          <Link
            href={marketsCta.href}
            prefetch={false}
            className="btn btn-primary btn-lg gap-2 max-sm:w-full"
            data-analytics="rates_board_cta_click"
            data-cta="markets"
          >
            {marketsCta.label}
            <ArrowRightIcon className="size-5" aria-hidden="true" />
          </Link>
          <p className={`m-0 text-[15px] ${TEXT_3}`}>
            Rather take the other side?{" "}
            <Link
              href={earnCta.href}
              prefetch={false}
              className="link link-hover inline-flex min-h-11 items-center gap-1.5 font-semibold text-[var(--l-accent-ink)]!"
              data-analytics="rates_board_cta_click"
              data-cta="earn"
            >
              {earnCta.label}
              <ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
            </Link>
          </p>
        </div>
      </div>
    </section>
  );
}
