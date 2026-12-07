"use client";

import { useId } from "react";
import "./FixedRateGraphic.css";
import { useIntersectionObserver } from "~~/hooks/useIntersectionObserver";

/**
 * Homepage fixed-rate section visual (LandingFixedRates). Aave's variable borrow rate moves; a padlock locks the
 * rate, and from then on the borrower's cost is a flat line inside a protected range, while Aave's rate keeps
 * moving inside that range. Illustrative: no real rates, no numbers on the rate axis.
 *
 * Two drawings, both always in the DOM and switched by Tailwind at lg (no hydration mismatch):
 * - desktop: a 10 s looping story (timeline in FixedRateGraphic.css);
 * - below lg: a short static picture with one gentle animation, Aave's rate drifting through the lock.
 * The wrapper's `data-fxg-play` pauses every animation while the graphic is off-screen; with
 * prefers-reduced-motion nothing animates and the CSS base styles are the finished frame.
 *
 * Accuracy: the band is the protected range, and Aave's rate stays inside it after the lock (the rate is only
 * fixed within that range). It runs both below and above the fixed line, so the fixed rate never reads as
 * "always cheaper". Copy rules: tasks/plan-homepage-use-cases.md §9.
 */

const LABEL =
  "Illustration: Aave's variable borrow rate moves up and down. Once you lock, your rate stays flat for the term " +
  "while Aave's average rate stays inside the protected range.";

/* ---------- Desktop geometry (viewBox 480 x 360) ----------
   Plot from x 24 to 456; the lock (Day 0) at x 156, the term's end (Day 90) at x 456. The fixed rate sits at
   y 176 and the protected range spans 62 units either side of it. Aave's rate meets the lock 14 units below the
   fixed rate: the quote is an all-in market rate, not today's Aave rate. Paths come from a Catmull-Rom fit
   through hand-picked points; the variable line's draw keyframes in the CSS are derived from POST's arc length,
   so regenerate both together if the points change. */
const LOCK_X = 156;
const END_X = 456;
const TERM = END_X - LOCK_X;
const FIXED_Y = 176;
const BAND = 62;
const AXIS_Y = 318;
/** Guides at the range's edges and the fixed rate only, so none crosses the label row or doubles the axis. */
const GRID_Y = [FIXED_Y - BAND, FIXED_Y, FIXED_Y + BAND];
const DAYS = [0, 30, 60, 90] as const;

/** Aave's variable rate before the lock, ending at the lock guide just below the fixed rate. */
const PRE =
  "M24 188 C29.3 182 34.7 144.3 40 146 C45.3 147.7 50.7 196 56 198 C61.3 200 66.5 154.3 72 158 C77.5 161.7 83.5 218.3 89 220 C94.5 221.7 99.5 183.3 105 168 C110.5 152.7 116.3 122.7 122 128 C127.7 133.3 133.3 189.7 139 200 C144.7 210.3 150.5 190 156 190";

/** Aave's variable rate over the term: below the fixed line first, then above it, inside the band throughout. */
const POST =
  "M156 190 C161.5 190 166.5 200.3 172 200 C177.5 199.7 183.3 185.7 189 188 C194.7 190.3 200.3 213 206 214 C211.7 215 217.3 192.7 223 194 C228.7 195.3 234.3 221 240 222 C245.7 223 251.3 201.7 257 200 C262.7 198.3 268.5 213.7 274 212 C279.5 210.3 284.7 190.7 290 190 C295.3 189.3 300.7 206.7 306 208 C311.3 209.3 316.5 203 322 198 C327.5 193 333.3 186 339 178 C344.7 170 350.3 151.7 356 150 C361.7 148.3 367.3 169.7 373 168 C378.7 166.3 384.5 141 390 140 C395.5 139 400.5 163.3 406 162 C411.5 160.7 417.3 133 423 132 C428.7 131 434.5 153.7 440 156 C445.5 158.3 450.7 146.3 456 146";

const FIXED = `M${LOCK_X} ${FIXED_Y}H${END_X}`;

/* ---------- Mobile geometry (viewBox 320 x 152) ----------
   Lock at x 128, fixed rate at y 80, protected range 40 either side. M_VAR repeats every 320 units, so sliding
   it 320 to the right loops without a seam. */
const M_LOCK_X = 128;
const M_END_X = 304;
const M_FIXED_Y = 80;
const M_BAND = 40;

const M_VAR =
  "M0 80 C5.3 78 10.7 62 16 63.2 C21.3 64.4 26.7 88.4 32 87.2 C37.3 86 42.7 58.4 48 56 C53.3 53.6 58.7 66 64 72.8 C69.3 79.6 74.7 95.2 80 96.8 C85.3 98.4 90.7 80.8 96 82.4 C101.3 84 106.7 105.2 112 106.4 C117.3 107.6 122.7 96 128 89.6 C133.3 83.2 138.7 68.8 144 68 C149.3 67.2 154.7 87.6 160 84.8 C165.3 82 170.7 53.6 176 51.2 C181.3 48.8 186.7 63.2 192 70.4 C197.3 77.6 202.7 93.2 208 94.4 C213.3 95.6 218.7 76.4 224 77.6 C229.3 78.8 234.7 100 240 101.6 C245.3 103.2 250.7 94 256 87.2 C261.3 80.4 266.7 60 272 60.8 C277.3 61.6 282.7 89.6 288 92 C293.3 94.4 298.7 77.2 304 75.2 C309.3 73.2 314.7 82 320 80 C325.3 78 330.7 62 336 63.2 C341.3 64.4 346.7 88.4 352 87.2 C357.3 86 362.7 58.4 368 56 C373.3 53.6 378.7 66 384 72.8 C389.3 79.6 394.7 95.2 400 96.8 C405.3 98.4 410.7 80.8 416 82.4 C421.3 84 426.7 105.2 432 106.4 C437.3 107.6 442.7 96 448 89.6 C453.3 83.2 458.7 68.8 464 68 C469.3 67.2 474.7 87.6 480 84.8 C485.3 82 490.7 53.6 496 51.2 C501.3 48.8 506.7 63.2 512 70.4 C517.3 77.6 522.7 93.2 528 94.4 C533.3 95.6 538.7 76.4 544 77.6 C549.3 78.8 554.7 100 560 101.6 C565.3 103.2 570.7 94 576 87.2 C581.3 80.4 586.7 60 592 60.8 C597.3 61.6 602.7 89.6 608 92 C613.3 94.4 618.7 77.2 624 75.2 C629.3 73.2 634.7 82 640 80 C645.3 78 650.7 62 656 63.2";

/** A padlock centred on (0, 0): a ring, then the shackle (which the desktop story drops shut) and the body. */
const Padlock = ({ radius }: { radius: number }) => (
  <>
    <circle r={radius + 7} className="fxg-badge-aura" />
    <circle r={radius} className="fxg-badge-ring" />
    <path d="M-5.5 -2V-6.5a5.5 5.5 0 0 1 11 0V-2" className="fxg-shackle" />
    <rect x="-8" y="-2" width="16" height="12.5" rx="3" className="fxg-lock-body" />
    <circle cy="3.6" r="1.9" className="fxg-keyhole" />
  </>
);

const DesktopArt = ({ id }: { id: string }) => (
  <svg viewBox="0 0 480 360" className="fxg-svg fxg-svg--d hidden lg:block" aria-hidden="true">
    <defs>
      <radialGradient id={`${id}-glow`} cx="0.56" cy="0.5" r="0.44">
        <stop offset="0" className="fxg-glow-stop fxg-glow-stop--in" />
        <stop offset="1" className="fxg-glow-stop" />
      </radialGradient>
    </defs>
    <rect width="480" height="360" fill={`url(#${id}-glow)`} />

    {/* Static frame: rate grid and the term axis. */}
    <g className="fxg-grid">
      {GRID_Y.map(y => (
        <path key={y} d={`M24 ${y}H${END_X}`} />
      ))}
    </g>
    <g className="fxg-axis">
      <path d={`M24 ${AXIS_Y}H${END_X}`} />
      {DAYS.map(day => (
        <path key={day} d={`M${LOCK_X + (TERM * day) / 90} ${AXIS_Y - 4}v8`} />
      ))}
    </g>
    {/* Every label centred on its tick; only the first carries the unit, so "90" fits inside the viewBox. */}
    <g className="fxg-mono fxg-axis-label">
      {DAYS.map(day => (
        <text key={day} x={LOCK_X + (TERM * day) / 90} y={AXIS_Y + 26} textAnchor="middle">
          {day === 0 ? "DAY 0" : day}
        </text>
      ))}
    </g>

    {/* The story; it fades out at the end of each loop. */}
    <g className="fxg-stage">
      <g transform={`translate(0 ${FIXED_Y})`}>
        <g className="fxg-band">
          <rect x={LOCK_X} y={-BAND} width={TERM} height={2 * BAND} className="fxg-band-fill" />
          <path d={`M${LOCK_X} ${-BAND}H${END_X}M${LOCK_X} ${BAND}H${END_X}`} className="fxg-band-edge" />
        </g>
      </g>
      <text x={END_X - 4} y={FIXED_Y + BAND + 26} textAnchor="end" className="fxg-mono fxg-band-label">
        PROTECTED RANGE
      </text>

      <path d={`M${LOCK_X} 88V${AXIS_Y}`} className="fxg-guide" />
      <g transform={`translate(${LOCK_X} ${AXIS_Y})`}>
        <path d={`M0 0H${TERM}`} className="fxg-progress" />
      </g>

      <path d={PRE} pathLength={1} className="fxg-var fxg-var--pre" />
      <path d={POST} pathLength={1} className="fxg-var fxg-var--post" />
      <path d={FIXED} pathLength={1} className="fxg-fixed fxg-fixed--glow" />
      <path d={FIXED} pathLength={1} className="fxg-fixed" />

      {/* "Now" marker that walks the term from Day 0 to Day 90: a hairline across the range, a dot on the axis. */}
      <g className="fxg-head">
        <path d={`M${LOCK_X} ${FIXED_Y - BAND - 10}V${FIXED_Y + BAND + 8}`} className="fxg-head-line" />
        <circle cx={LOCK_X} cy={AXIS_Y} r="3.5" className="fxg-head-dot" />
        <circle cx={LOCK_X} cy={FIXED_Y} r="5.5" className="fxg-head-dot" />
      </g>

      {/* Just above the line it names and below the padlock's row, so it doesn't read as "Variable [locked]". */}
      <g className="fxg-chip fxg-chip--var">
        <rect x="24" y="80" width="98" height="30" rx="15" />
        <circle cx="41" cy="95" r="4.5" />
        <text x="53" y="100">
          Variable
        </text>
      </g>
      <g className="fxg-chip fxg-chip--fixed">
        <rect x={LOCK_X + 12} y={FIXED_Y - 50} width="142" height="30" rx="15" />
        <circle cx={LOCK_X + 29} cy={FIXED_Y - 35} r="4.5" />
        <text x={LOCK_X + 41} y={FIXED_Y - 30}>
          Your fixed rate
        </text>
      </g>

      <g transform={`translate(${LOCK_X} ${FIXED_Y})`}>
        <circle r="10" className="fxg-halo" />
        <circle r="5.5" className="fxg-node" />
      </g>
      <g transform={`translate(${LOCK_X} 62)`}>
        <g className="fxg-badge">
          <Padlock radius={19} />
        </g>
      </g>
    </g>
  </svg>
);

const MobileArt = ({ id }: { id: string }) => (
  <svg viewBox="0 0 320 152" className="fxg-svg fxg-svg--m lg:hidden" aria-hidden="true">
    <defs>
      <clipPath id={`${id}-before`}>
        <rect x="16" y="0" width={M_LOCK_X - 16} height="152" />
      </clipPath>
      <clipPath id={`${id}-after`}>
        <rect x={M_LOCK_X} y="0" width={M_END_X - M_LOCK_X} height="152" />
      </clipPath>
    </defs>

    {/* Legend, placed over the part of the picture each entry names. */}
    <path d="M16 17H30" className="fxg-key fxg-key--var" />
    <text x="38" y="22" className="fxg-mono fxg-m-label">
      VARIABLE
    </text>
    <path d={`M${M_LOCK_X} 17H${M_LOCK_X + 14}`} className="fxg-key fxg-key--fixed" />
    <text x={M_LOCK_X + 22} y="22" className="fxg-mono fxg-m-label">
      YOUR FIXED RATE
    </text>

    <rect
      x={M_LOCK_X}
      y={M_FIXED_Y - M_BAND}
      width={M_END_X - M_LOCK_X}
      height={2 * M_BAND}
      className="fxg-band-fill"
    />
    <path
      d={`M${M_LOCK_X} ${M_FIXED_Y - M_BAND}H${M_END_X}M${M_LOCK_X} ${M_FIXED_Y + M_BAND}H${M_END_X}`}
      className="fxg-band-edge"
    />

    {/* One line, drawn twice: bold before the lock, quieter inside the range after it. */}
    <g clipPath={`url(#${id}-before)`}>
      <path d={M_VAR} className="fxg-var fxg-var--pre fxg-m-flow" />
    </g>
    <g clipPath={`url(#${id}-after)`}>
      <path d={M_VAR} className="fxg-var fxg-var--post fxg-m-flow" />
    </g>

    <path d={`M${M_LOCK_X} ${M_FIXED_Y}H${M_END_X}`} className="fxg-fixed fxg-fixed--glow" />
    <path d={`M${M_LOCK_X} ${M_FIXED_Y}H${M_END_X}`} className="fxg-fixed" />

    <g transform={`translate(${M_LOCK_X} ${M_FIXED_Y})`}>
      <g transform="scale(0.85)">
        <Padlock radius={16} />
      </g>
    </g>

    <rect x={M_LOCK_X} y="135" width="14" height="10" rx="2" className="fxg-band-fill fxg-key-swatch" />
    <text x={M_LOCK_X + 22} y="145" className="fxg-mono fxg-m-label">
      PROTECTED RANGE
    </text>
  </svg>
);

/** The fixed-rate section's illustration: the full story from lg, a simpler picture below it. */
export default function FixedRateGraphic() {
  // Plays only while at least a fifth of it is on screen; scrolling away pauses it where it is.
  const [ref, onScreen] = useIntersectionObserver({ threshold: 0.2, freezeOnceVisible: false });
  // useId can contain characters (":" or "«»") that are awkward inside url(#…); keep it to [\w-].
  const id = `fxg-${useId().replace(/[^\w-]/g, "")}`;

  return (
    <div ref={ref} className="fxg" data-fxg-play={onScreen ? "on" : "off"} role="img" aria-label={LABEL}>
      <DesktopArt id={id} />
      <MobileArt id={id} />
    </div>
  );
}
