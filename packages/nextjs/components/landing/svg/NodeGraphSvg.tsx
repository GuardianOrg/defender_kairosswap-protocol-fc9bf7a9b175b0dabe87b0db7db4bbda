/** Theme tokens from .landing-root (globals.landing.css), so the drawing follows light and dark. */
const ACCENT = { fill: "var(--l-accent)" };
const ACCENT_2 = { fill: "var(--l-accent-2)" };

export default function NodeGraphSvg({ className = "" }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="ng-grad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" style={{ stopColor: "var(--l-accent)" }} />
          <stop offset="100%" style={{ stopColor: "var(--l-accent-2)" }} />
        </linearGradient>
        <filter id="ng-glow">
          <feGaussianBlur stdDeviation="4" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <filter id="ng-glowStrong">
          <feGaussianBlur stdDeviation="8" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <style>{`
          .ng-flow { stroke-dasharray: 8 12; animation: ng-dash 2s linear infinite; }
          .ng-flow-rev { stroke-dasharray: 8 12; animation: ng-dash-rev 2s linear infinite; }
          .ng-pulse { animation: ng-p 3s ease-in-out infinite; }
          .ng-pulse-2 { animation: ng-p 3s ease-in-out infinite 1s; }
          .ng-ring { animation: ng-spin 20s linear infinite; }
          @keyframes ng-dash { to { stroke-dashoffset: -20; } }
          @keyframes ng-dash-rev { to { stroke-dashoffset: 20; } }
          @keyframes ng-p { 0%,100% { opacity: 0.4; r: 6; } 50% { opacity: 1; r: 8; } }
          @keyframes ng-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
          @media (prefers-reduced-motion: reduce) {
            .ng-flow, .ng-flow-rev, .ng-pulse, .ng-pulse-2, .ng-ring { animation: none; }
          }
        `}</style>
      </defs>

      {/* Oracle nodes (left) */}
      <g>
        <text x="60" y="100" fill="currentColor" fontSize="10" textAnchor="middle" opacity="0.65">
          ORACLE
        </text>
        {[130, 200, 270].map((y, i) => (
          <g key={`oracle-${i}`}>
            <circle cx="60" cy={y} r="22" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.3" />
            <circle cx="60" cy={y} r="14" fill="none" stroke="url(#ng-grad)" strokeWidth="1.5" opacity="0.8" />
            <circle cx="60" cy={y} r="4" style={ACCENT} opacity="0.8" className={i === 1 ? "ng-pulse" : "ng-pulse-2"} />
            {/* Flow line to core */}
            <line
              x1="82"
              y1={y}
              x2="230"
              y2={200}
              stroke="url(#ng-grad)"
              strokeWidth="1.5"
              className="ng-flow"
              opacity="0.7"
            />
          </g>
        ))}
      </g>

      {/* Central hub — Kairos Core */}
      <g>
        <circle
          cx="300"
          cy="200"
          r="60"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.8"
          strokeDasharray="3 6"
          opacity="0.2"
          className="ng-ring"
          style={{ transformOrigin: "300px 200px" }}
        />
        <circle
          cx="300"
          cy="200"
          r="45"
          fill="none"
          stroke="url(#ng-grad)"
          strokeWidth="2.5"
          opacity="0.85"
          filter="url(#ng-glow)"
        />
        <circle cx="300" cy="200" r="28" fill="none" stroke="currentColor" strokeWidth="1" opacity="0.4" />
        <circle cx="300" cy="200" r="12" fill="url(#ng-grad)" opacity="0.5" filter="url(#ng-glowStrong)" />
        <circle cx="300" cy="200" r="5" style={ACCENT} opacity="0.9" />
        <text x="300" y="280" fill="currentColor" fontSize="10" textAnchor="middle" opacity="0.65">
          SWAP CORE
        </text>
      </g>

      {/* Output nodes (right) */}
      <g>
        {/* LP Pool */}
        <line
          x1="345"
          y1="180"
          x2="460"
          y2="140"
          stroke="url(#ng-grad)"
          strokeWidth="1.5"
          className="ng-flow-rev"
          opacity="0.7"
        />
        <rect
          x="460"
          y="115"
          width="100"
          height="50"
          rx="12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          opacity="0.3"
        />
        <rect
          x="462"
          y="117"
          width="96"
          height="46"
          rx="10"
          fill="none"
          stroke="url(#ng-grad)"
          strokeWidth="1"
          opacity="0.4"
        />
        <text x="510" y="138" fill="currentColor" fontSize="10" textAnchor="middle" opacity="0.7">
          LP POOL
        </text>
        <text x="510" y="154" style={ACCENT} fontSize="11" textAnchor="middle" opacity="0.8">
          YIELD →
        </text>

        {/* Swap */}
        <line
          x1="345"
          y1="200"
          x2="460"
          y2="240"
          stroke="url(#ng-grad)"
          strokeWidth="1.5"
          className="ng-flow-rev"
          opacity="0.7"
        />
        <rect
          x="460"
          y="215"
          width="100"
          height="50"
          rx="12"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          opacity="0.3"
        />
        <rect
          x="462"
          y="217"
          width="96"
          height="46"
          rx="10"
          fill="none"
          stroke="url(#ng-grad)"
          strokeWidth="1"
          opacity="0.4"
        />
        <text x="510" y="238" fill="currentColor" fontSize="10" textAnchor="middle" opacity="0.7">
          SWAP
        </text>
        <text x="510" y="254" style={ACCENT_2} fontSize="11" textAnchor="middle" opacity="0.8">
          FIXED↔VAR
        </text>
      </g>

      {/* Decorative particles */}
      <circle cx="180" cy="150" r="2" style={ACCENT} opacity="0.5" className="ng-pulse" />
      <circle cx="420" cy="180" r="2" style={ACCENT_2} opacity="0.5" className="ng-pulse-2" />
      <circle cx="200" cy="260" r="1.5" style={ACCENT} opacity="0.4" className="ng-pulse-2" />
    </svg>
  );
}
