"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useLiveTarget } from "~~/components/trade/glass/GlassCard";
import { retargetModel, sliderRange, whatIfValueText } from "~~/components/trade/glass/glassMath";
import type { GlassModel, WhatIfResult } from "~~/components/trade/glass/types";
import { LEVEL_STEP_WAD, ceilTo, floorTo } from "~~/components/trade/levelMath";
import { type LiveValue, useLiveValue } from "~~/components/trade/liveValue";
import { formatRatePct } from "~~/utils/trade/payoff";

/** How long the value stays in Space Mono after the last change (§3.9: 120 ms after release, then the serif). */
const MOVING_TAIL_MS = 120;
/** A held − or +: the first repeat after this long, then one step every `HOLD_EVERY_MS` (§10.3). */
const HOLD_DELAY_MS = 420;
const HOLD_EVERY_MS = 70;

export type WhatIfProps = {
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
  /**
   * The flow's glass model on the Amount step (TradeFlow's, null before it is built): the what-if it shows (the user's,
   * or the default), the slider's range and the result at that value (glassMath.whatIfResult).
   */
  model: GlassModel | null;
  /** The what-if while it moves (TradeFlow's `targetLive`), shared with the glass: the violet line follows −/+. */
  live: LiveValue<bigint | null>;
  /** Commits a value set with − or + (TradeFlow's `commitTarget`, "Get Started What If Set" via `panel`). */
  onCommit: (wad: bigint, via: "panel") => void;
};

/** The sentence's tone: a gain teal, a loss in ink (the worked example's `data-tone`). */
const toneOf = (r: WhatIfResult) =>
  r.kind === "gain" || r.kind === "capped" ? "gain" : r.kind === "even" ? "even" : "loss";

/**
 * The value: Space Mono in violet while it moves (a held −/+, a drag, a key, a row), the serif at rest (the old step
 * 4 panel's value, moved here). A change counts as moving for 120 ms, or until the pointer that made it is released.
 */
const WhatIfValue = ({
  value,
  live,
  held,
}: {
  value: bigint | null;
  live: LiveValue<bigint | null>;
  held: boolean;
}) => {
  // Only the shared live value moving counts: a new default (a quote landing) is not a move.
  const raw = useLiveValue(live);
  const [moving, setMoving] = useState(false);
  const [rest, setRest] = useState(0);
  const tail = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pointerDown = useRef(false);
  const last = useRef(raw);
  const settle = () => {
    clearTimeout(tail.current);
    tail.current = setTimeout(() => {
      setMoving(false);
      setRest(r => r + 1);
    }, MOVING_TAIL_MS);
  };
  useEffect(() => {
    if (raw === last.current) return;
    last.current = raw;
    setMoving(true);
    clearTimeout(tail.current);
    if (!pointerDown.current) settle();
  }, [raw]);
  useEffect(() => {
    if (held) {
      clearTimeout(tail.current);
      setMoving(true);
    }
  }, [held]);
  useEffect(() => {
    const down = () => (pointerDown.current = true);
    const up = () => {
      pointerDown.current = false;
      settle();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      clearTimeout(tail.current);
    };
  }, []);

  if (value === null) return <span className="ts-whatif__wait skeleton" aria-hidden="true" />;
  const text = formatRatePct(value, "floor");
  return moving || held ? (
    <span className="ts-whatif__v ts-whatif__v--live">{text}</span>
  ) : (
    // Re-keyed after each move, so the serif fades back in (120 ms) as a whole string; it never rolls.
    <span key={rest} className={`ts-whatif__v ${rest > 0 ? "ts-whatif__v--back" : ""}`}>
      {text}
    </span>
  );
};

/**
 * − or +: a tap (or Enter/Space) moves 0.05 and commits; a held press repeats every 70 ms and commits on release. At the
 * end of the range it stays focusable (`aria-disabled`, never `disabled`): a focused button that turns disabled drops
 * focus to the page, where the flow's Enter shortcut would press "Continue to review" (review r7). A press the browser
 * takes for a scroll (`pointercancel`, or a touch that slides off) puts the value back and commits nothing, as the
 * glass slider does.
 */
const StepButton = ({
  dir,
  atEnd,
  onStep,
  onHold,
  onRelease,
  onCancel,
}: {
  dir: 1 | -1;
  /** At this end of the range: shown dimmed, and a press does nothing. */
  atEnd: boolean;
  /** One step; returns false at the end of the range. */
  onStep: (dir: 1 | -1) => boolean;
  onHold: (held: boolean) => void;
  /** Commit what the press moved to. */
  onRelease: () => void;
  /** Put back what the press moved, without committing. */
  onCancel: () => void;
}) => {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pressing = useRef(false);
  const stop = (commit: boolean) => {
    clearTimeout(timer.current);
    if (!pressing.current) return;
    pressing.current = false;
    onHold(false);
    if (commit) onRelease();
    else onCancel();
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const repeat = () => {
    timer.current = setTimeout(() => {
      if (onStep(dir)) repeat();
    }, HOLD_EVERY_MS);
  };
  return (
    <button
      type="button"
      className="ts-whatif__step"
      aria-label={dir === 1 ? "Raise the what-if average by 0.05 points" : "Lower the what-if average by 0.05 points"}
      aria-disabled={atEnd || undefined}
      onPointerDown={e => {
        if (e.button !== 0 || atEnd) return;
        pressing.current = true;
        onHold(true);
        onStep(dir);
        clearTimeout(timer.current);
        timer.current = setTimeout(repeat, HOLD_DELAY_MS - HOLD_EVERY_MS);
      }}
      onPointerUp={() => stop(true)}
      // A mouse that slides off commits what it held; a touch that slides off has turned into a scroll.
      onPointerLeave={e => stop(e.pointerType !== "touch")}
      onPointerCancel={() => stop(false)}
      onClick={e => {
        // A pointer press already stepped and committed; this is the keyboard's Enter or Space (the flow's Enter
        // shortcut skips buttons, so Enter presses this one). At the end of the range onStep moves nothing.
        if (e.detail !== 0) return;
        if (onStep(dir)) onRelease();
      }}
      onContextMenu={e => e.preventDefault()}
    >
      <span aria-hidden="true">{dir === 1 ? "+" : "−"}</span>
    </button>
  );
};

/**
 * The Amount step's optional what-if calculator (§10.3), worded as a question: "What if Aave averages [−] 6.10% [+]?"
 * and the answer beside it ("You'd make about +$19."). It drives the glass's violet line and the line drives it: one
 * shared LiveValue (TradeFlow's `targetLive`) feeds both, so −/+ moves the line and a drag moves this value as it goes.
 * It never goes on-chain and is never shown on the review or the success; it is never called a target, a limit, a
 * stop or a trigger.
 *
 * The value is the glass's own (model.targetWad: the user's, else today's rate on the grid, levelMath.todayTarget),
 * inside the glass slider's range (sliderRange), so the line never leaves the glass. A tap on − or + commits at once;
 * a held press repeats every 70 ms after 420 ms and commits on release; a press the browser takes for a scroll is put
 * back. The default is never written to the flow until the user moves it. The answer is payoffAtAverage's at the shown
 * value, rounded against the user (the printed walls decide all lost and capped, glassMath.whatIfResult); a skeleton
 * while the order is quoted. One quiet line says it is only a calculator (review r7: styled like an input, and missing
 * from the review, it read as a setting). Screen readers hear the average with its answer once it is committed, not
 * while it moves.
 */
export const WhatIf = ({ rateOwner, model, live, onCommit }: WhatIfProps) => {
  const questionId = useId();
  const noteId = useId();
  const committed = model?.targetWad ?? null;
  const moving = useLiveTarget(live, committed);
  const value = moving ?? committed;
  const shown = useMemo(() => (model && moving !== null ? retargetModel(model, moving) : model), [model, moving]);
  const result = shown?.whatIf ?? null;
  const settled = model?.whatIf ?? null;

  const range = model ? sliderRange(model.domain) : null;
  const moved = useRef<bigint | null>(null);
  // The shared live value before this press moved it, to put back if the press is cancelled.
  const before = useRef<bigint | null>(null);
  const [held, setHeld] = useState(false);

  /** One 0.05 step from where the value is (this press's last step, else the committed one), inside the range. */
  const onStep = (dir: 1 | -1) => {
    const from = moved.current ?? committed;
    if (from === null || !range) return false;
    let next =
      dir === 1 ? floorTo(from, LEVEL_STEP_WAD) + LEVEL_STEP_WAD : ceilTo(from, LEVEL_STEP_WAD) - LEVEL_STEP_WAD;
    if (next > range.maxWad) next = range.maxWad;
    if (next < range.minWad) next = range.minWad;
    // At a wall (which need not sit on the grid) a step never moves the other way.
    if (dir === 1 ? next <= from : next >= from) return false;
    if (moved.current === null) before.current = live.get();
    moved.current = next;
    live.set(next);
    return true;
  };
  const onRelease = () => {
    const next = moved.current;
    moved.current = null;
    if (next !== null && next !== committed) onCommit(next, "panel");
  };
  const onCancel = () => {
    if (moved.current === null) return;
    moved.current = null;
    live.set(before.current);
  };

  // From the committed value: a held press that reaches a wall stays pressable under the finger until it commits.
  const atLow = committed === null || !range || committed <= range.minWad;
  const atHigh = committed === null || !range || committed >= range.maxWad;
  const tone = result ? toneOf(result) : undefined;

  return (
    <div className="ts-whatif" role="group" aria-labelledby={questionId} aria-describedby={noteId}>
      <span className="ts-whatif__q" id={questionId}>
        What if {rateOwner} averages
      </span>
      <span className="ts-whatif__ctl">
        <StepButton dir={-1} atEnd={atLow} onStep={onStep} onHold={setHeld} onRelease={onRelease} onCancel={onCancel} />
        <span className="ts-whatif__cell">
          <WhatIfValue value={value} live={live} held={held} />
        </span>
        <StepButton dir={1} atEnd={atHigh} onStep={onStep} onHold={setHeld} onRelease={onRelease} onCancel={onCancel} />
        <span className="ts-whatif__qm" aria-hidden="true">
          ?
        </span>
      </span>
      <p className="ts-whatif__result" aria-live="polite" aria-atomic="true">
        {/* What moves is seen, not heard; the committed answer is what a screen reader hears. */}
        <span aria-hidden="true">
          {result ? (
            <>
              {result.lead}
              {result.figure && <b data-tone={tone}>{result.figure}</b>}
              {result.tail}
            </>
          ) : (
            <span className="ts-whatif__wait ts-whatif__wait--result skeleton" />
          )}
        </span>
        {/* The average with its answer ("6.15%, you'd make about +$20"), so a press is heard with what it moved to. */}
        <span className="sr-only">{committed !== null && settled ? whatIfValueText(committed, settled) : ""}</span>
      </p>
      <p className="ts-whatif__note" id={noteId}>
        Just a calculator. It doesn&apos;t change your trade.
      </p>
    </div>
  );
};
