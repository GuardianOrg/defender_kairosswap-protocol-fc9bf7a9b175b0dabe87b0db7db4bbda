"use client";

import ScrollReveal from "./ScrollReveal";
import { motion } from "motion/react";
import { TOTAL_VOLUME_STAT_ID, useProtocolHeroStats } from "~~/hooks/useProtocolHeroStats";
import { AUDITS, BACKERS, MEMBERSHIPS, RATE_FEEDS } from "~~/utils/heroStats";

/* eslint-disable @next/next/no-img-element */

const ease = [0.16, 1, 0.3, 1] as const;

/**
 * The proof row's left column: the protocol's Total Volume Swapped (useProtocolHeroStats), the same figure on every
 * network. A shimmer holds its place while it loads; if it fails to load the column is left out, and Backed by
 * centres on its own.
 */
function ProtocolVolume() {
  const { stats, isLoading } = useProtocolHeroStats();
  const volume = stats.find(s => s.id === TOTAL_VOLUME_STAT_ID);
  if (!volume) return null;
  return (
    <motion.div
      className="landing-hero__metric"
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.7, delay: 0.7, ease }}
    >
      <span className="kh-trust__label">{volume.label}</span>
      <div className="landing-hero__metric-card" aria-busy={isLoading}>
        {isLoading ? (
          <span className="landing-hero__metric-skeleton" aria-hidden="true" />
        ) : (
          <span className="landing-hero__metric-value">{volume.value}</span>
        )}
        <span className="landing-hero__metric-note">
          <span className="landing-hero__metric-dot" aria-hidden="true" />
          Live · all-time notional
        </span>
      </div>
    </motion.div>
  );
}

/**
 * Trust credentials (backers, auditors, rate feeds) in two styles:
 * - "hero": the landing treatment — badge rows (Audited by, Rate Feeds, Member; each tag links out), then the proof
 *   row: the protocol's volume on the left and the Backed by logo pill grid on the right, rendered inside the hero
 *   with entrance motion.
 * - "band": a quiet horizontal strip (used on the /markets hero).
 * Both read from utils/heroStats.ts.
 */
export default function LandingTrustSection({ variant }: { variant: "hero" | "band" }) {
  if (variant === "hero") {
    return (
      <>
        {/* Audited by / Rate Feeds / Member rows, above the backers */}
        <motion.div
          className="landing-hero__badges"
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.6, ease }}
        >
          <div className="kh-backed__row">
            <span className="kh-backed__label">Audited by</span>
            <div className="kh-backed__tags">
              {AUDITS.firms.map(name => (
                <a
                  key={name}
                  href={AUDITS.reports[name]}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="kh-backed__tag-link"
                >
                  <span className="kh-backed__tag">{name}</span>
                </a>
              ))}
            </div>
          </div>

          <div className="kh-backed__divider" />

          <div className="kh-backed__row">
            <span className="kh-backed__label">Rate Feeds</span>
            <div className="kh-backed__tags">
              {RATE_FEEDS.map(name => (
                <span key={name} className="kh-backed__tag">
                  {name}
                </span>
              ))}
            </div>
          </div>

          <div className="kh-backed__divider" />

          <div className="kh-backed__row">
            <span className="kh-backed__label">Member</span>
            <div className="kh-backed__tags">
              {MEMBERSHIPS.map(m => (
                <a key={m.name} href={m.url} target="_blank" rel="noopener noreferrer" className="kh-backed__tag-link">
                  <span className="kh-backed__tag">{m.name}</span>
                </a>
              ))}
            </div>
          </div>
        </motion.div>

        {/* Proof row: the protocol's volume, then Backed by (investor logos) */}
        <div className="landing-hero__proof">
          <ProtocolVolume />
          <motion.div
            className="landing-hero__trust"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.7, delay: 0.75, ease }}
          >
            <span className="kh-trust__label">Backed by</span>
            <div className="landing-hero__trust-logos">
              {BACKERS.map(b => (
                <a key={b.name} href={b.url} target="_blank" rel="noopener noreferrer" className="kh-trust__pill">
                  <img src={b.logo} alt={b.name} className={`kh-trust__logo kh-trust__logo--${b.logoFill}`} />
                  <span className="kh-trust__name">{b.name}</span>
                </a>
              ))}
            </div>
          </motion.div>
        </div>
      </>
    );
  }

  return (
    <section className="landing-trust" aria-label="Backers, auditors, and rate feeds">
      <ScrollReveal>
        <div className="landing-trust__inner">
          <div className="landing-trust__group">
            <span className="landing-trust__label">Backed by</span>
            <div className="landing-trust__items">
              {BACKERS.map(b => (
                <a key={b.name} href={b.url} target="_blank" rel="noopener noreferrer" className="landing-trust__link">
                  <img src={b.logo} alt={b.name} className={`landing-trust__logo landing-trust__logo--${b.logoFill}`} />
                </a>
              ))}
            </div>
          </div>

          <div className="landing-trust__divider" />

          <div className="landing-trust__group">
            <span className="landing-trust__label">Audited by</span>
            <div className="landing-trust__items">
              {AUDITS.firms.map(name => (
                <span key={name} className="landing-trust__tag">
                  {name}
                </span>
              ))}
            </div>
          </div>

          <div className="landing-trust__divider" />

          <div className="landing-trust__group">
            <span className="landing-trust__label">Rate Feeds</span>
            <div className="landing-trust__items">
              {RATE_FEEDS.map(name => (
                <span key={name} className="landing-trust__tag">
                  {name}
                </span>
              ))}
            </div>
          </div>
        </div>
      </ScrollReveal>
    </section>
  );
}
