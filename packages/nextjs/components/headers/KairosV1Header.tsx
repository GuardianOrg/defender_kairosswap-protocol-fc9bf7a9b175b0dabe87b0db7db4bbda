"use client";

import React from "react";
import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAccount } from "wagmi";
import { ArrowTrendingUpIcon, ArrowsRightLeftIcon } from "@heroicons/react/16/solid";
import { GET_STARTED_LINK, useMenuLinks } from "~~/components/Header";
import { FxToggle } from "~~/components/fx/FxToggle";
// import Krystals from "~~/components/Krystals";
import { RainbowKitCustomConnectButton } from "~~/components/scaffold-eth";
import { useTargetNetwork } from "~~/hooks/scaffold-eth/useTargetNetwork";
import { useOpenSwapCount } from "~~/hooks/useIndexer";
import { KLAIM_PROMPT_MIN } from "~~/hooks/useKlaimPrompt";
import { useKrystalsData } from "~~/hooks/useKrystalsData";
import { useOpenBetCount } from "~~/hooks/useOpenBetCount";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { isGetStartedPath } from "~~/utils/trade/urlState";

const NAV_LABEL_MAP: Record<string, string> = {
  Markets: "Markets",
  Predict: "Predict",
  Earn: "Earn",
  Leaderboard: "Leaderboard",
  Docs: "Docs",
  "Admin Tools": "Admin Tools",
};

/** A count chip on the Portfolio button: an icon and the number (capped at 99+). */
const CountChip = ({
  icon: Icon,
  count,
  title,
}: {
  icon: typeof ArrowsRightLeftIcon;
  count: number;
  title: string;
}) => (
  <span className="kv1h__portfolio-count" aria-hidden="true" title={title}>
    <Icon className="size-3" />
    {count > 99 ? "99+" : count}
  </span>
);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const krystalsFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

/**
 * The wallet's Krystals on the Portfolio button: 💎 and its total, claimed plus waiting to be claimed. With more than
 * KLAIM_PROMPT_MIN to claim, the diamond spins and bounces while a copy flies out, the beta header's animation.
 */
const KrystalsChip = ({
  total,
  klaimable,
  callToClaim,
}: {
  total: number;
  klaimable: number;
  callToClaim: boolean;
}) => (
  <span
    className={`kv1h__portfolio-count kv1h__krystals ${callToClaim ? "kv1h__krystals--claim" : ""}`}
    aria-hidden="true"
    title={callToClaim ? `${krystalsFormat.format(klaimable)} Krystals to claim` : "Krystals"}
  >
    <span className="kv1h__krystals-gem">
      💎
      {callToClaim && <span className="kv1h__krystals-fly">💎</span>}
    </span>
    {krystalsFormat.format(total)}
  </span>
);

/**
 * Wallet-scoped Portfolio link beside the connect button (desktop only; MobileTabBar has its own
 * Portfolio tab). It carries a chip per kind of open position: swaps (from the indexer) and rate
 * up/down bets (hooks/useOpenBetCount, still in play or with a payout to claim). Each chip stays
 * hidden while loading, on error and at zero, so it never shows a guessed count.
 */
const PortfolioButton = ({ address, isActive }: { address: string; isActive: boolean }) => {
  const { targetNetwork } = useTargetNetwork();
  const { data: swapCount = 0 } = useOpenSwapCount(indexerChainName(targetNetwork), address);
  const { count: betCount = 0 } = useOpenBetCount();
  const krystals = useKrystalsData({ address: address as `0x${string}` });
  // Hidden while loading and at zero, like the count chips.
  const krystalsTotal = krystals.isLoading ? 0 : krystals.totalNumeric;
  const callToClaim = krystals.hasKlaimable && krystals.klaimableNumeric > KLAIM_PROMPT_MIN;
  const open = [
    swapCount > 0 && plural(swapCount, "open swap"),
    betCount > 0 && plural(betCount, "open bet"),
    krystalsTotal > 0 && `${krystalsFormat.format(krystalsTotal)} Krystals`,
    callToClaim && `${krystalsFormat.format(krystals.klaimableNumeric)} to claim`,
  ].filter(Boolean);
  const label = open.length > 0 ? `Portfolio, ${open.join(", ")}` : "Portfolio";

  return (
    <Link
      href={swapCount === 0 && betCount > 0 ? "/portfolio?view=bets" : "/portfolio"}
      data-nav-menu="header"
      aria-label={label}
      aria-current={isActive ? "page" : undefined}
      className={`kv1h__portfolio hidden lg:inline-flex ${open.length > 0 ? "kv1h__portfolio--count" : ""} ${
        isActive ? "kv1h__portfolio--active" : ""
      }`}
    >
      Portfolio
      {swapCount > 0 && (
        <CountChip icon={ArrowsRightLeftIcon} count={swapCount} title={plural(swapCount, "open swap")} />
      )}
      {betCount > 0 && <CountChip icon={ArrowTrendingUpIcon} count={betCount} title={plural(betCount, "open bet")} />}
      {krystalsTotal > 0 && (
        <KrystalsChip total={krystalsTotal} klaimable={krystals.klaimableNumeric} callToClaim={callToClaim} />
      )}
    </Link>
  );
};

export const KairosV1Header = () => {
  const pathname = usePathname();
  // Portfolio isn't among them: it lives beside the connect button instead of in the capsule.
  const navLinks = useMenuLinks();
  // On /get-started its own pill does nothing (§9.5): a soft navigation would drop rate/term/step from the URL while
  // the flow kept its place, and the nav listener would reset the journey mid-flow. Restarting is the flow's job.
  const onGetStarted = isGetStartedPath(pathname ?? "");
  const { address } = useAccount();

  return (
    <header className="kv1h">
      {/* container mx-auto px-4 matches the page-content wrapper so the logo and
          connect button sit on the same gutters as the content below */}
      <nav className="kv1h__inner container mx-auto px-4">
        {/* Left: logo */}
        <div className="kv1h__left">
          {/* after: grows the hit area to 44px tall below lg without moving the logo. */}
          <Link
            href="/"
            data-nav-menu="header_logo"
            className="kv1h__logo max-lg:relative max-lg:after:absolute max-lg:after:inset-x-0 max-lg:after:-inset-y-2 max-lg:after:content-['']"
          >
            <Image src="/logo.svg" alt="Kairos" width={24} height={24} className="kv1h__logo-mark" />
            <span className="kv1h__logo-text">Kairos</span>
          </Link>
        </div>

        {/* Center: desktop nav */}
        <div className="kv1h__capsule hidden lg:flex">
          <ul className="kv1h__nav" data-nav-menu="header">
            {navLinks.map(({ label, href, target }) => {
              const inert = onGetStarted && href === GET_STARTED_LINK.href;
              const isActive = inert || pathname === href;
              const displayLabel = NAV_LABEL_MAP[label] || label;
              return (
                <li key={href}>
                  <Link
                    href={href}
                    target={target}
                    rel={target ? "noopener noreferrer" : undefined}
                    aria-current={inert ? "page" : undefined}
                    data-nav-inert={inert ? "" : undefined}
                    onClick={inert ? e => e.preventDefault() : undefined}
                    className={`kv1h__nav-link ${isActive ? "kv1h__nav-link--active" : ""}`}
                  >
                    {displayLabel}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Right: actions */}
        <div className="kv1h__right">
          {/* <Krystals /> */}
          <FxToggle />
          {address && <PortfolioButton address={address} isActive={pathname?.startsWith("/portfolio") ?? false} />}
          <RainbowKitCustomConnectButton />
        </div>
      </nav>
    </header>
  );
};
