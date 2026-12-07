/* eslint-disable @next/next/no-img-element */
import { AUDITS, BACKERS, ORACLES } from "~~/utils/heroStats";

export default function BackedBySection() {
  return (
    <div className="kh-backed kh-anim-up">
      <div className="kh-backed__row">
        <span className="kh-backed__label">Backed by</span>
        <div className="kh-backed__logos">
          {BACKERS.map(b => (
            <a key={b.name} href={b.url} target="_blank" rel="noopener noreferrer" className="kh-backed__item">
              <img src={b.logo} alt={b.name} className={`kh-backed__logo kh-backed__logo--${b.logoFill}`} />
              <span className="kh-backed__name">{b.name}</span>
            </a>
          ))}
        </div>
      </div>

      <div className="kh-backed__divider" />

      <div className="kh-backed__row">
        <span className="kh-backed__label">Oracles</span>
        <div className="kh-backed__tags">
          {ORACLES.map(name => (
            <span key={name} className="kh-backed__tag">
              {name}
            </span>
          ))}
        </div>
      </div>

      <div className="kh-backed__divider" />

      <div className="kh-backed__row">
        <span className="kh-backed__label">Audited by</span>
        <div className="kh-backed__tags">
          {AUDITS.firms.map(name => (
            <span key={name} className="kh-backed__tag">
              {name}
            </span>
          ))}
          <a href={AUDITS.reportUrl} target="_blank" rel="noopener noreferrer" className="kh-backed__report-link">
            Read Reports →
          </a>
        </div>
      </div>
    </div>
  );
}
