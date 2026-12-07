import React, { useEffect, useRef, useState } from "react";
import HeroLiveMarkets from "./HeroLiveMarkets";
import HeroTicker from "./HeroTicker";
import LandingTrustSection from "~~/components/landing/LandingTrustSection";
import { useProtocolHeroStats } from "~~/hooks/useProtocolHeroStats";
import { MarketData } from "~~/utils/swapMarkets";

type HeroVariant = "buy" | "earn";

/* Signature element for the Earn variant: a thin compounding accrual curve
   that draws itself once under the "yield" headline — time doing the work. */
function AccrualCurve() {
  return (
    <svg className="kh-accrual" viewBox="0 0 320 40" fill="none" aria-hidden="true">
      <path
        className="kh-accrual__path"
        d="M2 36 C 80 34, 140 30, 200 22 C 250 15, 290 8, 318 3"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        pathLength={1}
      />
    </svg>
  );
}

/* One block-level line of the cycling headline: both variants stacked in the same
   grid cell so the line height never shifts; the active one rolls in from below
   while the outgoing one exits upward (see .kh-flipline in globals.aurora.css). */
function FlipLine({ variants, active, gradient }: { variants: [string, string]; active: 0 | 1; gradient?: boolean }) {
  return (
    <span className="kh-flipline">
      {variants.map((text, i) => (
        <span
          key={text}
          className={`kh-flipline__item${i === active ? " kh-flipline__item--active" : ""}${
            gradient ? " kh-headline__gradient" : ""
          }`}
        >
          {text}
        </span>
      ))}
    </span>
  );
}

const HEADLINE_FLIP_INTERVAL_MS = 4200;

/* Buy-variant headline: cycles "Convert variable rates / to fixed." with
   "Convert fixed rates / to variable." — the product works in both directions. */
function ConvertRatesHeadline() {
  const [active, setActive] = useState<0 | 1>(0);

  useEffect(() => {
    // Static under reduced motion — no auto-cycling loop.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const id = setInterval(() => setActive(a => (a === 0 ? 1 : 0)), HEADLINE_FLIP_INTERVAL_MS);
    return () => clearInterval(id);
  }, []);

  return (
    <h1 className="kh-headline kh-anim-up" style={{ animationDelay: "0.2s" }}>
      <span className="sr-only">Convert variable rates to fixed. Convert fixed rates to variable.</span>
      <span aria-hidden="true">
        <FlipLine variants={["Convert variable rates", "Convert fixed rates"]} active={active} />
        <FlipLine variants={["to fixed.", "to variable."]} active={active} gradient />
      </span>
    </h1>
  );
}

export default function KairosHero({
  markets,
  marketIds,
  variant = "buy",
  ready = false,
}: {
  markets?: MarketData[];
  marketIds?: string[];
  variant?: HeroVariant;
  /** Market list has settled; with no markets the ticker/rail show an empty state, not loaders. */
  ready?: boolean;
}) {
  const { stats: protocolStats } = useProtocolHeroStats();
  const [mousePos, setMousePos] = useState({ x: 50, y: 50 });
  const containerRef = useRef<HTMLDivElement>(null);
  const isEarn = variant === "earn";

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!containerRef.current) return;
    const r = containerRef.current.getBoundingClientRect();
    setMousePos({
      x: ((e.clientX - r.left) / r.width) * 100,
      y: ((e.clientY - r.top) / r.height) * 100,
    });
  };

  return (
    <div
      ref={containerRef}
      onMouseMove={handleMouseMove}
      className={`kairos-hero${isEarn ? " kairos-hero--earn" : ""}`}
    >
      {/* Atmospheric layers */}
      <div
        className="kh-mouse-gradient"
        style={{
          background: `radial-gradient(ellipse 80% 50% at ${mousePos.x}% ${mousePos.y * 0.6}%, var(--kh-mouse-1) 0%, transparent 60%),
                         radial-gradient(ellipse 60% 40% at 70% 20%, var(--kh-mouse-2) 0%, transparent 50%)`,
        }}
      />
      <div className="kh-orb kh-orb--1" />
      <div className="kh-orb kh-orb--2" />
      <div className="kh-orb kh-orb--3" />
      <div className="kh-grid-overlay" />
      <div className="kh-noise" />

      {/* Ticker — Buy rolls through pair fixed rates, Earn through per-pool LP yields */}
      <HeroTicker markets={markets} marketIds={marketIds} variant={variant} ready={ready} />

      {/* Hero body */}
      <div className="kh-body">
        <div className="kh-body__grid">
          {/* Left column */}
          <div className="kh-copy">
            <div className="kh-pill kh-anim-up" style={{ animationDelay: "0.1s" }}>
              <span className="kh-pill__dot" />
              {isEarn ? "Supply Liquidity · Ethereum Mainnet" : "Live on Ethereum Mainnet"}
            </div>
            {isEarn ? (
              <h1 className="kh-headline kh-anim-up" style={{ animationDelay: "0.2s" }}>
                Earn passive
                <br />
                <span className="kh-headline__gradient">yield.</span>
                <sup className="kh-headline__sup text-warning">*</sup>
                <AccrualCurve />
              </h1>
            ) : (
              <ConvertRatesHeadline />
            )}
            <p className="kh-subhead kh-anim-up" style={{ animationDelay: "0.35s" }}>
              {isEarn
                ? "Supply liquidity to interest rate swap markets. LPs earn from utilization fees, risk premiums, and rate-movement P&L — and can withdraw any time the market has available liquidity."
                : "A new onchain interest rate swap protocol. Lock in fixed yields or borrow rates for Aave, Morpho, and more."}
            </p>

            <div className="kh-cta-row kh-anim-up" style={{ animationDelay: "0.45s" }}>
              <a href="#markets" className="kh-btn kh-btn--primary">
                {isEarn ? "Supply Liquidity" : "Start Trading"}
              </a>
              <a
                href="https://docs.kairosswap.com"
                target="_blank"
                rel="noopener noreferrer"
                className="kh-btn kh-btn--secondary"
              >
                Read Docs
              </a>
            </div>
            {isEarn && (
              <p className="kh-footnote kh-anim-up" style={{ animationDelay: "0.5s" }}>
                * Yield is variable, depends on market activity, and is not guaranteed.
              </p>
            )}
            {/* A stat that failed to load is left out; with none left, so is the row. */}
            {protocolStats.length > 0 && (
              <div className="kh-stats kh-anim-up" style={{ animationDelay: "0.55s" }}>
                {protocolStats.map(s => (
                  <div key={s.id} className="kh-stat">
                    <div className="kh-stat__value">{s.value}</div>
                    <div className="kh-stat__label">{s.label}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Right column */}
          <HeroLiveMarkets markets={markets} marketIds={marketIds} view={isEarn ? "supply" : "buy"} ready={ready} />
        </div>
      </div>

      <LandingTrustSection variant="band" />
    </div>
  );
}
