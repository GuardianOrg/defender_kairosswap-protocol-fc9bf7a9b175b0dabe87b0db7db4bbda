"use client";

import { type ReactNode, useId, useMemo } from "react";
import { EYEBROW, TEXT_2 } from "../UseCaseSection";
import "./CarryGraphic.css";
import { useIntersectionObserver } from "~~/hooks/useIntersectionObserver";

/**
 * Carry trades, illustrated: the homepage carry section's aside. Two levels over a term: the borrowing cost, which
 * a Kairos swap fixes (flat, teal, within a protected range), and the yield of an asset bought elsewhere (blue, and
 * it moves). The gap between them is the carry. On desktop, the three venues light up in turn above the chart; each
 * card's dot is the colour of the line it stands for, so the row doubles as the legend.
 *
 * - lg and up: a 10 s loop that builds the story, holds it, then resets. Below lg: a smaller graphic where only
 *   the yield line and the carry band move. Both are in the DOM and Tailwind's display classes pick one, so the
 *   server and client markup match.
 * - Animations pause while the graphic is off-screen (data-cyg-play), and prefers-reduced-motion shows the
 *   finished frame: every animated element's resting style is its final state. Styles: CarryGraphic.css (.cyg-).
 * - Illustrative numbers, never a quote: the badge says so and must stay. The axis is zero-based, so cost and
 *   carry keep their proportions.
 */

type Point = readonly [number, number];
type Tone = "neutral" | "teal" | "blue";

const pct = (n: number) => `${n.toFixed(2)}%`;
const signedPct = (n: number) => `${n < 0 ? "−" : "+"}${pct(Math.abs(n))}`;

/** One decimal, so the server and the client print identical path data. */
const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * A smooth path through pts[1] .. pts[n - 2] (Catmull-Rom as cubic Béziers). pts[0] and pts[n - 1] only shape the
 * end tangents, so a periodic wave joins seamlessly when its drift loops.
 */
const smoothPath = (pts: readonly Point[]) => {
  let d = `M${r1(pts[1][0])} ${r1(pts[1][1])}`;
  for (let i = 1; i < pts.length - 2; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[i + 1];
    const [x3, y3] = pts[i + 2];
    const c1 = `${r1(x1 + (x2 - x0) / 6)} ${r1(y1 + (y2 - y0) / 6)}`;
    const c2 = `${r1(x2 - (x3 - x1) / 6)} ${r1(y2 - (y3 - y1) / 6)}`;
    d += ` C${c1} ${c2} ${r1(x2)} ${r1(y2)}`;
  }
  return d;
};

/** One period of the yield's wobble, sampled every STEP units (negative is up). */
const WAVE = [0, -3, -5, -2, 2, 4.5, 1.5, -1.5] as const;
const STEP = 25;
/** 200 units: .cyg-drift moves the wave left by exactly one period per loop. */
const PERIOD = WAVE.length * STEP;

const wavePoints = (y: number, from: number, to: number, scale = 1): Point[] => {
  const pts: Point[] = [];
  for (let x = from - STEP; x <= to + STEP; x += STEP) {
    const k = (((x / STEP) % WAVE.length) + WAVE.length) % WAVE.length;
    pts.push([x, y + WAVE[k] * scale]);
  }
  return pts;
};

/** Aave's variable rate before the lock, every STEP units from x = -STEP. Shown only while the story plays. */
const VARIABLE = [2, 0, -8, 4, -10, 2, 9, -4, 6, -7, 3, 10, -2, 5, -9, 1, 7, -3, 0] as const;

/* Desktop canvas. viewBox units are about CSS px at lg, where the column is roughly 390-470px wide, so 12-unit
   text renders at 11.7px or more. */
const D_W = 400;
const D_H = 340;
/** 0% a year. */
const D_BASE = 320;
/** The yield level; the fixed cost sits below it in proportion. */
const D_YIELD = 128;
const D_CHART_TOP = 56;
const NODE_W = 110;
const NODE_H = 44;
const NODE_GAP = 34;
const NODE_Y = 1;
const NODE_MID = NODE_Y + NODE_H / 2;

/* Mobile canvas: two levels, no axis. 300 units across a ~300px card on a 375px phone. */
const M_W = 300;
const M_H = 170;
const M_YIELD = 62;
const M_BORROW = 118;
const M_WAVE_SCALE = 0.7;

/** The venues, as a legend for the lines (the section's steps, just below, already say what you do at each). */
const NODES: readonly { where: string; what: string; tone: Tone }[] = [
  { where: "AAVE", what: "Variable rate", tone: "neutral" },
  { where: "KAIROS", what: "Fixed cost", tone: "teal" },
  { where: "ELSEWHERE", what: "Yield", tone: "blue" },
];

/** Padlock badge on the fixed line, centred on (0, 0); the caller positions it. */
const Lock = ({ r }: { r: number }) => (
  <g className="cyg-lock">
    <circle className="cyg-lock-badge" r={r} />
    <path className="cyg-lock-shackle" d="M-3.25 -1 V-3.5 a3.25 3.25 0 0 1 6.5 0 V-1" />
    <rect className="cyg-lock-body" x="-4.75" y="-1.5" width="9.5" height="7" rx="1.5" />
  </g>
);

type Art = { uid: string; yieldPct: number; borrowPct: number; termDays: number };

/** lg and up: the venues, then the chart builds: variable rate, lock, fixed cost, yield, carry. */
const DesktopArt = ({ uid, yieldPct, borrowPct, termDays }: Art) => {
  const g = useMemo(() => {
    // Zero-based: the cost's share of the yield sets its height. Clamped only so the labels can't collide.
    const share = Math.min(0.8, Math.max(0.3, borrowPct / yieldPct));
    const borrowY = r1(D_BASE - (D_BASE - D_YIELD) * share);
    const wave = smoothPath(wavePoints(D_YIELD, 0, D_W + PERIOD));
    const variable = smoothPath(VARIABLE.map((dy, j): Point => [(j - 1) * STEP, borrowY + 3 + dy]));
    return {
      borrowY,
      midY: (D_YIELD + borrowY) / 2,
      wave,
      carry: `${wave} L${D_W + PERIOD} ${borrowY} L0 ${borrowY} Z`,
      variable,
    };
  }, [yieldPct, borrowPct]);
  const { borrowY, midY } = g;
  const ticks = [0, 1, 2, 3].map(i => ({ x: (D_W * i) / 3, day: Math.round((termDays * i) / 3) }));

  return (
    <svg
      viewBox={`0 0 ${D_W} ${D_H}`}
      className="cyg-desk hidden h-auto w-full lg:block"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`${uid}-dc`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="cyg-stop-blue" stopOpacity="0.3" />
          <stop offset="1" className="cyg-stop-blue" stopOpacity="0.06" />
        </linearGradient>
        <linearGradient id={`${uid}-dk`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="cyg-stop-teal" stopOpacity="0.16" />
          <stop offset="1" className="cyg-stop-teal" stopOpacity="0.02" />
        </linearGradient>
        <clipPath id={`${uid}-clip`}>
          <rect x="0" y={D_CHART_TOP} width={D_W} height={D_BASE - D_CHART_TOP} />
        </clipPath>
      </defs>

      {/* The three venues. Each lights up as its step plays. */}
      {NODES.map((node, i) => {
        const x = 1 + i * (NODE_W + NODE_GAP);
        return (
          <g key={node.where} className={`cyg-tone-${node.tone}`}>
            <rect className="cyg-node" x={x} y={NODE_Y} width={NODE_W} height={NODE_H} rx="12" />
            <rect
              className={`cyg-node-on cyg-node-on-${i + 1}`}
              x={x}
              y={NODE_Y}
              width={NODE_W}
              height={NODE_H}
              rx="12"
            />
            <circle className="cyg-node-dot" cx={x + 14} cy={NODE_Y + 14} r="3.5" />
            <text className="cyg-mono cyg-muted" x={x + 24} y={NODE_Y + 18}>
              {node.where}
            </text>
            <text className="cyg-node-title" x={x + 12} y={NODE_Y + 35}>
              {node.what}
            </text>
          </g>
        );
      })}
      {[0, 1].map(i => {
        const x0 = 1 + NODE_W + i * (NODE_W + NODE_GAP) + 5;
        const x1 = x0 + NODE_GAP - 10;
        return (
          <g key={i}>
            <path
              className="cyg-connector"
              d={`M${x0} ${NODE_MID} H${x1} M${x1 - 4} ${NODE_MID - 4} L${x1} ${NODE_MID} L${x1 - 4} ${NODE_MID + 4}`}
            />
            <circle
              className={`cyg-dot cyg-dot-${i + 1} cyg-tone-${i === 0 ? "teal" : "blue"}`}
              cx={x0}
              cy={NODE_MID}
              r="3"
            />
          </g>
        );
      })}

      {/* The term: zero line and day ticks. */}
      <line className="cyg-axis" x1="0" y1={D_BASE} x2={D_W} y2={D_BASE} />
      {ticks.map((t, i) => (
        <g key={i}>
          <line className="cyg-axis" x1={t.x} y1={D_BASE} x2={t.x} y2={D_BASE + 5} />
          <text
            className="cyg-mono cyg-muted"
            x={t.x}
            y={D_H - 3}
            textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
          >
            {`DAY ${t.day}`}
          </text>
        </g>
      ))}

      {/* What the borrowing costs, from zero up to the fixed line. */}
      <rect className="cyg-cost" x="0" y={borrowY} width={D_W} height={D_BASE - borrowY} fill={`url(#${uid}-dk)`} />

      {/* Aave's variable rate: drawn first, then replaced by the fixed line. Its label clears the line's highest
          peak (about borrowY - 7) and is gone before the borrow and carry labels arrive. */}
      <path className="cyg-variable" d={g.variable} />
      <text className="cyg-mono cyg-muted cyg-label-variable" x={D_W} y={borrowY - 18} textAnchor="end">
        AAVE VARIABLE RATE
      </text>

      {/* The yield drifts, so it reads as not fixed; the carry fill shares its top edge. */}
      <g clipPath={`url(#${uid}-clip)`}>
        <g className="cyg-drift">
          <path className="cyg-carry" d={g.carry} fill={`url(#${uid}-dc)`} />
          <path className="cyg-yield" d={g.wave} />
        </g>
      </g>
      <line className="cyg-guide" x1="0" y1={D_YIELD} x2={D_W} y2={D_YIELD} />

      {/* The fixed borrowing cost and its lock. */}
      <line className="cyg-fixed" x1="0" y1={borrowY} x2={D_W} y2={borrowY} />
      <g transform={`translate(22 ${borrowY})`}>
        <Lock r={11} />
      </g>

      <g className="cyg-label-yield">
        <text className="cyg-mono cyg-ink-blue" x="0" y={D_YIELD - 42}>
          YIELD &middot; CAN MOVE
        </text>
        <text className="cyg-serif" x="0" y={D_YIELD - 12}>
          {pct(yieldPct)}
        </text>
      </g>
      <g className="cyg-label-borrow">
        <text className="cyg-mono cyg-ink-teal" x="0" y={borrowY + 28}>
          FIXED BORROW COST
        </text>
        <text className="cyg-serif" x="0" y={borrowY + 58}>
          {pct(borrowPct)}
        </text>
        <text className="cyg-note" x="0" y={borrowY + 78}>
          Fee included, within a protected range
        </text>
      </g>
      <g className="cyg-label-carry">
        <path
          className="cyg-bracket"
          d={`M${D_W - 10} ${D_YIELD} H${D_W - 2} M${D_W - 6} ${D_YIELD} V${borrowY} M${D_W - 10} ${borrowY} H${D_W - 2}`}
        />
        <text className="cyg-mono cyg-ink-blue" x={D_W - 16} y={midY - 9} textAnchor="end">
          CARRY / YR
        </text>
        <text className="cyg-serif cyg-serif-hero" x={D_W - 16} y={midY + 22} textAnchor="end">
          {signedPct(yieldPct - borrowPct)}
        </text>
      </g>
    </svg>
  );
};

/** Below lg: the two levels and the spread. Only the yield line and the carry band move, gently. */
const MobileArt = ({ uid, yieldPct, borrowPct }: Art) => {
  const g = useMemo(() => {
    const wave = smoothPath(wavePoints(M_YIELD, 0, M_W, M_WAVE_SCALE));
    return { wave, band: `${wave} L${M_W} ${M_BORROW} L0 ${M_BORROW} Z` };
  }, []);

  return (
    <svg
      viewBox={`0 0 ${M_W} ${M_H}`}
      className="cyg-mob block h-auto w-full lg:hidden"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={`${uid}-mc`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="cyg-stop-blue" stopOpacity="0.3" />
          <stop offset="1" className="cyg-stop-blue" stopOpacity="0.06" />
        </linearGradient>
        <linearGradient id={`${uid}-mk`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="cyg-stop-teal" stopOpacity="0.14" />
          <stop offset="1" className="cyg-stop-teal" stopOpacity="0" />
        </linearGradient>
      </defs>

      <rect x="0" y={M_BORROW} width={M_W} height={M_H - M_BORROW} fill={`url(#${uid}-mk)`} />
      <path className="cyg-m-band" d={g.band} fill={`url(#${uid}-mc)`} />
      <g className="cyg-m-bob">
        <path className="cyg-yield-m" d={g.wave} />
      </g>
      <line className="cyg-fixed-m" x1="0" y1={M_BORROW} x2={M_W} y2={M_BORROW} />
      <g transform={`translate(16 ${M_BORROW})`}>
        <Lock r={10} />
      </g>

      <text className="cyg-mono cyg-ink-blue" x="0" y="16">
        YIELD &middot; CAN MOVE
      </text>
      <text className="cyg-serif" x="0" y="44">
        {pct(yieldPct)}
      </text>

      <text className="cyg-mono cyg-ink-blue" x={M_W - 16} y="84" textAnchor="end">
        CARRY / YR
      </text>
      <text className="cyg-serif cyg-serif-hero" x={M_W - 16} y="110" textAnchor="end">
        {signedPct(yieldPct - borrowPct)}
      </text>

      <text className="cyg-mono cyg-ink-teal" x="0" y={M_BORROW + 24}>
        FIXED BORROW COST
      </text>
      <text className="cyg-serif cyg-serif-sm" x="0" y={M_BORROW + 48}>
        {pct(borrowPct)}
      </text>
      <text className="cyg-note" x={M_W} y={M_BORROW + 47} textAnchor="end">
        within a protected range
      </text>
    </svg>
  );
};

/**
 * The carry graphic with its "Illustrative" header and an optional caption (the section passes the arithmetic in
 * words). `yieldPct` and `borrowPct` are % a year; the carry shown is their difference.
 */
export default function CarryGraphic({
  yieldPct,
  borrowPct,
  termDays = 90,
  caption,
  className = "",
}: {
  /** Yield of the asset bought elsewhere, % a year. Illustrative. */
  yieldPct: number;
  /** Kairos fixed borrowing cost, fee included, % a year. Illustrative. */
  borrowPct: number;
  /** Length of the term on the desktop axis. */
  termDays?: number;
  caption?: ReactNode;
  className?: string;
}) {
  const [ref, inView] = useIntersectionObserver({ threshold: 0.15, freezeOnceVisible: false });
  // useId's punctuation is not safe inside url(#...), so keep letters, digits, - and _.
  const uid = `cyg${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const art: Art = { uid, yieldPct, borrowPct, termDays };
  // Concise: the badge (not a current quote) and the caption (term, dollars) sit outside role="img" and are read too.
  const label =
    `Illustrative: a yield of ${pct(yieldPct)} a year, which can move, minus a Kairos fixed borrowing cost of ` +
    `${pct(borrowPct)} within a protected range, leaves ${signedPct(yieldPct - borrowPct)} a year of carry.`;

  return (
    // A div, not <figure>: DaisyUI styles `.card figure` as a centred flex row, which would squeeze the drawing.
    <div className={`cyg ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={EYEBROW}>Example</p>
        <span className="badge h-auto py-1">Illustrative, not a current quote</span>
      </div>
      <div
        ref={ref}
        role="img"
        aria-label={label}
        data-cyg-play={inView ? "running" : "paused"}
        className="cyg-stage mt-5"
      >
        <DesktopArt {...art} />
        <MobileArt {...art} />
      </div>
      {caption && <p className={`mt-5 text-sm leading-relaxed ${TEXT_2}`}>{caption}</p>}
    </div>
  );
}
