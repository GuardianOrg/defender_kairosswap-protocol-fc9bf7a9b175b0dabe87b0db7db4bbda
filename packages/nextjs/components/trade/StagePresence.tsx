"use client";

import { type ReactNode, createContext, useContext } from "react";
import { type Transition, useIsPresent } from "motion/react";

/** Whether the screen around a component is the current one (true outside any cross-fade). */
const StageContext = createContext(true);

/**
 * True while the nearest cross-fade screen, and every screen around it, is the current one: false as soon as any of
 * them starts to fade out. A screen nested in another (the order's amount step inside the flow's "order" screen) is
 * leaving when either is.
 */
export const useStagePresent = () => useContext(StageContext);

/**
 * One screen of a step change (the flow's steps, the order's amount, review and success). While it fades out it is
 * inert and hidden from assistive tech, so only the incoming screen takes clicks, focus and the Enter shortcut, and it
 * lets go of the flow's action bar (FlowBar's useFlowBar).
 */
export const StagePresence = ({ children }: { children: ReactNode }) => {
  const outer = useContext(StageContext);
  const present = useIsPresent() && outer;
  return (
    <StageContext.Provider value={present}>
      <div
        data-stage={present ? "current" : "leaving"}
        aria-hidden={present ? undefined : true}
        inert={!present}
        className="flex min-w-0 flex-1 flex-col"
      >
        {children}
      </div>
    </StageContext.Provider>
  );
};

/** The scene's easing (`--ts-ease` in styles/trade.css), for motion's JS transitions. */
export const TS_EASE = [0.16, 1, 0.3, 1] as const;

/**
 * How a screen arrives (§3.9): `forward` rises 16px, `back` descends 16px (Back reverses the rise), `fade` is a plain
 * crossfade (review → success, which must not move).
 */
export type StageMove = "forward" | "back" | "fade";

/** The step change's timings (§3.9): the outgoing screen fades in 160ms; the incoming one rises over 420ms. */
export const STAGE_TIMING = {
  rise: 0.42,
  risePx: 16,
  exit: 0.16,
  fade: 0.15,
  /** The gap between the parts of an arriving screen: eyebrow → h1 → sub → controls. */
  stagger: 0.04,
} as const;

export type StageMotion = {
  initial: { opacity: number; y: number };
  animate: { opacity: number; y: number; transition: Transition };
  exit: { opacity: number; transition: Transition };
};

/**
 * Motion props for one screen of a step change, spread on the `motion.div` keyed by step inside an AnimatePresence:
 * the incoming screen rises 16px over 420ms (or descends, going back), the outgoing one only fades, in 160ms. Under
 * reduced motion, and for `fade`, both are 150ms crossfades. `delay` holds the screen back while the parts above it
 * arrive: a step's controls come after its eyebrow, h1 and sub (3 × 40ms), which QuestionHeader staggers itself.
 * Nothing here blurs or scales, so no figure inside ever blurs mid-change.
 */
export const stageMotion = (move: StageMove, reduce: boolean | null, delay = 3 * STAGE_TIMING.stagger): StageMotion => {
  // The settled state is the same either way: reduced motion is unknown on the server.
  if (reduce || move === "fade") {
    const t = { duration: STAGE_TIMING.fade, ease: TS_EASE };
    return {
      initial: { opacity: 0, y: 0 },
      animate: { opacity: 1, y: 0, transition: t },
      exit: { opacity: 0, transition: t },
    };
  }
  return {
    initial: { opacity: 0, y: move === "back" ? -STAGE_TIMING.risePx : STAGE_TIMING.risePx },
    animate: { opacity: 1, y: 0, transition: { duration: STAGE_TIMING.rise, ease: TS_EASE, delay } },
    exit: { opacity: 0, transition: { duration: STAGE_TIMING.exit, ease: TS_EASE } },
  };
};
