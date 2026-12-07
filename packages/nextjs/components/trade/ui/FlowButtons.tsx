"use client";

import type { ReactNode, Ref } from "react";
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from "motion/react";
import { TS_EASE } from "~~/components/trade/StagePresence";

export type FlowPrimary = {
  /** The CTA names the choice: "Continue with USDC", "Continue to review"; while disabled, what is missing. */
  label: string;
  onClick?: () => void;
  /** The solid disabled look. Stays focusable (aria-disabled) and keeps announcing its label. */
  disabled?: boolean;
  /** Solid busy look with DaisyUI's spinner; ignores clicks while work is in flight. */
  busy?: boolean;
  /** The plain mono hint beside the CTA, "Enter to continue" (hidden on touch screens and phones). */
  hint?: string;
  /** Anything shown after the CTA: "Step 1 of 2" on review (under it on phones), the intro's links. */
  after?: ReactNode;
};

export type FlowButtonsProps = {
  primary: FlowPrimary;
  className?: string;
  /** Extra classes for the CTA (its width is the bar's: full on phones, its label's from 761px). */
  ctaClassName?: string;
};

/** A label change crossfades in 120ms as a whole string (never a roll). */
const LABEL_FADE = 0.12;

/**
 * The CTA's label; the outgoing one of a crossfade is hidden from assistive tech, so the name is never doubled. Takes
 * the ref AnimatePresence's popLayout measures it with.
 */
const CtaLabel = ({ text, duration, ref }: { text: string; duration: number; ref?: Ref<HTMLSpanElement> }) => {
  const isPresent = useIsPresent();
  return (
    <motion.span
      ref={ref}
      className="ts-cta__label"
      aria-hidden={isPresent ? undefined : true}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration, ease: TS_EASE }}
    >
      {text}
    </motion.span>
  );
};

/**
 * The flow's CTA (§2 rows 17, 35): DaisyUI's `btn btn-primary` in Aurora (mint gradient, dark ink, radius 14) that
 * names the choice, with a plain mono "Enter to continue" beside it. No key caps and no round back button. Disabled
 * and busy are solid (styles/trade.css), so a sticky bar never shows the page through its button. A disabled CTA uses
 * aria-disabled rather than `disabled`, so it stays focusable and screen readers still hear what is missing.
 *
 * The button keeps the `.ts-cta` class: the flow's Enter shortcut presses `.ts-flow-bar .ts-cta`, and the harness
 * selects it.
 */
export const FlowButtons = ({ primary, className = "", ctaClassName = "" }: FlowButtonsProps) => {
  const reduce = useReducedMotion();
  const inert = Boolean(primary.disabled || primary.busy);
  const { hint } = primary;
  return (
    <div className={`ts-cta-row ${className}`}>
      <button
        type="button"
        className={`btn btn-primary ts-cta ${ctaClassName}`}
        aria-disabled={primary.disabled || undefined}
        aria-busy={primary.busy || undefined}
        onClick={inert ? undefined : primary.onClick}
      >
        {primary.busy && <span className="loading loading-spinner loading-sm" aria-hidden="true" />}
        <AnimatePresence initial={false} mode="popLayout">
          <CtaLabel key={primary.label} text={primary.label} duration={reduce ? 0 : LABEL_FADE} />
        </AnimatePresence>
      </button>
      {primary.after !== undefined && primary.after !== null && primary.after !== false && (
        // A plain string is a caption ("Step 1 of 2": mono caps, under the CTA on phones); anything else is laid out
        // by its owner (the intro's links).
        <div className="ts-cta-row__after">
          {typeof primary.after === "string" ? (
            <span className="ts-cta-row__caption">{primary.after}</span>
          ) : (
            primary.after
          )}
        </div>
      )}
      {hint && !inert && (
        <span className="ts-hint" aria-hidden="true">
          {hint}
        </span>
      )}
    </div>
  );
};
