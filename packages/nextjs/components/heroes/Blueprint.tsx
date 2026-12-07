/* eslint-disable @next/next/no-img-element */

/* ================================================================
   KAIROS HERO v11 — "Blueprint"
   Architectural blueprint aesthetic. Blue background, white lines,
   technical annotations, dimension markers, grid overlay.
   "Building interest rate infrastructure." Engineering metaphor.
   Courier-style annotations, Azeret Mono for data.
   ================================================================ */
import BlueprintPerpMotion from "./BlueprintPerpMotion";
import { useProtocolHeroStats } from "~~/hooks/useProtocolHeroStats";
import { AUDITS, BACKERS, ORACLES } from "~~/utils/heroStats";

export default function KairosHeroV11() {
  const { stats: protocolStats } = useProtocolHeroStats();
  return (
    <div className="kairos-hero-v11">
      {/* Blueprint grid */}
      <div className="kh11-grid" />

      {/* Corner markers */}
      <div className="kh11-corner kh11-corner--tl">┌</div>
      <div className="kh11-corner kh11-corner--tr">┐</div>
      <div className="kh11-corner kh11-corner--bl">└</div>
      <div className="kh11-corner kh11-corner--br">┘</div>

      {/* Perpetual motion illustration */}
      <BlueprintPerpMotion />

      {/* Hero */}
      <div className="kh11-hero">
        <div className="kh11-annotation kh11-annotation--tag kh11-anim" style={{ animationDelay: "0.1s" }}>
          <span className="kh11-annotation__line" />
          PROTOCOL: KAIROS INTEREST RATE SWAPS
        </div>

        <h1 className="kh11-h1 kh11-anim" style={{ animationDelay: "0.2s" }}>
          INTEREST RATE
          <br />
          <span className="kh11-h1__accent">SWAPS ONCHAIN</span>
        </h1>

        <div className="kh11-dimension kh11-anim" style={{ animationDelay: "0.3s" }}>
          <span className="kh11-dimension__end">├</span>
          <span className="kh11-dimension__line" />
          <span className="kh11-dimension__val">BET ON RATES · HEDGE RISK · FIXED YIELD</span>
          <span className="kh11-dimension__line" />
          <span className="kh11-dimension__end">┤</span>
        </div>

        <p className="kh11-sub kh11-anim" style={{ animationDelay: "0.4s" }}>
          The first fully on-chain interest rate swap protocol. Engineered for precision. Built for composability. Lock
          fixed yields or trade floating exposure.
        </p>

        <div className="kh11-btn-row kh11-anim" style={{ animationDelay: "0.5s" }}>
          <a href="#markets" className="kh11-btn kh11-btn--primary">
            SWAP RATES
          </a>
          <a
            href="https://docs.kairosswap.com"
            target="_blank"
            rel="noopener noreferrer"
            className="kh11-btn kh11-btn--secondary"
          >
            VIEW DOCS
          </a>
        </div>
      </div>

      {/* Specs table */}
      <div className="kh11-specs kh11-anim" style={{ animationDelay: "0.65s" }}>
        <div className="kh11-section-head">
          <span className="kh11-section-head__line" />
          <span>SPECIFICATIONS</span>
          <span className="kh11-section-head__line" />
        </div>
        <div className="kh11-specs-grid">
          {protocolStats.map(s => (
            <div key={s.id} className="kh11-spec">
              <span className="kh11-spec__id">{s.id}</span>
              <span className="kh11-spec__val">{s.value}</span>
              <span className="kh11-spec__label">{s.label}</span>
              <span className="kh11-spec__unit">{s.unit}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Backed by */}
      <div className="kh11-backers kh11-anim" style={{ animationDelay: "0.8s" }}>
        <div className="kh11-section-head">
          <span className="kh11-section-head__line" />
          <span>BACKED BY</span>
          <span className="kh11-section-head__line" />
        </div>
        <div className="kh11-backers-grid">
          {BACKERS.map(b => (
            <a key={b.name} href={b.url} target="_blank" rel="noopener noreferrer" className="kh11-backer">
              <img
                src={b.logo}
                alt={b.name}
                className={`kh11-backer__logo${"logoSize" in b && b.logoSize === "lg" ? " kh11-backer__logo--lg" : ""}`}
              />
              <span className="kh11-backer__name">{b.name}</span>
            </a>
          ))}
        </div>
      </div>

      {/* Footer */}
      <div className="kh11-footer kh11-anim" style={{ animationDelay: "0.95s" }}>
        ORACLES: {ORACLES.map(o => o.toUpperCase()).join(" · ")} &nbsp;&nbsp;|&nbsp;&nbsp; AUDIT:{" "}
        {AUDITS.firms.map(f => f.toUpperCase()).join(" & ")}
        &nbsp;&nbsp;
        <a href={AUDITS.reportUrl} target="_blank" rel="noopener noreferrer" className="kh11-footer__link">
          Read Reports →
        </a>
      </div>
    </div>
  );
}
