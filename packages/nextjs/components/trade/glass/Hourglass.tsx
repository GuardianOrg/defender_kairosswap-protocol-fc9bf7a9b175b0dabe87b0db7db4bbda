"use client";

import { type CSSProperties, type ReactNode, useId, useRef, useState } from "react";
import {
  type DrawnLabel,
  type GlassGeometry,
  type LineHalf,
  compactRows,
  geometry,
  lockPlay,
  lowerY,
  markPlayed,
  resolveLabels,
  rowLayout,
  sandY,
  scaleTicks,
  splitLines,
  termDepth,
  termTicks,
  wallAt,
  zoneBands,
} from "~~/components/trade/glass/glassMath";
import type { GlassLock, GlassModel, GlassSize, GlassStep, PlayedLocks } from "~~/components/trade/glass/types";
import { blockText, ownerAtStart, stampDate, utcClock } from "~~/components/trade/labels";
import { useIsoLayoutEffect, useLatest } from "~~/components/trade/ui/hooks";

export type HourglassProps = {
  model: GlassModel;
  size: GlassSize;
  /** The container's width (CSS px); the SVG is drawn 1:1 at it. */
  width: number;
  playedLocks: PlayedLocks;
  reduceMotion: boolean;
  /** The card lays the what-if's slider over the line: labels start after its grip. */
  gripped?: boolean;
};

/** How long "the neck opens" runs before it rests in its settled state (§1.2, §3.9). */
const LOCK_MS = 1400;

/** The marks each step adds; only these draw in when a card mounts with the step (§3.9). */
const NEW_MARKS: Readonly<Record<GlassStep, readonly string[]>> = {
  intro: [],
  rate: ["today"],
  side: ["fixed", "zones"],
  term: ["term"],
  // The violet what-if line first appears on Amount (§10.3).
  amount: ["rows", "whatIf"],
  review: ["seal", "neck", "floor"],
  opening: [],
  locked: [],
};

type LockPhase = "play" | "settled" | "none";

/**
 * Plays "the neck opens" once per transaction hash (§1.2, §6.2): keyed on the lock's phase and hash, not on mount, so
 * a card that mounts with a mined lock plays it on its first frame and a card whose lock turns mined plays it then.
 * The hash goes into TradeFlow's set as it starts, so any later card shows the settled state. React's development
 * double effect keeps playing (the ref remembers this card started it).
 */
const useLockPhase = (lock: GlassLock | null, played: PlayedLocks): LockPhase => {
  const key = lock?.phase === "mined" ? (lock.txHash ?? "") : null;
  const [phase, setPhase] = useState<LockPhase>(() => lockPlay(lock, played.current));
  const started = useRef<{ key: string; at: number } | null>(null);
  const latestLock = useLatest(lock);
  useIsoLayoutEffect(() => {
    if (key === null) {
      setPhase("none");
      return;
    }
    const mine = started.current?.key === key;
    const p = mine ? "play" : lockPlay(latestLock.current, played.current);
    if (p !== "play") {
      setPhase(p);
      return;
    }
    if (!mine) {
      markPlayed(latestLock.current, played.current);
      started.current = { key, at: performance.now() };
    }
    const left = Math.max(0, LOCK_MS - (performance.now() - (started.current?.at ?? 0)));
    setPhase(left > 0 ? "play" : "settled");
    const t = setTimeout(() => setPhase("settled"), left);
    return () => clearTimeout(t);
  }, [key, played, latestLock]);
  return phase;
};

/** A stable, url()-safe id prefix for this glass's gradients, patterns and masks. */
const useSvgId = () => `tg${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

const TONE_CLASS: Readonly<Record<DrawnLabel["tone"], string>> = {
  float: "tg-tone-float",
  fixed: "tg-tone-fixed",
  avg: "tg-tone-avg",
  down: "tg-tone-down",
  ink: "tg-tone-ink",
  dim: "tg-tone-dim",
};

type Line = { key: string; kind: "today" | "fixed" | "be" | "target"; y: number };

/** The lines on the lower bulb for this step (§3.6). */
const linesFor = (model: GlassModel, g: GlassGeometry): Line[] => {
  const { step } = model;
  const out: Line[] = [];
  if (model.todayWad !== undefined && step !== "locked")
    out.push({ key: "today", kind: "today", y: lowerY(g, model, model.todayWad) });
  // On the review (and while opening) the teal line is the side's break-even (labelled so); elsewhere the fixed rate.
  const teal =
    (step === "review" || step === "opening") && model.side !== undefined
      ? ((model.side === 0 ? model.breakEvens.up : model.breakEvens.down) ?? model.fixedWad)
      : model.fixedWad;
  if (teal !== undefined && step !== "rate") out.push({ key: "fixed", kind: "fixed", y: lowerY(g, model, teal) });
  // Once open, the break-even keeps its own dashed teal line where fees part it from the fixed rate (build r2).
  if (step === "locked" && model.side !== undefined && model.labels.some(l => l.key === "breakEven")) {
    const be = model.side === 0 ? model.breakEvens.up : model.breakEvens.down;
    if (be !== undefined) out.push({ key: "breakEven", kind: "be", y: lowerY(g, model, be) });
  }
  // The what-if's violet line: the model sets one on Amount only (§10.3), and on the intro's illustration.
  if (model.targetWad !== null) out.push({ key: "whatIf", kind: "target", y: lowerY(g, model, model.targetWad) });
  return out;
};

const ariaSummary = (model: GlassModel, labels: DrawnLabel[], stamp: string | null) => {
  const marks = labels
    .filter(l => !l.key.startsWith("intro"))
    .map(l => [l.value, l.name, l.sub].filter(Boolean).join(" "))
    .filter(Boolean);
  const parts = [`The glass. The lower glass is ${model.rateOwner}'s rate, averaged over the term.`];
  if (model.seal === "sealed") parts.push("Sealed at the neck until you open.");
  if (model.step === "locked") parts.push("Open: the term has started.");
  if (stamp) parts.push(stamp);
  if (marks.length) parts.push(`Marked: ${marks.join("; ")}.`);
  if (model.step === "intro") parts.push(labels.map((l, i) => `${i + 1}: ${l.name}`).join(". "));
  return parts.join(" ");
};

/**
 * The instrument (§3.4–§3.9): the Kairos mark's exact outline as a glass, drawn 1:1 in CSS pixels, with the step's
 * marks, ticks and labels. The art only: the SVG and its HTML labels form one `role="img"` element whose label
 * summarises what is marked, and nothing inside it is focusable. The slider, the outcome rows and the zone taps are
 * siblings that the card lays over it. It never moves while anything is pending: the only motion is a mark drawing in
 * when its step arrives and, once the open is mined, the neck opening (once per hash).
 */
export const Hourglass = ({ model, size, width, playedLocks, reduceMotion, gripped = false }: HourglassProps) => {
  const id = useSvgId();
  const g = geometry(size, width, { grip: gripped });
  const { cx, hw, neck, floor, top, ins, phone } = g;
  const lockPhase = useLockPhase(model.lock, playedLocks);
  const isNew = (mark: string) => !reduceMotion && NEW_MARKS[model.step].includes(mark);

  const { labels } = resolveLabels(model, g);
  const lines = linesFor(model, g);
  const halves = splitLines(
    lines.map(l => ({
      key: l.key,
      y: l.y,
      kind: l.kind === "today" ? "today" : l.kind === "fixed" || l.kind === "be" ? "other" : "average",
    })),
    phone ? 6 : 8,
  );
  const outline = `M${cx - hw} ${top} L${cx + hw} ${top} L${cx} ${neck} L${cx + hw} ${floor} L${cx - hw} ${floor} L${cx} ${neck} Z`;
  const url = (name: string) => `url(#${id}-${name})`;

  // ── The stamp (§1.2): the block's time, never the client's clock ──
  const lock = model.step === "locked" && model.lock?.phase === "mined" ? model.lock : null;
  const blockTime = lock?.blockTimeSec ?? null;
  const blockNumber = lock?.blockNumber ?? null;
  const stampTime = blockTime !== null ? utcClock(blockTime).replace(/ UTC$/, "") || null : null;
  const stampDay = blockTime !== null ? stampDate(blockTime) || null : null;
  const stampBlock = blockNumber !== null ? blockText(blockNumber) : null;
  const hasStamp = Boolean(stampTime || stampBlock);
  const stampWords = hasStamp
    ? `Opened ${stampTime ? `at ${stampTime} UTC, ${stampDay}` : ""}${stampBlock ? ` in block ${stampBlock}` : ""}.`
    : null;

  // ── The zones (§3.6) ──
  const zoneShapes = (() => {
    const z = model.zones;
    const b = zoneBands(model, g);
    if (!z || !b) return null;
    const { yU, yD, wU, wD } = b;
    return {
      z,
      yU,
      yD,
      up: `M${cx} ${neck + ins} L${cx + wU} ${yU} L${cx - wU} ${yU} Z`,
      down: `M${cx - wD} ${yD} L${cx + wD} ${yD} L${cx + hw - ins - 4} ${floor - ins} L${cx - hw + ins + 4} ${floor - ins} Z`,
      hatch: { x: cx - wD, y: yU, w: 2 * wD, h: yD - yU },
    };
  })();

  // ── The term's sand ──
  const sand = (() => {
    const t = model.term;
    if (!t) return null;
    const settledLower = model.step === "locked" ? 0.966 : 1;
    // Never shallower than MIN_TERM_DEPTH (A5), so a 1-day term's sand is visible; the ticks and label agree.
    const ys = sandY(g, termDepth(t.fraction * settledLower));
    const dip = model.step === "locked" ? `Q${cx} ${ys + (phone ? 7 : 14)} ${cx + hw} ${ys}` : `L${cx + hw} ${ys}`;
    const ticks = model.step === "term" ? termTicks(g, t) : [];
    return {
      fill: `M${cx - hw} ${ys} ${dip} L${cx + hw} ${neck} L${cx - hw} ${neck} Z`,
      surface: `M${cx - hw} ${ys} ${dip}`,
      ticks,
    };
  })();
  const ghost = model.step === "rate" || model.step === "side" ? sandY(g, Math.sqrt(1 / 3)) : null;

  // ── Rows' leaders (amount) ──
  const rows = model.rows ? (phone ? compactRows(model.rows) : model.rows) : null;
  const rowYs = rows ? rowLayout(g, rows.length) : [];

  // ── The success stream and the average so far ──
  const avgY = model.step === "locked" && model.todayWad !== undefined ? lowerY(g, model, model.todayWad) : null;
  const ringScale = phone ? 0.55 : 1;

  const svg = (
    <svg className="tg-svg" width={g.W} height={g.H} viewBox={`0 0 ${g.W} ${g.H}`} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}-bar`} gradientUnits="userSpaceOnUse" x1={cx - hw} y1={0} x2={cx + hw} y2={0}>
          <stop offset="0" className="tg-stop-fixed" />
          <stop offset="1" className="tg-stop-cyan" />
        </linearGradient>
        <linearGradient id={`${id}-diag`} gradientUnits="userSpaceOnUse" x1={cx - hw} y1={top} x2={cx + hw} y2={floor}>
          <stop offset="0" className="tg-stop-fixed" />
          <stop offset="1" className="tg-stop-cyan" />
        </linearGradient>
        <linearGradient id={`${id}-body`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" className="tg-stop-ink" stopOpacity={0.07} />
          <stop offset="0.45" className="tg-stop-ink" stopOpacity={0.015} />
          <stop offset="1" className="tg-stop-ink" stopOpacity={0.04} />
        </linearGradient>
        <linearGradient id={`${id}-up`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="tg-stop-fixed" stopOpacity={0.07} />
          <stop offset="1" className="tg-stop-fixed" stopOpacity={0.3} />
        </linearGradient>
        <linearGradient id={`${id}-down`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="tg-stop-down" stopOpacity={0.34} />
          <stop offset="1" className="tg-stop-down" stopOpacity={0.06} />
        </linearGradient>
        <linearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" className="tg-stop-fixed" stopOpacity={0.78} />
          <stop offset="1" className="tg-stop-down" stopOpacity={0.55} />
        </linearGradient>
        <linearGradient id={`${id}-stream`} gradientUnits="userSpaceOnUse" x1="0" y1={neck} x2="0" y2={floor}>
          <stop offset="0" className="tg-stop-light" />
          <stop offset="1" className="tg-stop-fixed" stopOpacity={0.55} />
        </linearGradient>
        <pattern id={`${id}-grain`} width="7" height="7" patternUnits="userSpaceOnUse">
          <circle cx="1.2" cy="1.4" r=".75" className="tg-grain" opacity=".42" />
          <circle cx="4.6" cy="3.2" r=".6" className="tg-grain" opacity=".25" />
          <circle cx="2.6" cy="5.6" r=".55" className="tg-grain tg-grain--light" opacity=".5" />
          <circle cx="6" cy="6.2" r=".45" className="tg-grain" opacity=".2" />
        </pattern>
        <pattern id={`${id}-hatch`} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="5" className="tg-hatch" />
        </pattern>
        <clipPath id={`${id}-top`}>
          <path d={`M${cx - hw + ins + 4} ${top + ins} L${cx + hw - ins - 4} ${top + ins} L${cx} ${neck - ins} Z`} />
        </clipPath>
        <clipPath id={`${id}-bottom`}>
          <path
            d={`M${cx} ${neck + ins} L${cx + hw - ins - 4} ${floor - ins} L${cx - hw + ins + 4} ${floor - ins} Z`}
          />
        </clipPath>
        {avgY !== null && (
          <mask id={`${id}-stream-mask`} className="tg-mask" maskUnits="userSpaceOnUse">
            <line x1={cx} y1={neck - 4} x2={cx} y2={avgY + 4} pathLength={1} className="tg-stream-reveal" />
          </mask>
        )}
        {!phone && (
          <>
            <filter id={`${id}-soft`} x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="6" />
            </filter>
            <filter id={`${id}-soft2`} x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="2.2" />
            </filter>
          </>
        )}
      </defs>

      {!phone && (
        <ellipse
          cx={cx}
          cy={neck}
          rx={hw * 1.3}
          ry={g.h * 0.55}
          className="tg-halo"
          opacity={model.seal === "open" ? 0.07 : 0.03}
          filter={url("soft")}
        />
      )}
      <path d={outline} fill={url("body")} />

      {zoneShapes && (
        <g className="tg-zones">
          <path
            d={zoneShapes.up}
            fill={url("up")}
            opacity={zoneShapes.z.up}
            className={isNew("zones") ? "tg-wash tg-wash--up" : undefined}
          />
          <path
            d={zoneShapes.down}
            fill={url("down")}
            opacity={zoneShapes.z.down}
            className={isNew("zones") ? "tg-wash tg-wash--down" : undefined}
          />
          {zoneShapes.z.feeGap && (
            <rect
              x={zoneShapes.hatch.x}
              y={zoneShapes.hatch.y}
              width={zoneShapes.hatch.w}
              height={zoneShapes.hatch.h}
              fill={url("hatch")}
              clipPath={url("bottom")}
            />
          )}
        </g>
      )}

      {sand && (
        <g clipPath={url("top")} className={isNew("term") ? "tg-fade" : undefined}>
          <path d={sand.fill} fill={url("fill")} className="tg-sand" />
          <path d={sand.fill} fill={url("grain")} />
          <path d={sand.surface} className="tg-sand-surface" />
        </g>
      )}
      {sand?.ticks.map(t => (
        <g key={t.d} className={t.on ? "tg-term-tick tg-term-tick--on" : "tg-term-tick"}>
          <line x1={t.ex - 10} y1={t.y} x2={t.ex - 2} y2={t.y} />
          {t.label && (
            <text x={t.ex - 14} y={t.y + 3.8} textAnchor="end">
              {t.d}D
            </text>
          )}
        </g>
      ))}
      {ghost !== null && (
        <line
          x1={cx - (wallAt(g, ghost) - ins - 2)}
          y1={ghost}
          x2={cx + (wallAt(g, ghost) - ins - 2)}
          y2={ghost}
          className="tg-ghost"
        />
      )}

      {model.step !== "intro" || !phone
        ? scaleTicks(g, model.domain).map(t => {
            const ex = cx - wallAt(g, t.y);
            return (
              <g key={t.pct} className={t.major ? "tg-tick tg-tick--major" : "tg-tick"}>
                <line x1={ex - (t.major ? 9 : 5)} y1={t.y} x2={ex - 2} y2={t.y} />
                {t.label && (
                  <text x={ex - 13} y={t.y + 3.6} textAnchor="end">
                    {t.label}
                  </text>
                )}
              </g>
            );
          })
        : null}

      {avgY !== null && (
        <g className="tg-stream" mask={`url(#${id}-stream-mask)`}>
          {!phone && <line x1={cx} y1={neck} x2={cx} y2={avgY} className="tg-stream-glow" filter={url("soft2")} />}
          <line x1={cx} y1={neck} x2={cx} y2={avgY} stroke={url("stream")} className="tg-stream-line" />
        </g>
      )}

      {lines.map(l => (
        <LowerLine key={l.key} line={l} half={halves[l.key] ?? "full"} g={g} url={url} drawIn={isNew(l.key)} />
      ))}
      {avgY !== null && (
        <g className="tg-avg-dot">
          <circle cx={cx} cy={avgY} r={phone ? 3 : 3.6} className="tg-fill-avg" />
          <circle cx={cx} cy={avgY} r={phone ? 7 : 9} className="tg-ring-avg" />
        </g>
      )}

      {rows?.map((r, i) => {
        const ty = lowerY(g, model, r.avgWad);
        const ex = cx + wallAt(g, ty) - ins;
        const ly = rowYs[i];
        const rx = g.rowX;
        const tone = r.key === "whatIf" ? "avg" : r.key === "today" ? "float" : r.key === "breakEven" ? "fixed" : "ink";
        return (
          <g
            key={r.key}
            className={`tg-row-leader tg-row-leader--${tone}${isNew("rows") ? " tg-fade" : ""}`}
            data-selected={r.key === "whatIf" || undefined}
          >
            <path d={`M${ex + 2} ${ty} L${rx - (phone ? 10 : 12)} ${ty} L${rx - 2} ${ly}`} />
            <circle cx={ex + 1} cy={ty} r={phone ? 2.4 : 2} />
            {phone && <circle cx={rx - 1} cy={ly} r={2} />}
          </g>
        );
      })}

      <Neck model={model} g={g} url={url} lockPhase={lockPhase} ringScale={ringScale} drawIn={isNew("seal")} />

      {!phone && <path d={outline} className="tg-outline-glow" filter={url("soft")} />}
      <path d={outline} className="tg-outline" stroke={url("diag")} strokeWidth={g.stroke} />
      <path
        d={`M${cx - hw + 12} ${top + 6} L${cx + hw - 12} ${top + 6} L${cx} ${neck - 8} L${cx + hw - 12} ${floor - 6} L${cx - hw + 12} ${floor - 6} L${cx} ${neck + 8} Z`}
        className="tg-inner"
      />
      <path d={`M${cx - hw + 14} ${top + 10} L${cx - 18} ${neck - 22}`} className="tg-streak" />
      {[top, floor].map(y => (
        <line
          key={y}
          x1={cx - hw}
          y1={y}
          x2={cx + hw}
          y2={y}
          stroke={url("bar")}
          strokeWidth={g.barStroke}
          className="tg-bar"
        />
      ))}

      {!phone && (
        <text x={cx} y={floor + 27} textAnchor="middle" className="tg-scale-caption">
          ↑ {ownerAtStart(model.rateOwner)}&apos;s rate, averaged over the term
        </text>
      )}

      {phone && model.step === "intro" && <IntroMarkers model={model} g={g} />}

      {labels.map(l => (
        <g key={l.key} className={`tg-leader ${TONE_CLASS[l.tone]}`} data-key={l.key}>
          {l.x1 !== null && (
            <path d={`M${l.x1 + 3} ${l.y} L${g.labelX - (phone ? 14 : 24)} ${l.y} L${g.labelX - 5} ${l.ly}`} />
          )}
          {l.also && (
            <path
              d={`M${l.also.x + 3} ${l.also.y} L${g.labelX - (phone ? 14 : 24)} ${l.also.y} L${g.labelX - 5} ${l.ly}`}
            />
          )}
        </g>
      ))}

      {lock && hasStamp && !phone && (
        <g className="tg-stamp-leader">
          <path d={`M${cx + 24} ${neck} L${g.labelX - 6} ${neck}`} />
          <circle cx={g.labelX - 4} cy={neck} r={2.5} />
        </g>
      )}
    </svg>
  );

  const html: ReactNode[] = labels.map(l => <GlassLabelText key={l.key} label={l} g={g} drawIn={isNew(l.key)} />);
  if (zoneShapes && model.step === "side") {
    const yu = neck + (zoneShapes.yU - neck) * 0.68;
    const yd = zoneShapes.yD + (floor - zoneShapes.yD) * 0.5;
    html.push(
      <span
        key="zone-up"
        className="tg-zone-word tg-tone-fixed"
        data-on={zoneShapes.z.up > 0.5 || undefined}
        style={{ left: cx, top: yu }}
      >
        Up
      </span>,
      <span
        key="zone-down"
        className="tg-zone-word tg-tone-down"
        data-on={zoneShapes.z.down > 0.5 || undefined}
        style={{ left: cx, top: yd }}
      >
        Down
      </span>,
    );
  }
  if (model.seal === "sealed" && !phone) {
    html.push(
      <span key="sealed" className="tg-sealed-note" style={{ left: cx - 150, top: neck - 18 }}>
        Sealed until
        <br />
        you open
      </span>,
    );
  }

  const stamp =
    lock && hasStamp ? (
      <div
        className="tg-stamp"
        style={
          phone
            ? undefined
            : ({ left: g.labelX + 6, top: neck, "--tg-from-x": `${cx - g.labelX - 6}px` } as CSSProperties)
        }
      >
        <div className="tg-stamp__k">{stampTime ? "Opened at" : "Opened in"}</div>
        {stampTime && <div className="tg-stamp__t">{stampTime}</div>}
        <div className="tg-stamp__m">
          {stampDay && (
            <>
              UTC · {stampDay}
              <br />
            </>
          )}
          {stampBlock && <>Block {stampBlock}</>}
        </div>
      </div>
    ) : null;

  const glassBlock = (
    <div className="tg-hg__glass" style={{ width: g.W, height: g.H }}>
      {svg}
      {html}
      {!phone && stamp}
    </div>
  );

  return (
    <div
      className="tg-hg"
      data-size={size}
      data-step={model.step}
      data-lock={lockPhase}
      data-motion={reduceMotion ? "reduce" : undefined}
      role="img"
      aria-label={ariaSummary(model, labels, stampWords)}
    >
      {size === "stamp" ? (
        <>
          <div className="tg-hg__stamp-row">
            {glassBlock}
            {stamp}
          </div>
          <StampLegend model={model} />
        </>
      ) : (
        glassBlock
      )}
    </div>
  );
};

/** One line on the lower bulb (today, fixed, break-even or the what-if), split when crowded (§3.5). */
const LowerLine = ({
  line,
  half,
  g,
  url,
  drawIn,
}: {
  line: Line;
  half: LineHalf;
  g: GlassGeometry;
  url: (name: string) => string;
  drawIn: boolean;
}) => {
  const w = Math.max(0, wallAt(g, line.y) - g.ins);
  const x1 = half === "right" ? g.cx + 2 : g.cx - w;
  const x2 = half === "left" ? g.cx - 2 : g.cx + w;
  const cls = `tg-line tg-line--${line.kind}${drawIn ? " tg-draw" : ""}`;
  return (
    <g className={cls}>
      {line.kind === "fixed" && !g.phone && (
        <line x1={g.cx - w} y1={line.y} x2={g.cx + w} y2={line.y} className="tg-line-glow" filter={url("soft2")} />
      )}
      <line x1={x1} y1={line.y} x2={x2} y2={line.y} />
      {line.kind === "fixed" && (
        <>
          <circle cx={g.cx - w} cy={line.y} r={g.phone ? 2.6 : 3.2} />
          <circle cx={g.cx + w} cy={line.y} r={g.phone ? 2.6 : 3.2} />
        </>
      )}
    </g>
  );
};

/** The neck: sealed before the open (a dashed ring), and on the mined lock three rings that settle to one (§3.9). */
const Neck = ({
  model,
  g,
  url,
  lockPhase,
  ringScale,
  drawIn,
}: {
  model: GlassModel;
  g: GlassGeometry;
  url: (name: string) => string;
  lockPhase: LockPhase;
  ringScale: number;
  drawIn: boolean;
}) => {
  const { cx, neck, phone } = g;
  if (model.seal === "sealed") {
    return (
      <g className={`tg-seal${drawIn ? " tg-fade" : ""}`}>
        <circle cx={cx} cy={neck} r={phone ? 9 : 13} className="tg-seal-ring" />
        <circle cx={cx} cy={neck} r={phone ? 4 : 5.5} className="tg-seal-core" stroke={url("diag")} />
      </g>
    );
  }
  if (model.seal !== "open") return null;
  return (
    <g className="tg-open">
      {lockPhase === "play" &&
        (
          [
            [96, 0.1, 1.3],
            [64, 0.22, 1.3],
            [38, 0.42, 2],
          ] as const
        ).map(([r, a, w], i) => (
          <circle
            key={r}
            cx={cx}
            cy={neck}
            r={r * ringScale}
            className={`tg-bloom tg-bloom--${i}`}
            strokeOpacity={a}
            strokeWidth={w}
          />
        ))}
      <circle cx={cx} cy={neck} r={phone ? 14 : 22} className="tg-open-ring" />
      <circle cx={cx} cy={neck} r={phone ? 7 : 10} className="tg-open-glow" filter={phone ? undefined : url("soft2")} />
      <circle cx={cx} cy={neck} r={phone ? 3 : 4} className="tg-open-core" />
    </g>
  );
};

/** The intro's numbered markers on the phone glass (§4.2): 1 today, 2 the average, 3 fixed, 4 neck and floor, 5 the term. */
const IntroMarkers = ({ model, g }: { model: GlassModel; g: GlassGeometry }) => {
  const at = (wad: bigint | undefined) => (wad === undefined ? null : lowerY(g, model, wad));
  const marks: { n: number; x: number; y: number; tone: string }[] = [];
  const right = (y: number) => g.cx + wallAt(g, y) - g.ins + 11;
  const left = (y: number) => g.cx - wallAt(g, y) + g.ins - 11;
  const t = at(model.todayWad);
  const v = at(model.targetWad ?? undefined);
  const f = at(model.fixedWad);
  if (t !== null) marks.push({ n: 1, x: right(t), y: t, tone: "float" });
  if (v !== null) marks.push({ n: 2, x: right(v), y: v, tone: "avg" });
  if (f !== null) marks.push({ n: 3, x: left(f), y: f, tone: "fixed" });
  marks.push({ n: 4, x: g.cx + 13, y: g.neck, tone: "ink" }, { n: 4, x: g.cx + g.hw + 11, y: g.floor, tone: "ink" });
  const s = sandY(g, Math.sqrt(1 / 3) / 2);
  marks.push({ n: 5, x: left(s), y: s, tone: "fixed" });
  return (
    <g>
      {marks.map((m, i) => (
        <g key={i} className={`tg-marker ${TONE_CLASS[m.tone as DrawnLabel["tone"]]}`}>
          <circle cx={m.x} cy={m.y} r={8.5} />
          <text x={m.x} y={m.y + 3.6} textAnchor="middle">
            {m.n}
          </text>
        </g>
      ))}
    </g>
  );
};

/** A label in the column: the value in bold, the name in caps, a sub-line under it (§3.2). */
const GlassLabelText = ({ label, g, drawIn }: { label: DrawnLabel; g: GlassGeometry; drawIn: boolean }) => {
  const style = { left: g.labelX, top: label.ly, maxWidth: Math.max(60, g.W - g.labelX) };
  if (label.key.startsWith("intro")) {
    return (
      <span className={`tg-label tg-label--callout ${TONE_CLASS[label.tone]}`} style={style}>
        <i>{label.key.slice(5)}</i>
        <span>{label.name}</span>
      </span>
    );
  }
  return (
    <span
      className={`tg-label ${TONE_CLASS[label.tone]}${label.stacked ? " tg-label--stacked" : ""}${drawIn ? " tg-fade-late" : ""}${
        label.key === "avgSoFar" ? " tg-label--avg-so-far" : ""
      }`}
      data-key={label.key}
      style={style}
    >
      {label.value && <b>{label.value}</b>}
      {label.name && <span className="tg-label__name">{label.name}</span>}
      {label.sub && <small>{label.sub}</small>}
    </span>
  );
};

/**
 * The phone stamp card's legend (§4.9): fixed in teal, the break-even (where fees part it from the fixed rate) dashed
 * teal, the average so far in amber (build r2). No what-if (§10.3).
 */
const StampLegend = ({ model }: { model: GlassModel }) => {
  const find = (key: string) => model.labels.find(l => l.key === key);
  const fixed = find("fixed")?.value;
  const be = find("breakEven");
  const avg = find("avgSoFar")?.value;
  return (
    <div className="tg-legend">
      {fixed && (
        <span>
          <span className="tg-tone-fixed">━</span> Fixed {fixed}
        </span>
      )}
      {be?.value && (
        <span>
          <span className="tg-tone-fixed">╌</span> Break-even {be.value}
          {be.sub ? ` (${be.sub})` : ""}
        </span>
      )}
      {avg && (
        <span className="tg-legend__avg">
          <span className="tg-tone-float">●</span> {ownerAtStart(model.rateOwner)}&apos;s average so far {avg}
        </span>
      )}
    </div>
  );
};
