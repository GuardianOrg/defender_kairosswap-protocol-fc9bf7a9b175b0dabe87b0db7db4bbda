"use client";

import { type MouseEvent, useRef } from "react";
import Link from "next/link";
import LandingTrustSection from "./LandingTrustSection";
import ParallaxLayer from "./ParallaxLayer";
import OrbCluster from "./svg/OrbCluster";
import { getUseCaseCta } from "./useCases";
import { MotionConfig } from "motion/react";
import { ArrowRightIcon } from "@heroicons/react/20/solid";
import { PredictHeroCard } from "~~/components/predict/PredictHeroCard";
import { ALLIANCE_BADGE } from "~~/utils/heroStats";
import { ORDER_BOOK_ENABLED, PREDICT_PATH } from "~~/utils/orderBookFlag";

/* eslint-disable @next/next/no-img-element */

const predict = getUseCaseCta("predict");
const earn = getUseCaseCta("earn");

/** Entrance stagger, seconds. CSS-only (kh-anim-up), so the copy paints before hydration. */
const delay = (seconds: number) => ({ animationDelay: `${seconds}s` });

/**
 * Homepage hero, led by Predict (tasks/plan-predict-focus.md): the "Built on Ethereum" pill and Alliance badge, the
 * question, then the main CTA, which is today's order book market with the best current spread as a live Up/Down card
 * (components/predict/PredictHeroCard; a plain button to Predict with the order book off), two secondary links,
 * then the Audited by / Rate Feeds / Member rows and the proof row: the protocol's Total Volume Swapped beside Backed by
 * (LandingTrustSection). The pill, badge and trust badges are the live site's originals.
 * Fixed-rate loans, carry and Predict each have their own section further down the page.
 *
 * The section carries `.kairos-hero` itself (its --kh-* tokens, kh-anim-up and its unlayered spacing reset
 * stay inside the hero; the card undoes the reset, globals.landing.css "HERO PREDICT CARD").
 *
 * Under prefers-reduced-motion the kh-anim-up entrances are off (globals.aurora.css), the orbs' parallax is
 * pinned in CSS (globals.landing.css, REDUCED MOTION), and MotionConfig drops the trust block's slide, keeping
 * only its fade. Without that preference the trust block animates exactly as on the live site.
 */
export default function LandingHero() {
  // The pointer glow follows the cursor through CSS custom properties on its own layer, so moving the
  // mouse never re-renders the hero.
  const glowRef = useRef<HTMLDivElement>(null);
  const handleMouseMove = (e: MouseEvent<HTMLElement>) => {
    const glow = glowRef.current;
    if (!glow) return;
    const r = e.currentTarget.getBoundingClientRect();
    glow.style.setProperty("--hero-mx", `${((e.clientX - r.left) / r.width) * 100}%`);
    glow.style.setProperty("--hero-my", `${((e.clientY - r.top) / r.height) * 60}%`);
  };

  return (
    <section
      onMouseMove={handleMouseMove}
      className="kairos-hero landing-hero landing-hero--doors"
      aria-labelledby="landing-hero-title"
    >
      {/* Atmospheric layers */}
      <div ref={glowRef} className="landing-hero__mouse-gradient" aria-hidden="true" />
      <ParallaxLayer speed={-0.3} className="landing-hero__orbs">
        <OrbCluster />
      </ParallaxLayer>
      <div className="landing-hero__grid-overlay" aria-hidden="true" />
      <div className="landing-hero__noise" aria-hidden="true" />

      <div className="landing-hero__content">
        <div className="landing-hero__pill kh-anim-up">Built on Ethereum</div>

        <a
          href={ALLIANCE_BADGE.url}
          target="_blank"
          rel="noopener noreferrer"
          className="landing-hero__alliance kh-anim-up"
          style={delay(0.03)}
        >
          <img
            src={ALLIANCE_BADGE.darkSrc}
            alt="Backed by Alliance"
            width={192}
            height={24}
            className="landing-hero__alliance-img landing-hero__alliance-img--dark"
          />
          <img
            src={ALLIANCE_BADGE.lightSrc}
            alt="Backed by Alliance"
            width={192}
            height={24}
            className="landing-hero__alliance-img landing-hero__alliance-img--light"
          />
        </a>

        <h1 id="landing-hero-title" className="landing-hero__h1 kh-anim-up" style={delay(0.06)}>
          Which way are <span className="landing-hero__gradient-text">rates going?</span>
        </h1>

        <p className="landing-hero__subhead kh-anim-up" style={delay(0.12)}>
          DeFi rates move with every block. Call Up or Down on where they average, and see the most you can lose before
          you trade.
        </p>

        <div className="landing-hero__predict kh-anim-up" style={delay(0.18)}>
          {ORDER_BOOK_ENABLED ? (
            <PredictHeroCard />
          ) : (
            <Link
              href={predict.href}
              prefetch={false}
              className="btn btn-primary btn-lg gap-2 landing-hero__cta"
              data-analytics="hero_cta_click"
              data-cta="predict"
            >
              {predict.label}
              <ArrowRightIcon className="size-5" aria-hidden="true" />
            </Link>
          )}
        </div>

        <div className="landing-hero__more kh-anim-up" style={delay(0.3)}>
          {ORDER_BOOK_ENABLED && (
            <Link href={PREDICT_PATH} prefetch={false} className="landing-hero__textlink">
              <span>See every market</span>
              <ArrowRightIcon aria-hidden="true" />
            </Link>
          )}
          <Link href={earn.href} prefetch={false} className="landing-hero__textlink">
            <span>
              <span className="landing-hero__textlink-lead">Just want yield?</span> {earn.label}
            </span>
            <ArrowRightIcon aria-hidden="true" />
          </Link>
        </div>

        <MotionConfig reducedMotion="user">
          <LandingTrustSection variant="hero" />
        </MotionConfig>
      </div>
    </section>
  );
}
