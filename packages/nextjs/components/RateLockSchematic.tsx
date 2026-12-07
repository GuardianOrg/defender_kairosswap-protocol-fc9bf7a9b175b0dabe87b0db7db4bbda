/**
 * Rate-lock schematic — the product story in one glance: a variable rate
 * line hits a lock point and flattens into a fixed line. All colors come
 * from theme tokens (primary / warning / success) so every theme renders
 * its own palette; line animations live in globals.css under `frl-*`.
 *
 * Used by FixedRateLoansBanner (markets page) and the /fix-rate page.
 */
export const RateLockSchematic = ({ className }: { className?: string }) => {
  return (
    <figure className={className} aria-hidden="true">
      <svg viewBox="0 0 640 200" className="w-full h-auto" fill="none">
        {/* Reference gridlines */}
        <g className="text-base-content" stroke="currentColor" strokeOpacity="0.1" strokeDasharray="4 8">
          <line x1="0" y1="40" x2="640" y2="40" />
          <line x1="0" y1="100" x2="640" y2="100" />
          <line x1="0" y1="160" x2="640" y2="160" />
        </g>

        {/* Variable-rate segment — jittery, unpredictable */}
        <g className="text-warning">
          <path
            className="frl-line-variable"
            d="M0 118 C 28 70 52 150 84 108 C 112 72 132 142 164 104 C 196 66 216 138 248 100 C 276 68 296 124 320 100"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeOpacity="0.9"
          />
          <text x="84" y="30" fill="currentColor" className="font-mono uppercase" fontSize="11" letterSpacing="3">
            Variable
          </text>
        </g>

        {/* Lock point annotation */}
        <g className="text-primary">
          <line x1="320" y1="16" x2="320" y2="184" stroke="currentColor" strokeOpacity="0.5" strokeDasharray="3 6" />
          <circle className="animate-pulse" cx="320" cy="100" r="12" fill="currentColor" fillOpacity="0.25" />
          <circle cx="320" cy="100" r="4" fill="currentColor" />
          {/* Padlock */}
          <g transform="translate(306 40)">
            <path d="M7 12 V8 a7 7 0 0 1 14 0 V12" stroke="currentColor" strokeWidth="3" />
            <rect x="2" y="12" width="24" height="17" fill="currentColor" />
            <circle cx="14" cy="20" r="2.5" className="text-base-200" fill="currentColor" />
          </g>
        </g>

        {/* Fixed-rate segment — flat, locked in */}
        <g className="text-success">
          <line x1="320" y1="100" x2="640" y2="100" stroke="currentColor" strokeOpacity="0.25" strokeWidth="9" />
          <line className="frl-line-fixed" x1="320" y1="100" x2="640" y2="100" stroke="currentColor" strokeWidth="3" />
          <line
            className="frl-line-flow"
            x1="320"
            y1="100"
            x2="640"
            y2="100"
            stroke="currentColor"
            strokeWidth="7"
            strokeOpacity="0.5"
          />
          <text x="480" y="80" fill="currentColor" className="font-mono uppercase" fontSize="11" letterSpacing="3">
            Fixed
          </text>
        </g>
      </svg>
    </figure>
  );
};
