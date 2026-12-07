"use client";

import { useEffect, useState } from "react";
import type { NextPage } from "next";
import { useAccount } from "wagmi";
import NetworkBanner from "~~/components/NetworkBanner";
import { BetCard } from "~~/components/bet/BetCard";
import { HowItWorks } from "~~/components/bet/HowItWorks";
import { MyBets } from "~~/components/bet/MyBets";
import { RoundsPanel } from "~~/components/bet/RoundsPanel";
import { EmptyState } from "~~/components/ui/EmptyState";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { BET_CHAIN, betMarketsOn } from "~~/utils/rateUpDown/markets";

// Static (env + deployedContracts), so the server and the client agree. The markets live on one chain whatever network
// the rest of the app is on; every write switches the wallet to it.
const CHAIN_ID = BET_CHAIN?.id;
const MARKETS = CHAIN_ID !== undefined ? betMarketsOn(CHAIN_ID) : [];

/**
 * Daily "up or down?" bets on Aave borrow rates (RateUpDown), served at /predict when NEXT_PUBLIC_BET_ENABLED=true
 * (app/predict/page.tsx). Each listed market gets a bet card; below are the
 * rounds being measured, the wallet's bets and the explainer. No query state, so the page stays static (no
 * useSearchParams / Suspense).
 */
export const BetPage: NextPage = () => {
  const { address: user } = useAccount();
  // wagmi restores a saved connection on the first client render, which the server render can't know about: hold
  // the wallet-only section until mounted so the two renders agree.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const grid = MARKETS.length > 1 ? "grid grid-cols-1 lg:grid-cols-2 gap-6" : "grid grid-cols-1 gap-6 max-w-xl mx-auto";

  return (
    <div className="container mx-auto px-4 py-8 max-lg:pt-3">
      <SectionHeader
        title="Bet"
        subtitle="Will Aave's borrow rate rise or fall from one day to the next? Call it, up or down."
      >
        <NetworkBanner variant="pill" />
      </SectionHeader>

      {CHAIN_ID === undefined ? (
        <EmptyState
          title="Rate bets launch soon on Ethereum"
          subtitle="Daily up-or-down rounds on the Aave USDC and USDT borrow rates."
        />
      ) : (
        <>
          <div className={grid}>
            {MARKETS.map(m => (
              <BetCard key={m.deploymentName} market={m} chainId={CHAIN_ID} />
            ))}
          </div>

          <section className="mt-14">
            <h2 className="text-2xl md:text-3xl font-semibold tracking-tight">Rounds in progress</h2>
            <p className="text-sm text-base-content/60 mt-1 mb-6">
              Betting has closed on these; their days are being measured now. All times UTC.
            </p>
            <div className={grid}>
              {MARKETS.map(m => (
                <RoundsPanel key={m.deploymentName} market={m} chainId={CHAIN_ID} />
              ))}
            </div>
          </section>

          {mounted && user && (
            <section id="my-bets" className="mt-14 scroll-mt-24">
              <h2 className="text-2xl md:text-3xl font-semibold tracking-tight">My bets</h2>
              <p className="text-sm text-base-content/60 mt-1 mb-6">
                Each open bet, where its round stands and what to do next. They&apos;re in your Portfolio too.
              </p>
              <div className={MARKETS.length > 1 ? "grid grid-cols-1 lg:grid-cols-2 gap-8 items-start" : grid}>
                {MARKETS.map(m => (
                  <MyBets key={m.deploymentName} market={m} chainId={CHAIN_ID} />
                ))}
              </div>
            </section>
          )}
        </>
      )}

      <HowItWorks />
    </div>
  );
};
