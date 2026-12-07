"use client";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import {
  type Direction,
  QUOTE_BUDGET,
  SIDE_OF,
  type SideQuote,
  bestSpread,
  formatSignedPct,
  quoteSide,
} from "./predictQuote";
import { useCardBook } from "./useCardBook";
import { createPortal } from "react-dom";
import { BetaSticker } from "~~/app/orderbook/_components/BetaSticker";
import { type TradeResult, TradeSuccess } from "~~/app/orderbook/_components/TradeSuccess";
import { bookSide, holdBookChain } from "~~/app/orderbook/_components/useBookWrite";
import { type ScheduledBook, isScheduled } from "~~/app/orderbook/_components/useOrderBook";
import { PredictOrder } from "~~/app/orderbook/predict/_components/PredictOrder";
import { InfoTip } from "~~/components/InfoTip";
import Modal from "~~/components/Modal";
import { track, useMarketViewed, useTicketBlocked } from "~~/utils/analytics";
import MARKET_IMAGES from "~~/utils/marketImgs";
import type { BookProfile } from "~~/utils/orderBooks";
import { formatDuration, formatRate, formatSignedBp, formatUsdc } from "~~/utils/rateOrderBook";

/** How often a card with no ticket open re-reads its book. */
const CARD_REFRESH_MS = 15_000;

/** Profit reads green; anything else (flat, a loss, unknown) stays muted. */
const gainColor = (gains: boolean) => (gains ? "text-success" : "text-base-content/50");

const RETURN_TIP = `The APR is the return to the end of the series at the current spread, annualized (simple). The return is what a new $${formatUsdc(QUOTE_BUDGET, 0)} position would make if the rate held where it is now until the series ends; the figure under the APR is that return itself, over the time left. Both are on the position's Total Required: its collateral plus the taker fee. The rate moves, so the result can be higher, lower or a loss.`;

/** One side as the card shows it: its APR and return if the rate holds, the rate it profits past, how far past it the rate is. */
type SideView = {
  direction: Direction;
  quote?: SideQuote;
  /** The time left in the series, which the return is over ("6h 12m"). */
  timeLeft: string;
  /** The rate the side profits past: the quote's break-even, else the best price plus or minus the fee. */
  rate?: bigint;
  /**
   * How far the rate now sits past `rate` on the side that gains (WAD per year): the quote's edge, against the rate
   * settlement can pay, else against the current rate itself.
   */
  edge?: bigint;
  /** What the side shows when its book has loaded with no orders on it; undefined while it loads. */
  empty?: string;
};

/** The hero card's small label above the market's name ("Best current spread", "Live now"). */
const eyebrowClass = "flex items-center gap-2 font-mono text-[11px] font-bold uppercase tracking-[0.14em] text-primary";

/**
 * An order book's Up/Down card on its current series: the rate now, then each side's APR on a new 10 USDC position if the
 * rate holds where it is (green while it gains) with its flat return over the time left, the rate it profits past and
 * today's spread to it. Picking a side opens the trade modal.
 *
 * `grid` is the /predict card; `hero` is the homepage's larger card, where each side is itself the button. A `hidden`
 * card loads and quotes its book without showing it, and `onBestSpread` hears its better side's spread once (null
 * when neither side quotes or the series isn't trading), so the homepage can pick the market to show.
 */
export const PredictBookCard = ({
  profile,
  book,
  chainId,
  bookLink,
  variant = "grid",
  eyebrow = "Live now",
  hidden = false,
  onBestSpread,
  surface = variant === "hero" ? "predict_hero" : "predict_card",
  onFilled,
}: {
  profile: BookProfile;
  book?: string;
  chainId: number;
  /** This book's order book page, on the same collateral. */
  bookLink: string;
  variant?: "grid" | "hero";
  /** The hero's small label above the market's name. */
  eyebrow?: string;
  hidden?: boolean;
  onBestSpread?: (value: bigint | null) => void;
  /** Where the card sits, for analytics. */
  surface?: string;
  /** Hears each fill as its receipt is read (the quest dashboard ticks today before the indexer has it). */
  onFilled?: (fill: TradeResult) => void;
}) => {
  const [picked, setPicked] = useState<Direction>();
  const [filled, setFilled] = useState<TradeResult | null>(null);
  const tradeOpen = picked !== undefined || filled !== null;
  // A pointer over the card, a tap or focus on it: the visitor may be about to trade.
  const [intent, setIntent] = useState(false);
  const engage = intent
    ? undefined
    : { onPointerEnter: () => setIntent(true), onPointerDown: () => setIntent(true), onFocus: () => setIntent(true) };
  // The cards quote the server's snapshot of the books at once (useCardBook), and read the book themselves once a
  // visitor engages: slowly until a ticket opens, which prices against the book at the trading pace, leaving it alone
  // while the series isn't trading, when only the rate now changes. They never show its trades.
  const data = useCardBook(profile, book, chainId, {
    live: intent || tradeOpen,
    refetchInterval: picked ? undefined : CARD_REFRESH_MS,
  });
  const { math, series } = data;
  const pick = (direction: Direction) => {
    track("Market Selected", { market: profile.title, side: bookSide(SIDE_OF[direction]) });
    setPicked(direction);
  };

  const seriesOpen = !!series && series.openedAt !== 0n;
  const tradingClosed = data.cutoff !== undefined && data.expiry !== undefined && data.now + data.cutoff >= data.expiry;
  const closed = series !== undefined && data.cutoff !== undefined && (!seriesOpen || tradingClosed);
  const fee = series?.takerFeeRate ?? 0n;
  const bestAsk = data.fillableAsks[0];
  const bestBid = data.fillableBids[0];
  const upQuote = closed ? undefined : quoteSide(data, "up");
  const downQuote = closed ? undefined : quoteSide(data, "down");
  const side = (direction: Direction, quote: SideQuote | undefined, empty: string): SideView => {
    const up = direction === "up";
    const best = up ? bestAsk : bestBid;
    // Before a quote (the series not open yet, or still loading), the best price with the fee on top.
    const rate =
      quote?.breakEven ??
      (math && best ? (up ? math.tickRate(best.tick) + fee : math.tickRate(best.tick) - fee) : undefined);
    const edge =
      quote?.edge ??
      (rate === undefined || data.currentRate === undefined
        ? undefined
        : up
          ? data.currentRate - rate
          : rate - data.currentRate);
    const timeLeft = data.expiry === undefined ? "--" : formatDuration(data.expiry - data.now);
    return {
      direction,
      quote,
      timeLeft,
      rate,
      edge,
      empty: rate === undefined && data.quotesKnown ? empty : undefined,
    };
  };
  const up = side("up", upQuote, "No offers");
  const down = side("down", downQuote, "No bids");
  // Only once the series has loaded: a card still loading shows its sides' buttons disabled, not "Opens shortly".
  const closedNote = !closed ? undefined : !seriesOpen ? "Opens shortly" : "Closed for this series";

  // The better side's spread, once the book can say: null when the series isn't trading or neither side quotes.
  const ready =
    !!math &&
    data.index !== undefined &&
    data.currentRate !== undefined &&
    (data.quotesKnown || data.fillableAsks.length + data.fillableBids.length > 0);
  const best = closed ? null : ready ? bestSpread(upQuote, downQuote) : undefined;
  const reported = useRef(false);
  useEffect(() => {
    if (best === undefined || reported.current || !onBestSpread) return;
    reported.current = true;
    onBestSpread(best);
  }, [best, onBestSpread]);

  // Ticket Blocked for what the card shows, to every visitor, so it measures the book rather than who is ready to
  // trade: the day not open or closed, or a side with no orders, once the series and its orders have loaded. A
  // hidden card shows nothing, so it reports nothing.
  const cardTicket = { product: "predict_book", market: profile.title, surface };
  const closedReason =
    hidden || series === undefined
      ? undefined
      : !seriesOpen
        ? "series_not_open"
        : tradingClosed
          ? "trading_closed"
          : undefined;
  const emptySide = (resting: readonly unknown[]) =>
    !hidden && series !== undefined && !closedReason && data.quotesKnown && resting.length === 0
      ? "no_liquidity"
      : undefined;
  useTicketBlocked(closedReason, cardTicket);
  useTicketBlocked(emptySide(data.fillableAsks), { ...cardTicket, side: bookSide(SIDE_OF.up) });
  useTicketBlocked(emptySide(data.fillableBids), { ...cardTicket, side: bookSide(SIDE_OF.down) });

  if (hidden) return null;

  const image = MARKET_IMAGES[profile.protocol];
  const rateNow = data.currentRate !== undefined ? formatRate(data.currentRate, 2) : "--";
  const endsIn = data.expiry === undefined ? "--" : formatDuration(data.expiry - data.now);
  const footnote = (
    <>
      On ${formatUsdc(QUOTE_BUDGET, 0)}, if the rate holds until the series ends
      {/* Above the ⓘ and growing leftward: the card clips a hover bubble, and there is room over the sides, not past
          the card's foot or its right edge. */}
      <InfoTip width="w-64" position="above" align="right" label="the APR">
        {RETURN_TIP}
      </InfoTip>
    </>
  );
  const ticket = (
    <>
      {picked && isScheduled(data) && (
        <PredictTicket
          data={data}
          direction={picked}
          onClose={() => setPicked(undefined)}
          onFilled={fill => {
            // The trade modal closes on any click outside it, so the confirmation replaces it rather than sitting on top.
            setPicked(undefined);
            setFilled(fill);
            onFilled?.(fill);
          }}
        />
      )}
      <TradeSuccess trade={filled} names="predict" bookLink={bookLink} onClose={() => setFilled(null)} />
    </>
  );

  if (variant === "hero")
    return (
      // Solid on a phone, where the card beneath peeks out of the stack (SwipeDeck) and glass would show it through; glass
      // from md, where the stack keeps the one beneath hidden. The blur and the glow only from lg: below it a large blur
      // keeps Safari repainting while it scrolls (globals.landing.css, RESPONSIVE).
      // The sticker overhangs the corner, so it sits on a wrapper outside the card, which clips its glow.
      <div className="relative w-full" {...engage}>
        <BetaSticker />
        <div className="relative w-full overflow-hidden rounded-3xl border border-base-content/10 bg-base-200 p-4 text-left shadow-2xl sm:p-6 md:bg-base-content/[0.03] lg:backdrop-blur-xl">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-28 left-1/2 h-56 w-3/4 -translate-x-1/2 rounded-full bg-primary/15 blur-3xl max-lg:hidden"
          />
          {/* On a phone the label takes its own line, where it fits on one; beside the name it would wrap. */}
          <div className={`relative mb-2 sm:hidden ${eyebrowClass}`}>
            <LiveDot />
            {eyebrow}
          </div>
          {/* Right padding keeps the rate clear of the sticker on the corner. */}
          <div className="relative flex items-start justify-between gap-4 pr-10">
            <div className="flex min-w-0 items-center gap-3">
              {image && <Image src={image} alt="" width={44} height={44} className="shrink-0 rounded-xl" />}
              <div className="min-w-0">
                <div className={`max-sm:hidden ${eyebrowClass}`}>
                  <LiveDot />
                  {eyebrow}
                </div>
                <h3 className="mt-0.5 truncate text-lg font-semibold text-base-content sm:text-xl">{profile.title}</h3>
              </div>
            </div>
            <div className="shrink-0 text-right">
              <div className="text-[11px] uppercase tracking-wide text-base-content/60">Rate now</div>
              <div className="font-mono text-2xl font-bold text-base-content sm:text-3xl">{rateNow}</div>
            </div>
          </div>

          <div className="relative mt-5 grid grid-cols-2 gap-2 sm:gap-3">
            <HeroSide view={up} closed={!!closedNote} onPick={() => pick("up")} />
            <HeroSide view={down} closed={!!closedNote} onPick={() => pick("down")} />
          </div>

          {closedNote && (
            <div className="relative mt-3 rounded-xl bg-base-content/[0.05] py-2 text-center text-sm font-semibold text-base-content/70">
              {closedNote}
            </div>
          )}

          <div className="relative mt-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-base-content/60">
            <span>{footnote}</span>
            <span>
              Ends in <span className="font-mono font-semibold text-base-content">{endsIn}</span>
            </span>
          </div>
          {ticket}
        </div>
      </div>
    );

  return (
    // The sticker overhangs the corner, so it sits on a wrapper outside the card, which clips what overflows it.
    <div className="relative h-full" {...engage}>
      <BetaSticker />
      <div className="card h-full bg-base-200 border border-base-300">
        <div className="card-body gap-4 p-5 sm:p-6">
          <div className="flex items-center justify-center gap-2">
            {image && <Image src={image} alt="" width={28} height={28} className="rounded" />}
            <h3 className="m-0 text-lg font-bold">{profile.title}</h3>
          </div>

          <div className="text-center">
            <div className="text-xs uppercase tracking-wide text-base-content/60">Rate now</div>
            <div className="font-mono text-4xl font-bold">{rateNow}</div>
            <div className="mt-1 text-xs text-base-content/60">
              Ends in <span className="font-semibold text-base-content">{endsIn}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <GridSide view={up} />
            <GridSide view={down} />
          </div>
          <div className="-mt-2 text-center text-[11px] text-base-content/60">{footnote}</div>

          {closedNote ? (
            <button className="btn btn-disabled w-full" disabled>
              {closedNote}
            </button>
          ) : (
            <div className="flex gap-2">
              <button className="btn btn-success flex-1" disabled={up.rate === undefined} onClick={() => pick("up")}>
                Up <span aria-hidden="true">↑</span>
              </button>
              <button className="btn btn-error flex-1" disabled={down.rate === undefined} onClick={() => pick("down")}>
                Down <span aria-hidden="true">↓</span>
              </button>
            </div>
          )}
        </div>
        {ticket}
      </div>
    </div>
  );
};

const sideLabel = (direction: Direction) => (direction === "up" ? "Up" : "Down");
const sideArrow = (direction: Direction) => (direction === "up" ? "↑" : "↓");

/**
 * The side's figures as both cards show them: the APR leads, the flat return over the time left sits under it. Green
 * only for what reads as a gain once rounded.
 */
const sideFigures = ({ quote, timeLeft, rate, edge }: SideView) => {
  const returnText = quote ? formatSignedPct(quote.returnToEnd) : "--";
  const edgeText = edge !== undefined ? formatSignedBp(edge) : "--";
  const aprText = quote ? formatSignedPct(quote.apr) : "--";
  const returnColor = gainColor(returnText.startsWith("+"));
  return {
    returnText,
    aprText,
    aprColor: gainColor(aprText.startsWith("+")),
    termText: quote ? (
      <>
        <span className={`font-mono font-semibold ${returnColor}`}>{returnText}</span> in {timeLeft}
      </>
    ) : (
      "--"
    ),
    rateText: rate !== undefined ? formatRate(rate, 2) : "--",
    edgeText,
    edgeColor: gainColor(edgeText.startsWith("+")),
  };
};

/** One side of the /predict card. */
const GridSide = ({ view }: { view: SideView }) => {
  const f = sideFigures(view);
  const above = view.direction === "up" ? "above" : "below";
  return (
    <div className="rounded-box bg-base-100 p-3 text-center">
      <div className="text-xs font-semibold uppercase tracking-wide text-base-content/70">
        {sideLabel(view.direction)} <span aria-hidden="true">{sideArrow(view.direction)}</span>
      </div>
      <div className="flex items-baseline justify-center gap-1">
        <span className={`whitespace-nowrap font-mono text-2xl font-bold ${f.aprColor}`}>{f.aprText}</span>
        <span className="text-[10px] font-semibold uppercase text-base-content/60">APR</span>
      </div>
      <div className="text-[11px] text-base-content/60">{f.termText}</div>
      <div className="mt-2 text-[11px] text-base-content/60">{view.empty ?? `profits if it averages ${above}`}</div>
      <div className="font-mono text-sm font-semibold">{f.rateText}</div>
      <div className="mt-1 text-xs text-base-content/70">
        Spread now <span className={`whitespace-nowrap font-mono font-semibold ${f.edgeColor}`}>{f.edgeText}</span>
      </div>
    </div>
  );
};

/** One side of the homepage card: the whole panel is the button that opens its trade. */
const HeroSide = ({ view, closed, onPick }: { view: SideView; closed: boolean; onPick: () => void }) => {
  const f = sideFigures(view);
  const isUp = view.direction === "up";
  const disabled = closed || view.rate === undefined;
  const above = isUp ? "above" : "below";
  return (
    <button
      type="button"
      onClick={onPick}
      disabled={disabled}
      aria-label={`${sideLabel(view.direction)}: ${f.aprText} APR, ${f.returnText} in ${view.timeLeft} if the rate holds, profits if it averages ${above} ${f.rateText}`}
      data-analytics="hero_cta_click"
      data-cta={`predict_${view.direction}`}
      className={`group flex min-w-0 flex-col items-stretch rounded-2xl border border-base-content/10 bg-base-100/50 p-3 text-left transition duration-200 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed sm:p-4 ${
        isUp
          ? "enabled:hover:border-success/60 enabled:hover:bg-success/[0.06]"
          : "enabled:hover:border-error/60 enabled:hover:bg-error/[0.06]"
      } enabled:hover:-translate-y-0.5`}
    >
      <span className="text-sm font-semibold text-base-content">
        {sideLabel(view.direction)} <span aria-hidden="true">{sideArrow(view.direction)}</span>
      </span>
      <span className="mt-1 flex flex-wrap items-baseline gap-x-1.5">
        <span className={`whitespace-nowrap font-mono text-3xl font-bold leading-tight sm:text-4xl ${f.aprColor}`}>
          {f.aprText}
        </span>
        <span className="text-xs font-semibold uppercase text-base-content/60">APR</span>
      </span>
      <span className="text-xs text-base-content/60">{f.termText}</span>
      <span className="mt-3 text-xs text-base-content/60">
        {view.empty ?? (
          <>
            profits if it averages {above}{" "}
            <span className="whitespace-nowrap font-mono font-semibold text-base-content">{f.rateText}</span>
          </>
        )}
      </span>
      <span className="mt-0.5 text-xs text-base-content/60">
        Spread now <span className={`whitespace-nowrap font-mono font-semibold ${f.edgeColor}`}>{f.edgeText}</span>
      </span>
      {!closed && (
        <span
          className={`btn btn-sm mt-3 w-full pointer-events-none ${isUp ? "btn-success" : "btn-error"} ${
            disabled ? "opacity-40" : ""
          }`}
          aria-hidden="true"
        >
          {sideLabel(view.direction)} {sideArrow(view.direction)}
        </span>
      )}
    </button>
  );
};

/** A pulsing dot for a live market; still under reduced motion. */
const LiveDot = () => (
  <span className="relative flex size-2" aria-hidden="true">
    <span className="absolute inline-flex size-full rounded-full bg-success opacity-75 motion-safe:animate-ping" />
    <span className="relative inline-flex size-2 rounded-full bg-success" />
  </span>
);

/** The trade modal, laid out like the swap markets' Predict modal: the market, then the order form for the side picked. */
const PredictTicket = ({
  data,
  direction,
  onClose,
  onFilled,
}: {
  data: ScheduledBook;
  direction: Direction;
  onClose: () => void;
  onFilled: (fill: TradeResult) => void;
}) => {
  const image = MARKET_IMAGES[data.profile.protocol];
  // Off an order book page (the quest dashboard) the network guard would move the wallet off the book's chain between
  // the approval and the trade: hold its exemption while the ticket is open. A no-op on /predict and /, already exempt.
  useEffect(() => holdBookChain(data.chainId), [data.chainId]);
  // While an approval or trade is under way the modal can't be dismissed: reopening it would allow a second one.
  const [busy, setBusy] = useState(false);
  // The modal's pinned footer, where the form puts its action so it is always on screen without scrolling.
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  // `Market Viewed` once per side shown while the window is open (opening, then each Up/Down switch to a side not
  // yet seen), as on the swap markets' Predict window.
  useMarketViewed(data.profile.title, direction);
  // Rendered into the body: the card's glass backdrop filter would otherwise contain the modal's fixed overlay.
  return createPortal(
    <Modal
      isOpen
      onClose={onClose}
      size="lg"
      // Full screen on a phone under 680px tall, where the form spreads its groups over the room there is
      // (PredictOrder's spacers); on a taller one, as tall as the form, so the button sits right under it.
      sheetSize="adaptive"
      dismissible={!busy}
      // The market and the side, in the modal's own title row beside its close button, so the size, leverage and APR
      // are the first things under it. What the side means is under Details & how it works.
      title={
        <span className="flex min-w-0 items-center gap-2.5">
          {image && <Image src={image} alt="" width={28} height={28} className="shrink-0 rounded" />}
          <span className="min-w-0 truncate">{data.profile.title}</span>
          <span className={`badge shrink-0 font-semibold ${direction === "up" ? "badge-success" : "badge-error"}`}>
            {sideLabel(direction)} <span aria-hidden="true">{sideArrow(direction)}</span>
          </span>
        </span>
      }
      footer={<div ref={setFooter} />}
    >
      <PredictOrder data={data} direction={direction} onFilled={onFilled} onBusyChange={setBusy} footer={footer} />
    </Modal>,
    document.body,
  );
};
