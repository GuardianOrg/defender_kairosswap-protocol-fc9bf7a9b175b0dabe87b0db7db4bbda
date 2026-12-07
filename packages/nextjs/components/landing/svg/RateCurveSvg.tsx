/** Theme tokens from .landing-root (globals.landing.css): one colour per use case, light and dark. */
const A1 = "var(--l-accent)";
const A2 = "var(--l-accent-2)";
const A3 = "var(--l-accent-3)";

export default function RateCurveSvg({ className = "" }: { className?: string }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="rc-grad1" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopOpacity="0.8" style={{ stopColor: A1 }} />
          <stop offset="100%" stopOpacity="0.8" style={{ stopColor: A2 }} />
        </linearGradient>
        <linearGradient id="rc-grad2" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopOpacity="0.5" style={{ stopColor: A2 }} />
          <stop offset="100%" stopOpacity="0.5" style={{ stopColor: A3 }} />
        </linearGradient>
        <linearGradient id="rc-grad3" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopOpacity="0.3" style={{ stopColor: A1 }} />
          <stop offset="100%" stopOpacity="0.3" style={{ stopColor: A2 }} />
        </linearGradient>
        <filter id="rc-glow">
          <feGaussianBlur stdDeviation="3" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <mask id="rc-fade">
          <radialGradient id="rc-fadeg" cx="50%" cy="50%" r="55%">
            <stop offset="0%" stopColor="white" />
            <stop offset="100%" stopColor="black" />
          </radialGradient>
          <rect width="600" height="400" fill="url(#rc-fadeg)" />
        </mask>
        <style>{`
          .rc-node1 { animation: rc-travel1 6s ease-in-out infinite; }
          .rc-node2 { animation: rc-travel2 8s ease-in-out infinite; }
          .rc-node3 { animation: rc-travel3 7s ease-in-out infinite; }
          @keyframes rc-travel1 {
            0% { offset-distance: 0%; } 100% { offset-distance: 100%; }
          }
          @keyframes rc-travel2 {
            0% { offset-distance: 0%; } 100% { offset-distance: 100%; }
          }
          @keyframes rc-travel3 {
            0% { offset-distance: 0%; } 100% { offset-distance: 100%; }
          }
          @media (prefers-reduced-motion: reduce) {
            .rc-node1, .rc-node2, .rc-node3 { animation: none; }
          }
        `}</style>
      </defs>

      {/* Grid background */}
      <g mask="url(#rc-fade)" opacity="0.15">
        {Array.from({ length: 11 }).map((_, i) => (
          <line key={`h${i}`} x1="0" y1={i * 40} x2="600" y2={i * 40} stroke="currentColor" strokeWidth="0.5" />
        ))}
        {Array.from({ length: 16 }).map((_, i) => (
          <line key={`v${i}`} x1={i * 40} y1="0" x2={i * 40} y2="400" stroke="currentColor" strokeWidth="0.5" />
        ))}
      </g>

      {/* Rate curve 3 (background) */}
      <path
        d="M 0,280 C 80,250 140,220 200,240 S 320,310 400,260 S 520,180 600,200"
        fill="none"
        stroke="url(#rc-grad3)"
        strokeWidth="2"
      />

      {/* Rate curve 2 */}
      <path
        d="M 0,220 C 100,180 160,260 240,200 S 360,120 440,180 S 540,240 600,160"
        fill="none"
        stroke="url(#rc-grad2)"
        strokeWidth="2.5"
      />

      {/* Rate curve 1 (foreground) */}
      <path
        d="M 0,300 C 60,260 120,180 200,160 S 320,200 400,140 S 520,100 600,120"
        fill="none"
        stroke="url(#rc-grad1)"
        strokeWidth="3"
        filter="url(#rc-glow)"
      />

      {/* Traveling nodes */}
      <circle
        r="5"
        filter="url(#rc-glow)"
        className="rc-node1"
        style={{ fill: A1, offsetPath: "path('M 0,300 C 60,260 120,180 200,160 S 320,200 400,140 S 520,100 600,120')" }}
      />
      <circle
        r="4"
        filter="url(#rc-glow)"
        className="rc-node2"
        style={{
          fill: A2,
          offsetPath: "path('M 0,220 C 100,180 160,260 240,200 S 360,120 440,180 S 540,240 600,160')",
        }}
      />
      <circle
        r="3.5"
        className="rc-node3"
        style={{ fill: A3, offsetPath: "path('M 0,280 C 80,250 140,220 200,240 S 320,310 400,260 S 520,180 600,200')" }}
      />

      {/* Rate labels */}
      <text x="20" y="30" fill="currentColor" fontSize="11" opacity="0.4">
        RATE %
      </text>
      <text x="520" y="390" fill="currentColor" fontSize="11" opacity="0.4">
        TIME →
      </text>
    </svg>
  );
}
