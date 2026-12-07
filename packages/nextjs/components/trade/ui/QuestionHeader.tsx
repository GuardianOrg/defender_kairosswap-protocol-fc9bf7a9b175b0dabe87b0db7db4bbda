"use client";

import type { ReactNode } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { STAGE_TIMING, type StageMove, TS_EASE } from "~~/components/trade/StagePresence";

/** The mono line over the question: "2 OF 6 · SIDE", with "← Back" (or "← Intro") on the right. */
export type QuestionEyebrow = {
  /** 1-based step number, with `total`: "2 OF 6". A step's eyebrow gives way to the phone rail, which says the same. */
  index?: number;
  total?: number;
  /** "Side" (or a whole line without an index: "Get started · about 3 minutes"). */
  label: string;
  /** The word only ("Back", "Intro"): the arrow is drawn. Disabled while a transaction is pending. */
  back?: { label: string; onClick?: () => void; disabled?: boolean };
  /** Anything else on the line's right ("Copy ID", "View transaction ↗"). */
  aside?: ReactNode;
};

export type QuestionHeaderProps = {
  /** The question up to its accent phrase: "Pay or". */
  title: ReactNode;
  /** The eyebrow over the question. */
  eyebrow?: QuestionEyebrow;
  /** The question's italic gradient phrase, after `title`: "receive fixed?". Words only, never a figure. */
  accent?: ReactNode;
  /** The plain-words line under it. Figures inside it update in place. */
  subtitle?: ReactNode;
  /**
   * What identifies the step. A change swaps the header (the old one fades, the new one rises); anything else (a live
   * figure in the subtitle) updates in place. Defaults to the title when it is a string.
   */
  stepKey?: string | number;
  /** How the new header arrives on a step change: rising (`forward`), descending (`back`) or a crossfade (`fade`). */
  move?: StageMove;
  /** `hero`: the intro's larger headline (72px, 46px on phones). */
  size?: "step" | "hero";
  /** Heading level: the page's single h1 by default. */
  as?: "h1" | "h2";
  /** The heading's id, for a focus target ("trade-ticket-title"); it also makes the heading focusable from script. */
  headingId?: string;
  className?: string;
};

const present = (node: ReactNode) => node !== undefined && node !== null && node !== false;

/**
 * One part of the arriving header (eyebrow, h1, sub), `i` steps of 40ms after the first. The settled state is the same
 * either way (reduced motion is unknown on the server, and the first header is rendered there settled).
 */
const arrive = (move: StageMove, reduce: boolean | null, i: number) => {
  const still = reduce || move === "fade";
  return {
    initial: { opacity: 0, y: still ? 0 : move === "back" ? -STAGE_TIMING.risePx : STAGE_TIMING.risePx },
    animate: {
      opacity: 1,
      y: 0,
      transition: still
        ? { duration: STAGE_TIMING.fade, ease: TS_EASE }
        : { duration: STAGE_TIMING.rise, ease: TS_EASE, delay: i * STAGE_TIMING.stagger },
    },
  };
};

/** The eyebrow line's content: the label, then the aside and "← Back" on the right. */
const EyebrowContent = ({ eyebrow }: { eyebrow: QuestionEyebrow }) => {
  const { index, total, label, back, aside } = eyebrow;
  return (
    <>
      <span>{index !== undefined ? `${index}${total !== undefined ? ` of ${total}` : ""} · ${label}` : label}</span>
      {(present(aside) || back) && (
        <span className="ts-eyebrow__aside">
          {aside}
          {back && (
            <button type="button" className="ts-back-link" onClick={back.onClick} disabled={back.disabled}>
              <span aria-hidden="true">←</span>
              {back.label}
            </button>
          )}
        </span>
      )}
    </>
  );
};

/**
 * One copy of the header. While it fades out it is hidden from assistive tech and gives up the heading's id, so a
 * focus target is never doubled during the swap.
 *
 * The first copy on screen just appears: QuestionHeader's AnimatePresence has `initial={false}`, which reaches every
 * motion element inside it. Later copies rise into place and the accent phrase rolls up in its clipped cell (the
 * hero's FlipLine motion, 500ms; down when going back). Words only roll: no figure ever does.
 */
const Copy = ({
  title,
  eyebrow,
  accent,
  subtitle,
  as,
  size,
  headingId,
  move,
}: Omit<QuestionHeaderProps, "stepKey" | "className" | "move"> & { move: StageMove }) => {
  const isPresent = useIsPresent();
  const reduce = useReducedMotion();
  const still = reduce || move === "fade";
  const Heading = as === "h2" ? motion.h2 : motion.h1;
  return (
    <motion.div
      aria-hidden={isPresent ? undefined : true}
      exit={{ opacity: 0, transition: { duration: still ? STAGE_TIMING.fade : STAGE_TIMING.exit, ease: TS_EASE } }}
    >
      {eyebrow && (
        // A step's eyebrow (`--step`, it numbers the step) gives way to the phone rail, which says the same.
        <motion.div
          className={`ts-eyebrow ${eyebrow.index !== undefined ? "ts-eyebrow--step" : ""}`}
          {...arrive(move, reduce, 0)}
        >
          <EyebrowContent eyebrow={eyebrow} />
        </motion.div>
      )}
      <Heading
        id={isPresent ? headingId : undefined}
        tabIndex={headingId ? -1 : undefined}
        className={`ts-question ${size === "hero" ? "ts-question--hero" : ""}`}
        {...arrive(move, reduce, 1)}
      >
        {title}
        {present(accent) && (
          <>
            {" "}
            <span className="ts-accent-cell">
              <motion.span
                className="ts-accent"
                initial={{ opacity: 0, y: still ? 0 : move === "back" ? "-0.6em" : "0.6em" }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: still ? STAGE_TIMING.fade : 0.5, ease: TS_EASE, delay: STAGE_TIMING.stagger }}
              >
                {accent}
              </motion.span>
            </span>
          </>
        )}
      </Heading>
      {present(subtitle) && (
        <motion.p className="ts-subtitle" {...arrive(move, reduce, 2)}>
          {subtitle}
        </motion.p>
      )}
    </motion.div>
  );
};

/**
 * The step's question (§3.2): a mono eyebrow ("— 2 OF 6 · SIDE" with "← Back"), the Instrument Serif h1 with one
 * italic teal-to-blue phrase, and the plain-words line under it. On a step change the old header fades out (160ms)
 * while the new one rises 16px in its place, eyebrow → h1 → sub 40ms apart. Nothing blurs or scales.
 */
export const QuestionHeader = ({
  title,
  eyebrow,
  accent,
  subtitle,
  stepKey,
  move = "forward",
  size = "step",
  as = "h1",
  headingId,
  className = "",
}: QuestionHeaderProps) => {
  const key = stepKey ?? (typeof title === "string" ? title : "q");
  return (
    // One grid cell for both copies, so the outgoing and incoming headers overlap during the swap.
    <div className={`ts-qhead ${className}`}>
      <AnimatePresence initial={false}>
        <Copy
          key={key}
          title={title}
          eyebrow={eyebrow}
          accent={accent}
          subtitle={subtitle}
          as={as}
          size={size}
          headingId={headingId}
          move={move}
        />
      </AnimatePresence>
    </div>
  );
};
