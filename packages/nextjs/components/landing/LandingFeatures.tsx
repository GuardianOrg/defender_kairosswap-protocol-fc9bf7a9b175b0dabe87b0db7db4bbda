"use client";

import { useRef } from "react";
import { motion, useInView } from "motion/react";

/**
 * Swaps 101 (/learn): what sets the protocol apart. Every claim here is scoped to what is allowlisted today.
 * Reduced motion comes from the page's MotionConfig (components/learn/LearnMotion.tsx), not useReducedMotion, whose
 * server and first client values differ and would cause a hydration mismatch.
 */

const RATE_CHIPS = ["Aave V3 USDC borrow", "Aave V3 USDT borrow", "Morpho Blue cbBTC/USDC borrow", "Ethereum"];

/** Shared gradient for the icons below, drawn from the landing tokens (light and dark). */
const iconGradient = (
  <svg width="0" height="0" className="absolute" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="feat-grad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" style={{ stopColor: "var(--l-accent)" }} />
        <stop offset="100%" style={{ stopColor: "var(--l-accent-2)" }} />
      </linearGradient>
    </defs>
  </svg>
);

const collateralIcon = (
  <svg width="48" height="48" viewBox="0 0 48 48" fill="none" aria-hidden="true">
    <rect x="4" y="20" width="16" height="24" rx="2" stroke="url(#feat-grad)" strokeWidth="1.5" />
    <rect x="28" y="20" width="16" height="24" rx="2" stroke="url(#feat-grad)" strokeWidth="1.5" />
    <path d="M 12,14 C 12,6 36,6 36,14" stroke="currentColor" strokeWidth="1" opacity="0.4" strokeDasharray="2 2" />
    <line x1="2" y1="46" x2="46" y2="46" stroke="currentColor" strokeWidth="1" opacity="0.3" />
  </svg>
);

const indexIcon = (
  <svg width="48" height="48" viewBox="0 0 48 48" fill="none" aria-hidden="true">
    <rect x="4" y="4" width="40" height="40" rx="8" stroke="currentColor" strokeWidth="1" opacity="0.3" />
    <path d="M 10,36 C 18,34 24,28 30,20 S 36,12 38,10" stroke="url(#feat-grad)" strokeWidth="2" fill="none" />
    <circle cx="10" cy="36" r="2.5" style={{ fill: "var(--l-accent)" }} />
    <circle cx="38" cy="10" r="2.5" style={{ fill: "var(--l-accent-2)" }} />
  </svg>
);

const composableIcon = (
  <svg width="48" height="48" viewBox="0 0 48 48" fill="none" aria-hidden="true">
    <rect x="6" y="6" width="16" height="16" rx="3" stroke="url(#feat-grad)" strokeWidth="1.5" />
    <rect x="26" y="6" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1" opacity="0.4" />
    <rect x="6" y="26" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1" opacity="0.4" />
    <rect x="26" y="26" width="16" height="16" rx="3" stroke="url(#feat-grad)" strokeWidth="1.5" />
    <line x1="22" y1="14" x2="26" y2="14" stroke="currentColor" strokeWidth="1" opacity="0.3" strokeDasharray="2 2" />
    <line x1="14" y1="22" x2="14" y2="26" stroke="currentColor" strokeWidth="1" opacity="0.3" strokeDasharray="2 2" />
    <line x1="34" y1="22" x2="34" y2="26" stroke="currentColor" strokeWidth="1" opacity="0.3" strokeDasharray="2 2" />
    <line x1="22" y1="34" x2="26" y2="34" stroke="currentColor" strokeWidth="1" opacity="0.3" strokeDasharray="2 2" />
  </svg>
);

const cardVariants = {
  hidden: { opacity: 0, y: 32, scale: 0.96 },
  visible: { opacity: 1, y: 0, scale: 1 },
};

const cardTransition = { duration: 0.7, ease: [0.16, 1, 0.3, 1] as const };

export default function LandingFeatures() {
  const ref = useRef<HTMLDivElement>(null);
  const isInView = useInView(ref, { once: true, margin: "-80px" });

  return (
    <section className="landing-section" aria-labelledby="landing-features-title">
      {iconGradient}
      <div className="landing-section__inner">
        <div className="landing-section__header landing-section__header--left">
          <h2 id="landing-features-title" className="landing-h2">
            What makes Kairos <em>different</em>
          </h2>
        </div>

        <motion.div
          ref={ref}
          className="landing-bento"
          initial="hidden"
          animate={isInView ? "visible" : "hidden"}
          variants={{ visible: { transition: { staggerChildren: 0.15 } } }}
        >
          {/* A (wide): markets are oracle-driven; scope stated as what is allowlisted (market_whitelist.ts) */}
          <motion.div
            className="landing-glass-card landing-bento__cell landing-bento__cell--a"
            variants={cardVariants}
            transition={cardTransition}
          >
            <div className="landing-glass-card__shimmer" />
            <div className="landing-glass-card__inner">
              <h3 className="landing-glass-card__title">Built for any onchain rate.</h3>
              <p className="landing-glass-card__desc">
                A market is built on an oracle, not wired to one lender, so any onchain rate with a dependable feed can
                become one. Live today on Ethereum: Aave V3 USDC and USDT borrow rates, and Morpho Blue&apos;s
                cbBTC/USDC borrow rate.
              </p>
              {/* Ink, not the raw accent: light-mode teal is about 2:1 at 12px. `!` beats the unlayered chip colour. */}
              <div className="landing-bento__chips">
                {RATE_CHIPS.map(chip => (
                  <span key={chip} className="landing-bento__chip text-[var(--l-accent-ink)]!">
                    {chip}
                  </span>
                ))}
              </div>
            </div>
          </motion.div>

          {/* B: settlement reads the lender's own borrow index (CumulativeIndexBorrow*.sol) */}
          <motion.div
            className="landing-glass-card landing-bento__cell landing-bento__cell--b"
            variants={cardVariants}
            transition={cardTransition}
          >
            <div className="landing-glass-card__shimmer" />
            <div className="landing-glass-card__inner">
              <div className="landing-glass-card__icon">{indexIcon}</div>
              <h3 className="landing-glass-card__title">Settlement reads the lender directly.</h3>
              <p className="landing-glass-card__desc">
                Swaps settle on the growth of the lender&apos;s variable-borrow index from entry to expiry, read from
                Aave V3 or Morpho Blue itself. A one-block spike barely moves it.
              </p>
            </div>
          </motion.div>

          {/* C: buyer collateral and LP backing are both posted at buySwap (SwapCore.sol) */}
          <motion.div
            className="landing-glass-card landing-bento__cell landing-bento__cell--c"
            variants={cardVariants}
            transition={cardTransition}
          >
            <div className="landing-glass-card__shimmer" />
            <div className="landing-glass-card__inner">
              <div className="landing-glass-card__icon">{collateralIcon}</div>
              <h3 className="landing-glass-card__title">Both sides post collateral up front.</h3>
              <p className="landing-glass-card__desc">
                You post collateral when a swap opens, and the pool locks collateral to back it. Nobody relies on a
                promise to pay later.
              </p>
            </div>
          </motion.div>

          {/* D (wide): SwapPositionWrapper.sol, optional and custodial */}
          <motion.div
            className="landing-glass-card landing-bento__cell landing-bento__cell--d"
            variants={cardVariants}
            transition={cardTransition}
          >
            <div className="landing-glass-card__shimmer" />
            <div className="landing-glass-card__inner landing-bento__cell-row">
              <div className="landing-glass-card__icon landing-bento__icon-lg">{composableIcon}</div>
              <div>
                <h3 className="landing-glass-card__title">Optionally wrap positions as ERC-721.</h3>
                <p className="landing-glass-card__desc">
                  Every swap is recorded onchain in your name. If you want a transferable token, you can wrap a position
                  as an ERC-721 NFT and redeem its settlement from the token later.
                </p>
              </div>
            </div>
          </motion.div>
        </motion.div>
      </div>
    </section>
  );
}
