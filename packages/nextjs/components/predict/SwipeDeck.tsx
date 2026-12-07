"use client";

import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { type PanInfo, animate, motion, useInView, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/20/solid";
import { useMediaQuery } from "~~/components/trade/ui/hooks";

/**
 * Phones, below Tailwind's md: where /predict's cards stack to swipe through (the grid is one column anyway), and where
 * the homepage's stack, solid there, shows the card beneath peeking out.
 */
export const SWIPE_DECK_QUERY = "(max-width: 767px)";

/** A screen a finger drives (phones, tablets), which can swipe the stack; a mouse or trackpad uses the arrows. */
const SWIPE_QUERY = "(pointer: coarse)";

/** How far (px) or how fast (px/s) a drag must go to bring up the next card; anything less springs back. */
const SWIPE_DISTANCE = 80;
const SWIPE_VELOCITY = 400;

/** The nudge: how long the stack sits in view before the top card slides aside and back, and that slide (px). */
const NUDGE_DELAY_MS = 700;
const NUDGE_X = [0, -48, -48, 0];

type Role = "active" | "under" | "exiting" | "rest";

/**
 * A stack of cards to swipe through: on a touch screen the top card follows the finger, and a swipe past SWIPE_DISTANCE
 * flings it off that side and brings up the one beneath, round and round with no end (left for the next, right for the
 * previous). Taps inside the top card still work, so its buttons open a trade; a tap that ends a drag is swallowed. The
 * arrows and dots below do the same for a mouse, a keyboard or a screen reader, and so do the arrow keys. A touch
 * screen is told to swipe instead of shown the arrows (a screen reader still has them), and its top card slides aside
 * and back once when the stack first comes into view, showing that it moves.
 *
 * With `deck` off the same items render as a plain grid (`gridClassName`). Both layouts keep each item in the same
 * place in the tree, so switching between them (a phone rotating past the breakpoint) never remounts a card or reloads
 * its data. Every card stays mounted while it sits in the stack, for the same reason: only the top one is interactive.
 */
export const SwipeDeck = <T,>({
  items,
  keyOf,
  render,
  deck,
  peek = true,
  start = 0,
  gridClassName,
  label,
}: {
  items: readonly T[];
  keyOf: (item: T) => string;
  render: (item: T) => ReactNode;
  /** Stack the cards to swipe through (phones); off, they render in `gridClassName`. */
  deck: boolean;
  /**
   * Show the card beneath peeking out under the top one. Off, it stays hidden until it rises into place, for a card
   * that is see-through (glass), which would show the one beneath through it.
   */
  peek?: boolean;
  /** The item the stack opens on. */
  start?: number;
  gridClassName?: string;
  /** What the stack holds, for screen readers ("Markets"). */
  label: string;
}) => {
  const n = items.length;
  const wrap = (i: number) => ((i % n) + n) % n;
  const [index, setIndex] = useState(() => (n > 0 ? wrap(start) : 0));
  // A new `start` (the homepage's pick, known only once its books have quoted) moves the stack there.
  const [startedAt, setStartedAt] = useState(start);
  if (start !== startedAt) {
    setStartedAt(start);
    setIndex(start);
  }
  // The card flying off, and which way; and which neighbour waits beneath (the next until a drag heads right).
  const [exiting, setExiting] = useState<{ key: string; dir: 1 | -1 }>();
  const [underDir, setUnderDir] = useState<1 | -1>(1);
  const stacked = deck && n > 1;
  const active = wrap(index);
  const canSwipe = useMediaQuery(SWIPE_QUERY);
  const reduce = useReducedMotion();

  // The nudge: the card it moves, once the stack has sat in view for a moment. It runs once, and never after the
  // visitor has moved or touched the stack.
  const region = useRef<HTMLDivElement>(null);
  const inView = useInView(region, { amount: 0.6 });
  const [nudgeKey, setNudgeKey] = useState<string>();
  const nudged = useRef(false);
  const topKey = n > 0 ? keyOf(items[active]) : undefined;
  useEffect(() => {
    if (!stacked || !canSwipe || reduce || !inView || nudged.current) return;
    const timer = setTimeout(() => {
      if (nudged.current) return;
      nudged.current = true;
      setNudgeKey(topKey);
    }, NUDGE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [stacked, canSwipe, reduce, inView, topKey]);
  // A touch lets a running nudge finish (a drag takes the card from it), so a tap never leaves the card part way aside.
  const skipNudge = () => {
    nudged.current = true;
  };

  const go = (dir: 1 | -1) => {
    if (n < 2) return;
    skipNudge();
    setNudgeKey(undefined);
    // Swiping left (dir 1) sends the card off to the left and brings up the next one.
    setExiting({ key: keyOf(items[active]), dir: dir === 1 ? -1 : 1 });
    setUnderDir(dir);
    setIndex(active + dir);
  };

  const roleOf = (i: number): Role => {
    if (i === active) return "active";
    if (exiting?.key === keyOf(items[i])) return "exiting";
    return i === wrap(active + underDir) ? "under" : "rest";
  };

  // A touch screen swipes, so its arrows are for a screen reader alone, and show only while a keyboard is on one.
  const arrowClass = `flex size-9 items-center justify-center rounded-full text-base-content/60 transition-colors hover:text-base-content focus-visible:outline-2 focus-visible:outline-primary ${canSwipe ? "sr-only focus-visible:not-sr-only" : ""}`;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // React bubbles a portaled trade modal's keys through here too: only keys from the stack itself, and not from a field.
    const target = e.target as HTMLElement;
    if (!stacked || !e.currentTarget.contains(target) || target.closest("input, textarea, select")) return;
    if (e.key === "ArrowRight") go(1);
    else if (e.key === "ArrowLeft") go(-1);
    else return;
    e.preventDefault();
  };

  return (
    <div
      ref={region}
      role={stacked ? "region" : undefined}
      aria-roledescription={stacked ? "carousel" : undefined}
      aria-label={stacked ? label : undefined}
      onKeyDown={onKeyDown}
      onPointerDown={skipNudge}
      className="w-full"
    >
      <div className={stacked ? (peek ? "grid pb-5" : "grid") : gridClassName}>
        {items.map((item, i) => (
          <DeckCard
            key={keyOf(item)}
            role={stacked ? roleOf(i) : undefined}
            peek={peek}
            swipe={canSwipe}
            nudge={i === active && keyOf(item) === nudgeKey}
            exitDir={exiting?.dir ?? -1}
            onSwipe={go}
            onDragToward={setUnderDir}
            onExited={() => setExiting(e => (e?.key === keyOf(item) ? undefined : e))}
            slideLabel={`${i + 1} of ${n}`}
          >
            {render(item)}
          </DeckCard>
        ))}
      </div>

      {stacked && (
        <div className="mt-1 flex items-center justify-center gap-3">
          <button type="button" onClick={() => go(-1)} aria-label="Previous market" className={arrowClass}>
            <ChevronLeftIcon className="size-5" aria-hidden="true" />
          </button>
          <div className="flex items-center gap-1.5" aria-hidden="true">
            {items.map((item, i) => (
              <span
                key={keyOf(item)}
                className={`h-1.5 rounded-full transition-all ${i === active ? "w-4 bg-primary" : "w-1.5 bg-base-content/25"}`}
              />
            ))}
          </div>
          <button type="button" onClick={() => go(1)} aria-label="Next market" className={arrowClass}>
            <ChevronRightIcon className="size-5" aria-hidden="true" />
          </button>
        </div>
      )}
      {stacked && (
        <p className="mt-1 text-center text-[11px] text-base-content/50" aria-live="polite">
          <span className="sr-only">
            Market {active + 1} of {n}.{" "}
          </span>
          {canSwipe && "Swipe for more markets"}
        </p>
      )}
    </div>
  );
};

/**
 * One card in the stack. Without a `role` it is a plain grid item. The motion element is the same in both layouts, so
 * the card inside keeps its state when the layout changes.
 */
const DeckCard = ({
  role,
  peek,
  swipe,
  nudge,
  exitDir,
  onSwipe,
  onDragToward,
  onExited,
  slideLabel,
  children,
}: {
  role?: Role;
  peek: boolean;
  /** Follow a finger (a touch screen). A mouse uses the arrows, so its clicks are never taken for drags. */
  swipe: boolean;
  /** Slide aside and back once, to show the card can be swiped. */
  nudge: boolean;
  exitDir: 1 | -1;
  onSwipe: (dir: 1 | -1) => void;
  onDragToward: (dir: 1 | -1) => void;
  onExited: () => void;
  slideLabel: string;
  children: ReactNode;
}) => {
  const reduce = useReducedMotion();
  const x = useMotionValue(0);
  // A slight tilt as the card leaves the finger, like a card off the top of a deck.
  const rotate = useTransform(x, [-240, 240], reduce ? [0, 0] : [-8, 8]);
  // A drag ends in a click on whatever is under the finger; that click is the drag's, not a tap.
  const dragged = useRef(false);

  useEffect(() => {
    if (!nudge) return;
    // Left, toward the next card, which shows beneath as the top one moves aside. A drag takes the card over at once.
    const slide = animate(x, NUDGE_X, { duration: 1.1, times: [0, 0.3, 0.45, 1], ease: "easeInOut" });
    return () => slide.stop();
  }, [nudge, x]);

  if (!role) return <motion.div className="min-w-0">{children}</motion.div>;

  const isActive = role === "active";
  const fast = reduce ? { duration: 0 } : { type: "spring" as const, stiffness: 320, damping: 32 };
  const target = {
    active: { x: 0, scale: 1, y: 0, opacity: 1, transition: fast },
    // x snaps: with two cards, the one that just flew off comes straight back beneath, still invisible.
    under: { x: 0, scale: 0.94, y: 26, opacity: peek ? 0.85 : 0, transition: { ...fast, x: { duration: 0 } } },
    exiting: {
      x: `${exitDir * 130}%`,
      scale: 1,
      y: 0,
      opacity: 0,
      transition: reduce ? { duration: 0 } : { duration: 0.28, ease: "easeIn" as const },
    },
    rest: { x: 0, scale: 0.9, y: 26, opacity: 0, transition: { duration: 0 } },
  }[role];
  // A card out of sight is hidden outright as well as faded out. The fade lands a frame or two after the role does,
  // so a card joining the stack, or the peek turning off, would otherwise show at full strength through a glass card.
  const shown = isActive || role === "exiting" || (role === "under" && peek);

  const onDragEnd = (_: unknown, info: PanInfo) => {
    const { offset, velocity } = info;
    if (offset.x < -SWIPE_DISTANCE || velocity.x < -SWIPE_VELOCITY) onSwipe(1);
    else if (offset.x > SWIPE_DISTANCE || velocity.x > SWIPE_VELOCITY) onSwipe(-1);
  };

  return (
    <motion.div
      role="group"
      aria-roledescription="slide"
      aria-label={slideLabel}
      aria-hidden={!isActive}
      inert={!isActive}
      className={`min-w-0 [grid-area:1/1] ${shown ? "" : "invisible"}`}
      style={{
        x,
        rotate,
        zIndex: { exiting: 3, active: 2, under: 1, rest: 0 }[role],
        touchAction: "pan-y",
        pointerEvents: isActive ? "auto" : "none",
      }}
      animate={target}
      drag={isActive && swipe ? "x" : false}
      dragConstraints={{ left: 0, right: 0 }}
      // Back in place after a tap too: a touch stops a running nudge, and motion only brings the card back with this.
      dragSnapToOrigin
      dragElastic={0.9}
      onDragStart={() => {
        dragged.current = true;
      }}
      onDrag={(_, info) => {
        if (Math.abs(info.offset.x) > 8) onDragToward(info.offset.x < 0 ? 1 : -1);
      }}
      onDragEnd={onDragEnd}
      onClickCapture={e => {
        if (!dragged.current) return;
        dragged.current = false;
        e.stopPropagation();
        e.preventDefault();
      }}
      onPointerDown={() => {
        dragged.current = false;
      }}
      onAnimationComplete={() => {
        if (role === "exiting") onExited();
      }}
    >
      {children}
    </motion.div>
  );
};
