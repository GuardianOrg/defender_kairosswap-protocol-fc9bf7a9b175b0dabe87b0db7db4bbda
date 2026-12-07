"use client";

import { useId } from "react";
import "./PredictGraphic.css";
import { useIntersectionObserver } from "~~/hooks/useIntersectionObserver";

/**
 * Homepage Predict section visual (LandingPredict). Up's and Down's break-even lines split the chart into three
 * zones; Aave's borrow rate draws across a term while its running average follows it, and the zone the AVERAGE
 * settles in decides the outcome. Illustrative: no real rates, no numbers on either axis.
 *
 * Two drawings, both always in the DOM and switched by Tailwind at lg (no hydration mismatch):
 * - desktop: a 12 s loop of three 4 s outcomes, the average landing above, between and below the break-evens
 *   (timeline in PredictGraphic.css);
 * - below lg: three stacked zones and one average marker that glides between them, the only motion.
 * The wrapper's `data-pdg-play` pauses every animation while the graphic is off-screen; with
 * prefers-reduced-motion nothing animates and the CSS base styles are the finished first outcome.
 *
 * Accuracy: the payoff is on the term average against each side's break-even, with a fee zone between them. In
 * every outcome the rate ends in a different zone from its average and only the average's zone and chip light, so
 * the end value never reads as the decider. Copy rules: tasks/plan-homepage-use-cases.md §9
 * (no "bet", "odds" or "win").
 */

/** Describes the picture (the rule itself is in the section copy and the caption beside it). */
const LABEL =
  "Illustration: Up's and Down's break-evens divide the rate into three zones: Up profits, both lose " +
  "to fees, and Down profits. An example term's average lands in each zone in turn.";

type Zone = "up" | "fees" | "down";
const ZONE_ORDER: readonly Zone[] = ["up", "fees", "down"];

/** Arrow icons drawn around (0, 0), about 10 units across. */
const ICONS: Record<Zone, string> = {
  up: "M-4.5 4.5L4.5 -4.5M-1.5 -4.5H4.5V1.5",
  fees: "M-5 0H5",
  down: "M-4.5 -4.5L4.5 4.5M4.5 -1.5V4.5H-1.5",
};

/* ---------- Desktop geometry (viewBox 440 x 320) ----------
   The term runs from x 20 to x 276; the zones are bands from y 40 to 292 split at the two break-evens, and the
   outcome chips sit in the bands to the right of the term's end. */
const X0 = 20;
const X1 = 276;
const SAMPLES = 32;
const DX = (X1 - X0) / SAMPLES;
const PT = 40;
const BE_UP = 136;
const BE_DN = 196;
const PB = 292;
const BAND_X = 8;
const BAND_W = 424;
const CHIP_X = 296;
const CHIP_W = 132;
const CHIP_H = 48;

const ZONES: Record<Zone, { top: number; bottom: number; chipY: number; title: string; sub: string }> = {
  up: { top: PT, bottom: BE_UP, chipY: 84, title: "Up", sub: "PROFITS" },
  fees: { top: BE_UP, bottom: BE_DN, chipY: 166, title: "Both lose", sub: "TO FEES" },
  down: { top: BE_DN, bottom: PB, chipY: 248, title: "Down", sub: "PROFITS" },
};

/**
 * The three outcomes, in loop order. `rate` is Aave's rate at 33 evenly spaced points over the term, as SVG y (a
 * smaller y is a higher rate); the average is computed from it. `avgTag` and `endTag` place the AVERAGE and ENDS HERE labels
 * (right edge, baseline) clear of both lines.
 *
 * The draw keyframes in PredictGraphic.css (pdg-rate-*, pdg-avg-*, pdg-dot-*) come from these points: arc-length
 * fractions of each path every two samples, so the lines' tips and the average dot move across the term at one
 * steady speed. Regenerate them together if a point changes.
 */
const OUTCOMES: readonly {
  id: "a" | "b" | "c";
  zone: Zone;
  rate: readonly number[];
  avgTag: readonly [number, number];
  endTag: readonly [number, number];
}[] = [
  // The average lands above Up's break-even, though the rate ends back between the two.
  {
    id: "a",
    zone: "up",
    rate: [
      170, 169.5, 165, 161, 165.5, 145, 131.5, 121.5, 119.5, 105.5, 98, 84.5, 73.5, 74.5, 73.5, 65, 59.5, 66.5, 62, 64,
      67, 72, 63.5, 72.5, 73.5, 73.5, 71.5, 88.5, 93, 97.5, 135.5, 155, 176,
    ],
    avgTag: [250, 117],
    endTag: [264, 180],
  },
  // The average lands between the break-evens, though the rate ends above Up's.
  {
    id: "b",
    zone: "fees",
    rate: [
      162, 163, 167.5, 175.5, 179, 175.5, 192, 199, 203, 201.5, 213, 209, 213, 213.5, 208.5, 196.5, 200, 195, 179.5,
      171, 170.5, 163.5, 154, 155, 147, 143, 135.5, 130.5, 117, 121.5, 113, 103.5, 100,
    ],
    avgTag: [264, 168],
    endTag: [264, 100],
  },
  // The average lands below Down's break-even, though the rate rebounds at the end to finish between the two.
  {
    id: "c",
    zone: "down",
    rate: [
      160, 159, 164.5, 171.5, 170, 183.5, 201, 208, 205.5, 226, 237.5, 245.5, 246, 257, 254, 261.5, 265.5, 266.5, 264,
      274, 275, 271, 273.5, 274.5, 269.5, 267.5, 274, 265, 262, 262, 236, 205, 182,
    ],
    avgTag: [250, 251],
    endTag: [264, 186],
  },
];

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A smooth path through the points (uniform Catmull-Rom as cubic Béziers). */
const smoothPath = (pts: readonly (readonly [number, number])[]) =>
  pts.slice(1).reduce((d, p2, i) => {
    const p1 = pts[i];
    const p0 = pts[i - 1] ?? p1;
    const p3 = pts[i + 2] ?? p2;
    const c1 = `${round2(p1[0] + (p2[0] - p0[0]) / 6)} ${round2(p1[1] + (p2[1] - p0[1]) / 6)}`;
    const c2 = `${round2(p2[0] - (p3[0] - p1[0]) / 6)} ${round2(p2[1] - (p3[1] - p1[1]) / 6)}`;
    return `${d}C${c1} ${c2} ${p2[0]} ${p2[1]}`;
  }, `M${pts[0][0]} ${pts[0][1]}`);

/** The average of the rate from the start of the term to each point (trapezoids). */
const runningAverage = (ys: readonly number[]) => {
  let area = 0;
  return ys.map((y, i) => {
    if (i === 0) return y;
    area += (ys[i - 1] + y) / 2;
    return round2(area / i);
  });
};

const RUNS = OUTCOMES.map(outcome => {
  const avg = runningAverage(outcome.rate);
  const at = (i: number) => X0 + i * DX;
  return {
    ...outcome,
    ratePath: smoothPath(outcome.rate.map((y, i) => [at(i), y] as const)),
    avgPath: smoothPath(avg.map((y, i) => [at(i), y] as const)),
    end: outcome.rate[SAMPLES],
    mean: avg[SAMPLES],
  };
});

/* ---------- Mobile geometry (viewBox 300 x 192) ----------
   Three 48-unit rows with a 24-unit gap between them for each break-even line. The marker overlay moves by whole
   rows: 72 units, 37.5% of the height. */
const M_W = 300;
const M_H = 192;
const M_ROW_H = 48;
const M_ROW_Y: Record<Zone, number> = { up: 0, fees: 72, down: 144 };
const M_ROW_LABEL: Record<Zone, string> = { up: "Up profits", fees: "Both lose to fees", down: "Down profits" };
/**
 * Break-even rules. Each label is held to `len` user units (its natural width in 13.5-unit Space Mono) with
 * textLength, which only adjusts the tracking, so the dashes resume 10 units after it on every engine and at every
 * width, however the browser hints the font.
 */
const M_LINES = [
  { y: 60, label: "UP'S BREAK-EVEN", len: 132 },
  { y: 132, label: "DOWN'S BREAK-EVEN", len: 150 },
] as const;

const DesktopArt = ({ id }: { id: string }) => (
  <svg viewBox="0 0 440 320" className="pdg-svg hidden lg:block" aria-hidden="true">
    <defs>
      <clipPath id={`${id}-band`}>
        <rect x={BAND_X} y={PT} width={BAND_W} height={PB - PT} rx="12" />
      </clipPath>
      <linearGradient id={`${id}-side`}>
        <stop offset="0" className="pdg-side-stop pdg-side-stop--lo" />
        <stop offset="1" className="pdg-side-stop" />
      </linearGradient>
      <pattern id={`${id}-hatch`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
        <path d="M0 0V7" className="pdg-hatch" />
      </pattern>
    </defs>

    {/* Legend */}
    <g className="pdg-mono pdg-legend">
      <path d="M20 16H38" className="pdg-key pdg-key--rate" />
      <text x="46" y="20">
        THE RATE
      </text>
      <path d="M156 16H174" className="pdg-key pdg-key--avg" />
      <circle cx="174" cy="16" r="3.5" className="pdg-key-dot" />
      <text x="184" y="20">
        AVERAGE SO FAR
      </text>
      <text x="432" y="20" textAnchor="end" className="pdg-quiet">
        ILLUSTRATIVE
      </text>
    </g>

    {/* Zones: Up and Down tinted, the fee zone between them neutral and hatched. */}
    <g clipPath={`url(#${id}-band)`}>
      <rect x={BAND_X} y={PT} width={BAND_W} height={BE_UP - PT} fill={`url(#${id}-side)`} />
      <rect x={BAND_X} y={BE_UP} width={BAND_W} height={BE_DN - BE_UP} className="pdg-fees" />
      <rect x={BAND_X} y={BE_UP} width={BAND_W} height={BE_DN - BE_UP} fill={`url(#${id}-hatch)`} />
      <rect x={BAND_X} y={BE_DN} width={BAND_W} height={PB - BE_DN} fill={`url(#${id}-side)`} />
      {[1, 2, 3].map(q => (
        <path key={q} d={`M${X0 + (q * (X1 - X0)) / 4} ${PT}V${PB}`} className="pdg-grid" />
      ))}
      <path d={`M${X1} ${PT}V${PB}`} className="pdg-term-end" />
    </g>
    <rect x={BAND_X} y={PT} width={BAND_W} height={PB - PT} rx="12" className="pdg-frame" />
    <path d={`M${BAND_X} ${BE_UP}H${BAND_X + BAND_W}M${BAND_X} ${BE_DN}H${BAND_X + BAND_W}`} className="pdg-be" />
    {ZONE_ORDER.map(z => (
      <rect
        key={z}
        x={CHIP_X}
        y={ZONES[z].chipY - CHIP_H / 2}
        width={CHIP_W}
        height={CHIP_H}
        rx="12"
        className="pdg-chip"
      />
    ))}

    {/* Term axis */}
    <path d={`M${X0} ${PB}v6M${X1} ${PB}v6`} className="pdg-tick" />
    <g className="pdg-mono pdg-quiet">
      <text x={X0} y={PB + 22}>
        TERM START
      </text>
      <text x={X1} y={PB + 22} textAnchor="middle">
        TERM END
      </text>
    </g>

    {/* The outcomes. Each plays in its own third of the loop; the first is also the reduced-motion frame. */}
    {RUNS.map(run => {
      const zone = ZONES[run.zone];
      return (
        <g key={run.id} className={`pdg-run pdg-run--${run.id}`}>
          <g clipPath={`url(#${id}-band)`}>
            <rect
              x={BAND_X}
              y={zone.top}
              width={BAND_W}
              height={zone.bottom - zone.top}
              className={`pdg-lit pdg-hl pdg-tone-${run.zone}`}
            />
          </g>
          <rect
            x={CHIP_X}
            y={zone.chipY - CHIP_H / 2}
            width={CHIP_W}
            height={CHIP_H}
            rx="12"
            className={`pdg-lit pdg-chip-lit pdg-tone-${run.zone}`}
          />
          <g transform={`translate(${X0} ${PB})`}>
            <path d={`M0 0H${X1 - X0}`} className="pdg-progress" />
          </g>

          <path d={run.ratePath} pathLength={1} className={`pdg-rate pdg-rate--${run.id}`} />
          <path d={run.avgPath} pathLength={1} className={`pdg-avg pdg-avg--${run.id}`} />

          <g transform={`translate(${X1} ${run.end})`}>
            <circle r="5" className="pdg-end" />
          </g>
          <text x={run.endTag[0]} y={run.endTag[1]} textAnchor="end" className="pdg-mono pdg-tag pdg-tag--end">
            ENDS HERE
          </text>
          <text x={run.avgTag[0]} y={run.avgTag[1]} textAnchor="end" className="pdg-mono pdg-tag pdg-tag--avg">
            AVERAGE
          </text>

          {/* The running average's tip. Its transform is the reduced-motion position; the animation overrides it. */}
          <g transform={`translate(${X1} ${run.mean})`} className={`pdg-dot pdg-dot--${run.id}`}>
            <circle r="7" className="pdg-pulse" />
            <circle r="5.5" className="pdg-dot-core" />
          </g>
        </g>
      );
    })}

    {/* Chip text and break-even labels, above the highlights. */}
    {ZONE_ORDER.map(z => (
      <g key={z} transform={`translate(${CHIP_X} ${ZONES[z].chipY})`} className={`pdg-tone-${z}`}>
        <circle cx="20" r="11" className="pdg-badge" />
        <path d={ICONS[z]} transform="translate(20 0)" className="pdg-icon" />
        <text x="40" y="-1" className="pdg-serif">
          {ZONES[z].title}
        </text>
        <text x="40" y="15" className="pdg-mono pdg-chip-sub">
          {ZONES[z].sub}
        </text>
      </g>
    ))}
    <g className="pdg-mono pdg-be-label">
      <text x="428" y={BE_UP - 8} textAnchor="end">
        UP&apos;S BREAK-EVEN
      </text>
      <text x="428" y={BE_DN + 18} textAnchor="end">
        DOWN&apos;S BREAK-EVEN
      </text>
    </g>
  </svg>
);

const MobileArt = ({ id }: { id: string }) => (
  <div className="pdg-m relative lg:hidden">
    <svg viewBox={`0 0 ${M_W} ${M_H}`} aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-m-side`}>
          <stop offset="0" className="pdg-side-stop pdg-side-stop--lo" />
          <stop offset="1" className="pdg-side-stop" />
        </linearGradient>
        <pattern id={`${id}-m-hatch`} width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <path d="M0 0V7" className="pdg-hatch" />
        </pattern>
      </defs>

      {ZONE_ORDER.map(z => (
        <g key={z} transform={`translate(0 ${M_ROW_Y[z]})`} className={`pdg-tone-${z}`}>
          {z === "fees" ? (
            <>
              <rect width={M_W} height={M_ROW_H} rx="12" className="pdg-fees" />
              <rect width={M_W} height={M_ROW_H} rx="12" fill={`url(#${id}-m-hatch)`} />
            </>
          ) : (
            <rect width={M_W} height={M_ROW_H} rx="12" fill={`url(#${id}-m-side)`} />
          )}
          <rect x="0.5" y="0.5" width={M_W - 1} height={M_ROW_H - 1} rx="11.5" className="pdg-frame" />
          <circle cx="22" cy={M_ROW_H / 2} r="10" className="pdg-badge" />
          <path d={ICONS[z]} transform={`translate(22 ${M_ROW_H / 2})`} className="pdg-icon" />
          <text x="42" y={M_ROW_H / 2 + 5.5} className="pdg-m-label">
            {M_ROW_LABEL[z]}
          </text>
        </g>
      ))}

      {M_LINES.map(line => (
        <g key={line.y}>
          <path d={`M${line.len + 10} ${line.y}H${M_W}`} className="pdg-be" />
          <text x="0" y={line.y + 4.5} textLength={line.len} className="pdg-mono pdg-be-label">
            {line.label}
          </text>
        </g>
      ))}
    </svg>

    {/* The average marker, drawn on the Up row. It moves as one HTML layer (a compositor transform, no repaint). */}
    <div className="pdg-m-marker pointer-events-none absolute inset-0" aria-hidden="true">
      <svg viewBox={`0 0 ${M_W} ${M_H}`}>
        <rect x="0.75" y="0.75" width={M_W - 1.5} height={M_ROW_H - 1.5} rx="11.25" className="pdg-m-frame" />
        <text x="262" y={M_ROW_H / 2 + 4.5} textAnchor="end" className="pdg-mono pdg-m-avg">
          AVERAGE
        </text>
        <circle cx="280" cy={M_ROW_H / 2} r="10" className="pdg-m-halo" />
        <circle cx="280" cy={M_ROW_H / 2} r="6" className="pdg-dot-core" />
      </svg>
    </div>
  </div>
);

/** The Predict section's illustration: three outcomes from lg, one gliding average marker below it. */
export default function PredictGraphic() {
  // Plays only while at least a fifth of it is on screen; scrolling away pauses it where it is.
  const [ref, onScreen] = useIntersectionObserver({ threshold: 0.2, freezeOnceVisible: false });
  // useId can contain characters (":" or "«»") that are awkward inside url(#…); keep it to [\w-].
  const id = `pdg-${useId().replace(/[^\w-]/g, "")}`;

  return (
    <div ref={ref} className="pdg" data-pdg-play={onScreen ? "on" : "off"} role="img" aria-label={LABEL}>
      <DesktopArt id={id} />
      <MobileArt id={id} />
    </div>
  );
}
