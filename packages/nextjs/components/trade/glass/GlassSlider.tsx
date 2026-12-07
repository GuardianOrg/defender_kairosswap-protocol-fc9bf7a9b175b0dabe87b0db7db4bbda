"use client";

import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { gripMetrics, snapTarget, stepTarget } from "~~/components/trade/glass/glassMath";
import { LEVEL_STEP_WAD } from "~~/components/trade/levelMath";
import { useLatest } from "~~/components/trade/ui/hooks";

export type GlassSliderProps = {
  /** Who sets the rate, as the copy names it mid-sentence (labels.rateOwnerFrom). */
  rateOwner: string;
  /** The what-if line's height on the glass and its two ends there (stage px). The grip sits just past `x2`. */
  y: number;
  x1: number;
  x2: number;
  valueWad: bigint;
  /** The walls (glassMath.sliderRange), which need not sit on the 0.05 grid; values between them move on it. */
  minWad: bigint;
  maxWad: bigint;
  stepWad?: bigint;
  /** "6.10%, you'd make about +$19" (glassMath.whatIfValueText); "6.10%, above break-even 5.57%" until quoted. */
  valueText: string;
  /** Every snap while it moves (pointer, keys, wheel): the card redraws from it; the flow does not re-render. */
  onLive: (wad: bigint) => void;
  /** Where it rests: on release, on key up, or once the wheel has been still. */
  onCommit: (wad: bigint, via: "drag" | "keys") => void;
  /** True while a pointer drags, a key repeats or the wheel turns; false 120 ms after the last change. */
  onMoving: (moving: boolean) => void;
  /** The glass's inverse scale: a stage y to a rate. */
  toWad: (y: number) => bigint;
  phone?: boolean;
};

/** PageUp and PageDown move five steps (0.25 points). */
const BIG_STEPS = 5n;
/** Mouse-wheel notches, while focused, count one step per this many pixels. */
const WHEEL_PX_PER_STEP = 40;
const WHEEL_IDLE_MS = 160;
/** How long after the last change the value counts as still moving (the calculator's mono-while-moving, §3.9). */
const MOVING_TAIL_MS = 120;
/** A finger press on the line that moves this far is a scroll, not a tap on the line. */
const TOUCH_SLOP_PX = 6;
/** The slider's invisible hit band: 44 px tall, centred on the line. */
const HIT = 44;

const KEYS = new Set(["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "PageUp", "PageDown", "Home", "End"]);

/** WAD → a plain percent number for aria-valuenow/min/max. */
const pctNumber = (wad: bigint) => Number(wad / 10n ** 12n) / 10_000;

/**
 * The what-if's violet line as a slider (§3.9, §10.3), "What if Aave averages": `role="slider"` laid over the Amount
 * glass beside (never inside) its `role="img"` art. The line runs on past the right wall to a plain grip: a violet dot
 * with a dark core and a faint halo, ringed while focused or dragging, inside a 44 px hit area. A mouse or pen drags it
 * anywhere on the line's band; a finger drags it from the grip (which takes the touch) or taps the line, and a vertical
 * swipe elsewhere on the band still scrolls the page and never moves the line: only a still tap there sets it. A drag
 * the browser cancels puts the value back where it began and commits nothing. Arrow keys move 0.05, PageUp/PageDown
 * 0.25, Home/End go to the walls, and the wheel turns it only while it has focus. It never fires analytics: the card
 * commits through TradeFlow's commitTarget.
 */
export const GlassSlider = ({
  rateOwner,
  y,
  x1,
  x2,
  valueWad,
  minWad,
  maxWad,
  stepWad = LEVEL_STEP_WAD,
  valueText,
  onLive,
  onCommit,
  onMoving,
  toWad,
  phone = false,
}: GlassSliderProps) => {
  const el = useRef<HTMLDivElement>(null);
  const latest = useLatest({ valueWad, minWad, maxWad, stepWad, onLive, onCommit, onMoving, toWad });
  // The value while it moves, ahead of the props (the parent redraws a frame later), and where this move began: the
  // card redraws from every live value, so the props cannot tell whether the move changed anything.
  const current = useRef(valueWad);
  const origin = useRef<bigint | null>(null);
  const moving = useRef(false);
  const tail = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wheelIdle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    if (!moving.current) current.current = valueWad;
  }, [valueWad]);
  useEffect(
    () => () => {
      clearTimeout(tail.current);
      clearTimeout(wheelIdle.current);
    },
    [],
  );

  const range = useCallback(() => ({ minWad: latest.current.minWad, maxWad: latest.current.maxWad }), [latest]);

  const startMoving = useCallback(() => {
    clearTimeout(tail.current);
    if (!moving.current) {
      moving.current = true;
      latest.current.onMoving(true);
    }
  }, [latest]);
  const stopMoving = useCallback(() => {
    clearTimeout(tail.current);
    tail.current = setTimeout(() => {
      moving.current = false;
      latest.current.onMoving(false);
    }, MOVING_TAIL_MS);
  }, [latest]);

  /** Moves to `wad` (snapped and clamped), telling the card when it changed. */
  const move = useCallback(
    (wad: bigint) => {
      const next = snapTarget(wad, range());
      if (next === current.current) return;
      if (origin.current === null) origin.current = current.current;
      current.current = next;
      latest.current.onLive(next);
    },
    [latest, range],
  );
  const commit = useCallback(
    (via: "drag" | "keys") => {
      const from = origin.current;
      origin.current = null;
      if (from !== null && current.current !== from) latest.current.onCommit(current.current, via);
      stopMoving();
    },
    [latest, stopMoving],
  );

  // ── Pointer ──
  const stageY = (clientY: number) => {
    const stage = el.current?.parentElement;
    return stage ? clientY - stage.getBoundingClientRect().top : clientY;
  };
  // `moved`: a finger press off the grip that went past the slop (a scroll on its way), which no longer taps.
  const press = useRef<{ id: number; y: number; drag: boolean; moved: boolean } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const onGrip = (e.target as HTMLElement).closest(".tg-slider__grip") !== null;
    const drag = e.pointerType !== "touch" || onGrip;
    press.current = { id: e.pointerId, y: e.clientY, drag, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!drag) return;
    setDragging(true);
    startMoving();
    if (!onGrip) move(latest.current.toWad(stageY(e.clientY)));
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    // A finger off the grip never drags: the band is `touch-action: pan-y`, so the page owns a vertical swipe there.
    if (!p.drag) {
      if (Math.abs(e.clientY - p.y) >= TOUCH_SLOP_PX) p.moved = true;
      return;
    }
    move(latest.current.toWad(stageY(e.clientY)));
  };
  const end = (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const p = press.current;
    if (!p || p.id !== e.pointerId) return;
    press.current = null;
    setDragging(false);
    if (!p.drag) {
      // Only a still tap on the line sets the value where it landed; a scroll (or a press the browser cancelled for
      // one) leaves it alone and records nothing.
      if (cancelled || p.moved || Math.abs(e.clientY - p.y) >= TOUCH_SLOP_PX) return;
      move(latest.current.toWad(stageY(e.clientY)));
      commit("drag");
      return;
    }
    if (cancelled) {
      // The browser took the gesture: back to where the drag began, nothing committed.
      const from = origin.current;
      origin.current = null;
      if (from !== null && from !== current.current) {
        current.current = from;
        latest.current.onLive(from);
      }
      stopMoving();
      return;
    }
    commit("drag");
  };

  // ── Keys ──
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!KEYS.has(e.key)) return;
    e.preventDefault();
    const { stepWad: step, minWad: lo, maxWad: hi } = latest.current;
    const v = current.current;
    const next =
      e.key === "ArrowUp" || e.key === "ArrowRight"
        ? stepTarget(v, 1n, step)
        : e.key === "ArrowDown" || e.key === "ArrowLeft"
          ? stepTarget(v, -1n, step)
          : e.key === "PageUp"
            ? stepTarget(v, BIG_STEPS, step)
            : e.key === "PageDown"
              ? stepTarget(v, -BIG_STEPS, step)
              : e.key === "Home"
                ? lo
                : hi;
    if (e.repeat) startMoving();
    move(next);
  };
  const onKeyUp = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (KEYS.has(e.key)) commit("keys");
  };

  // ── Wheel, only while focused (a native listener: React's is passive) ──
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      if (document.activeElement !== node) return;
      e.preventDefault();
      startMoving();
      clearTimeout(wheelIdle.current);
      wheelIdle.current = setTimeout(() => commit("drag"), WHEEL_IDLE_MS);
      acc += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      const steps = Math.trunc(acc / WHEEL_PX_PER_STEP);
      if (steps === 0) return;
      acc -= steps * WHEEL_PX_PER_STEP;
      // Wheel up raises the average.
      move(stepTarget(current.current, -BigInt(steps), latest.current.stepWad));
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => node.removeEventListener("wheel", onWheel);
  }, [commit, latest, move, startMoving]);

  const { offset, reach } = gripMetrics(phone);
  const width = Math.max(HIT, x2 - x1 + reach + 8);
  const style = {
    left: x1,
    top: y - HIT / 2,
    width,
    height: HIT,
    "--tg-grip-x": `${x2 - x1 + offset}px`,
    "--tg-ext": `${offset}px`,
    "--tg-line-end": `${x2 - x1}px`,
  } as CSSProperties;

  return (
    <div
      ref={el}
      className="tg-slider"
      role="slider"
      tabIndex={0}
      aria-label={`What if ${rateOwner} averages`}
      aria-orientation="vertical"
      aria-valuemin={pctNumber(minWad)}
      aria-valuemax={pctNumber(maxWad)}
      aria-valuenow={pctNumber(valueWad)}
      aria-valuetext={valueText}
      data-dragging={dragging || undefined}
      data-phone={phone || undefined}
      style={style}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={e => end(e, false)}
      onPointerCancel={e => end(e, true)}
      onKeyDown={onKeyDown}
      onKeyUp={onKeyUp}
      onBlur={() => {
        if (moving.current) commit("keys");
      }}
    >
      <span className="tg-slider__ext" aria-hidden="true" />
      <span className="tg-slider__grip" aria-hidden="true">
        <span className="tg-slider__dot" />
      </span>
    </div>
  );
};
