"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { useAccount } from "wagmi";
import { TradeFooter } from "~~/components/trade/TradeFooter";
import { GlassCard } from "~~/components/trade/glass/GlassCard";
import { buildGlassModel } from "~~/components/trade/glass/glassMath";
import { UNKNOWN_RATE_OWNER, chainDisplayName, termListText, termRangeText } from "~~/components/trade/labels";
import { createLiveValue } from "~~/components/trade/liveValue";
import { Details } from "~~/components/trade/ui/Details";
import { FlowButtons } from "~~/components/trade/ui/FlowButtons";
import { QuestionHeader } from "~~/components/trade/ui/QuestionHeader";
import { anyMarketIdOf } from "~~/components/trade/ui/RateCardSource";
import { StepRail, type StepRailColumn } from "~~/components/trade/ui/StepRail";
import { useMediaQueryOnClient } from "~~/components/trade/ui/hooks";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useTradeBalances } from "~~/hooks/trade/useTradeBalances";
import { useTradeCatalogue } from "~~/hooks/trade/useTradeCatalogue";
import { useConnectGate } from "~~/hooks/useConnectGate";
import { track } from "~~/utils/analytics";
import { markOnboardingSeen } from "~~/utils/onboarding/storage";
import { useCurrentReferenceRate } from "~~/utils/swapMarkets";
import { formatRatePct } from "~~/utils/trade/payoff";
import { SECONDS_PER_DAY, defaultRateGroup } from "~~/utils/trade/rateGroups";
import { GET_STARTED_INTRO } from "~~/utils/trade/urlState";

export { GET_STARTED_INTRO } from "~~/utils/trade/urlState";

/**
 * The rail in intro mode: each of the five steps' name over what it decides, in literal words (§10.2). The term reads
 * the terms on offer ("1 to 90 days"), or "how long it runs" while the catalogue loads.
 */
const introRail = (days: number[]): StepRailColumn[] => [
  { label: "Rate", value: "live borrow rate" },
  { label: "Side", value: "pay or receive fixed" },
  { label: "Term", value: termRangeText(days) || "how long it runs" },
  { label: "Amount", value: "size in USDC" },
  { label: "Review", value: "allow, then open" },
];

/** The heading's id, so "← Intro" can hand focus back to it. */
const TITLE_ID = "get-started-title";

type LearnItem = {
  n: number;
  tone: "float" | "avg" | "fixed" | "ink";
  title: string;
  body: string;
};

/**
 * What you'll learn (§4.2), now inside "How it works" at every width, in its desktop wording (§10.4). Each number
 * wears its line's colour on the desktop glass (1 amber, 2 violet, 3 teal, 4 white, 5 teal), so the list keys the
 * glass's numbered callouts. Item 5 (learnTerm) names the terms on offer.
 */
const LEARN: readonly LearnItem[] = [
  { n: 1, tone: "float", title: "What you're trading", body: "A live borrow rate, and why it moves." },
  {
    n: 2,
    tone: "avg",
    title: "What it settles on",
    body: "Its average over the term, not where the rate ends. A sharp move can still close it early.",
  },
  {
    n: 3,
    tone: "fixed",
    title: "Up or Down",
    body: "Pay a fixed rate, or receive one.",
  },
  {
    n: 4,
    tone: "ink",
    title: "What you could make or lose",
    body: "Break-even, and the most you can lose or make.",
  },
];

/**
 * Item 5 names the terms on offer ("1, 30, 60 or 90 days."), or "Days to months." while the catalogue loads. Never
 * "the top" of the glass: below 1024 px the intro has no glass card (review r7).
 */
const learnTerm = (days: number[]): LearnItem => ({
  n: 5,
  tone: "fixed",
  title: "How long it runs",
  body: `${termListText(days) || "Days to months"}.`,
});

const LearnList = ({ days }: { days: number[] }) => (
  <ol className="ti-learn">
    {[...LEARN, learnTerm(days)].map(item => (
      <li key={item.n}>
        <span className={`ti-n ti-n--${item.tone}`} aria-hidden="true">
          {item.n}
        </span>
        <span>
          <b>{item.title}</b>
          {item.body}
        </span>
      </li>
    ))}
  </ol>
);

/**
 * One "What you need" line, its title only (§10.4; the old sub-lines live in "How it works"): a neutral bullet until
 * it is met, then a teal tick (never an empty checkbox).
 */
const Need = ({ met, title }: { met: boolean; title: string }) => (
  <li data-met={met || undefined}>
    <span className="ti-tick" aria-hidden="true">
      {met && (
        <svg width="12" height="12" viewBox="0 0 12 12" focusable="false">
          <path d="M2.5 6.2 5 8.5l4.5-5" fill="none" strokeWidth="2" strokeLinecap="round" />
        </svg>
      )}
    </span>
    <b>
      {title}
      {met && <span className="sr-only"> (done)</span>}
    </b>
  </li>
);

/**
 * "Connect now (optional)": RainbowKit's connect, as ConnectGate opens it, so the geofence, the Terms
 * and the free signature all happen up front (the post-connect gates are global); the intro stays up and its list
 * ticks. Hidden, row and all, while the region is blocked and once a wallet is connected.
 */
const ConnectNow = () => {
  const { blockedLabel } = useConnectGate();
  return (
    <ConnectButton.Custom>
      {({ account, chain, openConnectModal, mounted }) =>
        !mounted || blockedLabel || (account && chain) ? null : (
          <div className="ti-links">
            <button
              type="button"
              className="ts-link"
              onClick={() => {
                track("Wallet Connect Clicked", { entry: "inline" });
                openConnectModal();
              }}
            >
              Connect now (optional)
            </button>
          </div>
        )
      }
    </ConnectButton.Custom>
  );
};

export type GetStartedIntroProps = {
  /** Start: the flow opens on step 1. */
  onStart: () => void;
  /** Move focus to the heading on mount (the flow's "← Intro" brought the reader back here). */
  focusHeading?: boolean;
};

/**
 * The intro (§4.2, §5.3, §10.4): "Make your first rate trade." with the live network and the rate now, one line
 * (five steps, the most you can lose before you sign), what you need (titles only, at most three: a wallet, the funds
 * in one item; review r7), then Start, Connect now (optional), a closed "How it works" (what you'll learn, the
 * old sub-lines, the free-signature note and Swaps 101) and the access notice. From 1024 px an illustrative glass with
 * five numbered callouts sits beside the text; below that there is no glass card.
 *
 * Rendered by app/get-started/page.tsx inside the Scene, outside the chain-keyed flow. The page holds back first-visit
 * overlays (QuestAnnouncement) while it is pending or up. Start records it as seen, fires `Get Started Started` and
 * opens the flow.
 */
export const GetStartedIntro = ({ onStart, focusHeading = false }: GetStartedIntroProps) => {
  const catalogue = useTradeCatalogue();
  const groups = catalogue.status === "ready" ? catalogue.groups : undefined;
  const defaultKey = groups ? defaultRateGroup(groups)?.key : undefined;
  const group = groups?.find(g => g.key === defaultKey);
  const symbol = group?.symbol ?? "USDC";
  const rateOwner = group?.rateOwner ?? UNKNOWN_RATE_OWNER;
  const rateVenue = group?.rateVenue ?? null;
  const { referenceRateWad: todayWad } = useCurrentReferenceRate(anyMarketIdOf(group));
  // The terms on offer for the rail, learn item 5 and the glass's callout 5 (every live term, the 1-day included).
  const offeredTermSec = useMemo(() => (group ? group.terms.map(t => t.termSec) : []), [group]);
  const offeredDays = useMemo(() => offeredTermSec.map(sec => Math.round(sec / SECONDS_PER_DAY)), [offeredTermSec]);
  const { targetNetwork } = useTargetNetwork();
  const { address, isConnected } = useAccount();
  const { status: geoStatus, blockedLabel } = useConnectGate();
  const { tokenBalance, ethBalance } = useTradeBalances(group?.swapToken, address);
  const wide = useMediaQueryOnClient("(min-width: 1024px)");
  const blocked = geoStatus === "blocked";

  useEffect(() => track("Get Started Intro Viewed"), []);
  useEffect(() => {
    if (focusHeading) document.getElementById(TITLE_ID)?.focus({ preventScroll: true });
  }, [focusHeading]);

  // The glass is illustrative (§5.3): the rate now places today's line; no live figure is labelled on it. Desktop
  // only (§10.4): its numbered callouts key the "How it works" list.
  const rateFloorWad = group?.rateFloorWad ?? null;
  const chainName = chainDisplayName(targetNetwork.id, targetNetwork.name);
  const model = useMemo(
    () =>
      buildGlassModel({
        step: "intro",
        symbol,
        rateOwner,
        rateVenue,
        chainName,
        todayWad,
        preview: {},
        previewQuote: null,
        quote: null,
        offeredTermSec,
        targetWad: null,
        status: null,
        lock: null,
        rateFloorWad,
      }),
    [symbol, rateOwner, rateVenue, chainName, todayWad, rateFloorWad, offeredTermSec],
  );
  const played = useRef(new Set<string>());
  const [targetLive] = useState(() => createLiveValue<bigint | null>(null));

  const start = () => {
    if (blocked) return;
    markOnboardingSeen(GET_STARTED_INTRO);
    track("Get Started Started", { connected: isConnected });
    onStart();
  };

  return (
    <>
      <div className="ts-layout ti-intro">
        <div className="ts-layout__rail">
          <StepRail columns={introRail(offeredDays)} active={0} mode="intro" />
        </div>
        <div className="ts-layout__head">
          <QuestionHeader
            stepKey="intro"
            size="hero"
            eyebrow={{ label: "Get started · about 3 minutes" }}
            title="Make your first"
            accent="rate trade."
            headingId={TITLE_ID}
          />
        </div>
        <div className="ts-layout__body ti-body">
          <div className="ti-live">
            <span className="ts-chip ts-chip--live">
              <span className="ts-live-dot" aria-hidden="true" />
              Live on {chainName}
            </span>
            <span className="ti-live__rate">
              {rateOwner === UNKNOWN_RATE_OWNER ? symbol : `${rateOwner}'s ${symbol}`} borrow rate{" "}
              <span className="ti-live__num">{todayWad !== undefined ? formatRatePct(todayWad, "floor") : "—"}</span>
            </span>
          </div>
          <p className="ts-subtitle ti-lead">Five short steps. See the most you can lose before you sign.</p>
          <div className="ti-need">
            <h2 className="ti-h">What you need</h2>
            <ul className="ti-need__list">
              <Need met={isConnected} title="A wallet on Ethereum" />
              <Need
                met={
                  isConnected &&
                  tokenBalance !== undefined &&
                  tokenBalance > 0n &&
                  ethBalance !== undefined &&
                  ethBalance > 0n
                }
                title="USDC/USDT and a little ETH"
              />
            </ul>
          </div>
          <div className="ti-start">
            <div className="ts-review-bar ti-bar">
              <FlowButtons
                primary={
                  blocked
                    ? { label: "Not available in your region", disabled: true }
                    : { label: "Start", onClick: start }
                }
              />
            </div>
            <ConnectNow />
          </div>
          {blocked && blockedLabel && <p className="ti-note ti-note--blocked">{blockedLabel}</p>}
          {targetNetwork.testnet && process.env.NEXT_PUBLIC_ENV !== "prod" && (
            <p className="ti-note">
              Practising on a test network?{" "}
              <Link href="/faucet" className="ts-link">
                Get test {symbol} →
              </Link>
            </p>
          )}
          <Details summary="How it works" className="ti-more">
            <LearnList days={offeredDays} />
            <p>
              You connect only at the last step. We start you at $100; you can change it. The first time takes two
              transactions: a one-time Allow, then Open.
            </p>
            <p>When you connect, you&apos;ll accept the Terms and sign a free message. It costs no network fee.</p>
            <p>
              <Link href="/learn" className="ts-link">
                Read Swaps 101 first
              </Link>
            </p>
          </Details>
        </div>
        <div className="ts-layout__card">
          {wide === true && (
            <GlassCard model={model} size="desktop" slot="aside" playedLocks={played} targetLive={targetLive} />
          )}
        </div>
      </div>
      <TradeFooter variant="flow" />
    </>
  );
};
