"use client";

import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { GlassSlider } from "~~/components/trade/glass/GlassSlider";
import { Hourglass } from "~~/components/trade/glass/Hourglass";
import { OutcomeRows } from "~~/components/trade/glass/OutcomeRows";
import {
  type CaptionPart,
  captionParts,
  compactMeta,
  compactRows,
  geometry,
  lowerY,
  retargetModel,
  rowLayout,
  sliderRange,
  splitLines,
  targetValueText,
  wallAt,
  whatIfValueText,
  yToRate,
  zoneBands,
} from "~~/components/trade/glass/glassMath";
import type { GlassChip, GlassModel, GlassSize, PlayedLocks } from "~~/components/trade/glass/types";
import { type LiveValue, useLiveValue } from "~~/components/trade/liveValue";
import { useIsoLayoutEffect, useMediaQuery } from "~~/components/trade/ui/hooks";
import type { Side } from "~~/utils/trade/payoff";

export type GlassCardProps = {
  model: GlassModel;
  size: GlassSize;
  /** TradeFlow's set of tx hashes whose lock has played, so "the neck opens" plays once per hash (§6.2). */
  playedLocks: PlayedLocks;
  /** The what-if while it moves (drag, keys, rows, the calculator's −/+), without re-rendering the flow. */
  targetLive: LiveValue<bigint | null>;
  /** Commits a what-if from the slider or an outcome row. */
  onTarget?: (wad: bigint, via: "drag" | "keys" | "row") => void;
  /** A tap on the Up or Down zone (G7). */
  onPickSide?: (side: Side) => void;
  /** The one aside card at ≥1024 px, or a step's own slot card below that. */
  slot: "aside" | "inline";
  /** The step's caption or note. */
  children?: ReactNode;
};

/** How long a replaced chip takes to fade out under the new one (§1.2: a crossfade, never a roll). */
const CHIP_FADE_MS = 200;

/** The container's width, read before the first paint and kept current by a ResizeObserver. */
const useContainerWidth = (nominal: number) => {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(nominal);
  useIsoLayoutEffect(() => {
    const w = ref.current?.clientWidth;
    if (w) setWidth(Math.round(w));
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(entries => {
      const w = Math.round(entries[0].contentRect.width);
      if (w > 0) setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
};

/**
 * The what-if while it moves, from the flow's shared LiveValue: null when nothing is moving it, or when its value was
 * written before the shown what-if last changed (a commit, a reset, a restored draft, a new quote's default), so a
 * stale live value can never stand in for the flow's own. The glass and the Amount step's calculator (ui/WhatIf) both
 * read it, so they always show the same value.
 */
export const useLiveTarget = (live: LiveValue<bigint | null>, committed: bigint | null) => {
  const value = useLiveValue(live);
  const [base, setBase] = useState({ committed, value });
  if (base.committed !== committed) {
    setBase({ committed, value });
    return null;
  }
  return value !== base.value ? value : null;
};

/** The chip that was showing until a moment ago, so the new one crossfades over it (200 ms, no roll). */
const usePreviousChip = (chip: GlassChip) => {
  const [prev, setPrev] = useState<GlassChip | null>(null);
  const last = useRef(chip);
  const { text, tone, spinner } = chip;
  useIsoLayoutEffect(() => {
    const before = last.current;
    last.current = { text, tone, spinner };
    if (before.text && (before.text !== text || before.tone !== tone)) setPrev(before);
  }, [text, tone, spinner]);
  useEffect(() => {
    if (!prev) return;
    const t = setTimeout(() => setPrev(null), CHIP_FADE_MS);
    return () => clearTimeout(t);
  }, [prev]);
  return prev;
};

const Chip = ({ chip, fade }: { chip: GlassChip; fade?: "in" | "out" }) =>
  chip.text ? (
    <span
      className={`ts-chip ts-chip--${chip.tone}${fade ? ` tg-chip-${fade}` : ""}`}
      aria-hidden={fade === "out" || undefined}
    >
      {chip.tone === "live" && <span className="ts-live-dot" aria-hidden="true" />}
      {chip.spinner && <span className="loading loading-spinner loading-xs" aria-hidden="true" />}
      {chip.text}
    </span>
  ) : null;

/** A caption's runs as text, its coloured words in their tones; lines after the first are the quieter follow-on. */
const Caption = ({ caption }: { caption: string }) => {
  const lines: CaptionPart[][] = [[]];
  for (const p of captionParts(caption)) {
    if ("br" in p) lines.push([]);
    else lines[lines.length - 1].push(p);
  }
  return (
    <>
      {lines.map((parts, i) => (
        <span key={i} className={i === 0 ? "tg-cap__line" : "tg-cap__line tg-cap__more"}>
          {parts.map((p, j) =>
            "br" in p ? null : p.tone ? (
              <span key={j} className={`tg-cap__${p.tone}`}>
                {p.text}
              </span>
            ) : (
              <Fragment key={j}>{p.text}</Fragment>
            ),
          )}
        </span>
      ))}
    </>
  );
};

const AmberKey = ({ short, rateOwner }: { short?: boolean; rateOwner: string }) => (
  <span className="tg-key">
    <i aria-hidden="true" />
    {short ? (
      `Amber: ${rateOwner}'s rate`
    ) : (
      <>
        Amber is
        <br />
        {rateOwner}&apos;s rate
      </>
    )}
  </span>
);

/**
 * The glass card (§3.3, §6.2): a header (the meta line and the status chip), the hourglass with its sibling overlays
 * (the what-if's slider, the outcome rows, the Up and Down zone taps), then on desktop the step's caption or foot.
 * Phones show no sentence in or under the glass (§10.4). TradeFlow builds it and hands it down: one aside card at
 * ≥1024 px that never re-mounts, or each step's own slot card below that. Its root carries `data-glass-card`, where
 * TradeFlow's focus lookup searches after the stage.
 *
 * While the what-if moves (the slider, a row, or the calculator's −/+ through the same LiveValue, ui/WhatIf) the card
 * redraws from the live value with payoffAtAverage's own figures; the flow commits on release. It never shows a
 * spinner in the glass: a pending order shows DaisyUI's spinner in the chip only.
 */
export const GlassCard = ({
  model,
  size,
  playedLocks,
  targetLive,
  onTarget,
  onPickSide,
  slot,
  children,
}: GlassCardProps) => {
  const reduceMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const phone = size !== "desktop";
  const { ref, width } = useContainerWidth(phone ? 328 : 556);
  const live = useLiveTarget(targetLive, model.targetWad);
  const shown = useMemo(() => (live === null ? model : retargetModel(model, live)), [model, live]);
  const prevChip = usePreviousChip(shown.chip);
  const [moving, setMoving] = useState(false);

  const { step } = shown;
  const side: Side = shown.side ?? 0;
  const sliding = Boolean(onTarget) && step === "amount" && shown.targetWad !== null && size !== "stamp";
  const g = geometry(size, width, { grip: sliding });

  // ── The what-if's slider (§10.3) ──
  let slider: ReactNode = null;
  if (sliding && shown.targetWad !== null) {
    const target = shown.targetWad;
    const y = lowerY(g, shown, target);
    const w = Math.max(0, wallAt(g, y) - g.ins);
    const todayY = shown.todayWad !== undefined ? lowerY(g, shown, shown.todayWad) : null;
    const split =
      todayY !== null &&
      splitLines(
        [
          { key: "today", y: todayY, kind: "today" },
          { key: "whatIf", y, kind: "average" },
        ],
        g.phone ? 6 : 8,
      ).whatIf === "right";
    const range = sliderRange(shown.domain);
    const breakEven = side === 0 ? shown.breakEvens.up : shown.breakEvens.down;
    slider = (
      <GlassSlider
        rateOwner={shown.rateOwner}
        y={y}
        x1={split ? g.cx + 2 : g.cx - w}
        x2={g.cx + w}
        valueWad={target}
        minWad={range.minWad}
        maxWad={range.maxWad}
        valueText={shown.whatIf ? whatIfValueText(target, shown.whatIf) : targetValueText(target, side, breakEven)}
        onLive={wad => targetLive.set(wad)}
        onCommit={(wad, via) => onTarget?.(wad, via)}
        onMoving={setMoving}
        toWad={yy => yToRate(g, shown.domain, yy)}
        phone={phone}
      />
    );
  }

  // ── The outcome rows (amount) ──
  const rows = shown.rows && shown.rows.length > 0 ? (phone ? compactRows(shown.rows) : shown.rows) : null;
  const rowsEl = rows ? (
    <OutcomeRows
      rateOwner={shown.rateOwner}
      rows={rows}
      selected="whatIf"
      onPick={wad => {
        targetLive.set(wad);
        onTarget?.(wad, "row");
      }}
      layout={{ x: g.rowX, ys: rowLayout(g, rows.length), width: Math.max(0, g.W - g.rowX) }}
      compact={phone}
      barMax={g.rowBarMax}
    />
  ) : null;

  // ── The zones as taps (G7): pointer twins of the side rows, out of the tab order ──
  const bands = shown.zones?.tappable && onPickSide ? zoneBands(shown, g) : null;
  const zones =
    bands && onPickSide ? (
      <>
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          className="tg-zone-tap"
          data-zone="up"
          style={{
            left: g.cx - bands.wU,
            top: g.neck,
            width: 2 * bands.wU,
            height: Math.max(0, bands.yU - g.neck),
            clipPath: "polygon(50% 0, 100% 100%, 0 100%)",
          }}
          onClick={() => onPickSide(0)}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          className="tg-zone-tap"
          data-zone="down"
          style={{
            left: g.cx - g.hw,
            top: bands.yD,
            width: 2 * g.hw,
            height: Math.max(0, g.floor - bands.yD),
            clipPath: `polygon(${(((g.hw - bands.wD) / (2 * g.hw)) * 100).toFixed(2)}% 0, ${(((g.hw + bands.wD) / (2 * g.hw)) * 100).toFixed(2)}% 0, 100% 100%, 0 100%)`,
          }}
          onClick={() => onPickSide(1)}
        />
      </>
    ) : null;

  const stage = (
    <div ref={ref} className="tg-stage" style={size === "stamp" || size === "intro" ? undefined : { height: g.H }}>
      <Hourglass
        model={shown}
        size={size}
        width={width}
        playedLocks={playedLocks}
        reduceMotion={reduceMotion}
        gripped={sliding}
      />
      {zones}
      {slider}
      {rowsEl}
    </div>
  );

  // ── Header ──
  const meta = phone ? compactMeta(shown.meta, shown.rateVenue) : shown.meta;
  const header = (
    <div className="tg-card__top">
      <span className="tg-meta">{meta}</span>
      {phone && step === "intro" ? (
        <AmberKey short rateOwner={shown.rateOwner} />
      ) : (
        <span className="tg-chip-stack">
          {prevChip && <Chip chip={prevChip} fade="out" />}
          <Chip chip={shown.chip} fade={prevChip ? "in" : undefined} />
        </span>
      )}
    </div>
  );

  // ── Foot (desktop): the caption with its key, or the review's quote line ──
  let foot: ReactNode = null;
  if (!phone) {
    if (step === "review" || step === "opening") {
      foot = (
        <div className="tg-card__foot">
          <span className="tg-meta">{shown.caption ?? ""}</span>
          <span className="tg-meta">Other side · Kairos pool</span>
        </div>
      );
    } else if (shown.caption || step === "locked") {
      const serif = step === "intro" || step === "locked";
      // The amber key only where nothing else names amber: the term's line is labelled with the rate,
      // and the amount's rows name today's rate (review r7).
      const key = step !== "term" && step !== "amount";
      foot = (
        <div className="tg-card__cap">
          {shown.caption && (
            <p className={serif ? "tg-cap tg-cap--serif" : "tg-cap"}>
              <Caption caption={shown.caption} />
            </p>
          )}
          {step === "locked" ? (
            <span className="tg-key tg-key--stack">
              Amber is {shown.rateOwner}&apos;s rate
              {shown.term?.endsText && (
                <>
                  <br />
                  Settles {shown.term.endsText}
                </>
              )}
              <br />
              Other side · Kairos pool
            </span>
          ) : key ? (
            <AmberKey rateOwner={shown.rateOwner} />
          ) : null}
        </div>
      );
    }
  }

  return (
    <div
      className="card tg-card"
      data-glass-card=""
      data-slot={slot}
      data-size={size}
      data-step={step}
      data-tone={shown.side === 1 ? "down" : shown.side === 0 ? "up" : undefined}
      data-moving={moving || undefined}
    >
      {header}
      {phone && step === "intro" ? (
        <div className="tg-card__intro">
          {stage}
          {children}
        </div>
      ) : (
        stage
      )}
      {foot}
      {!(phone && step === "intro") && children}
    </div>
  );
};
