"use client";

import {
  type MutableRefObject,
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { TS_EASE, useStagePresent } from "~~/components/trade/StagePresence";
import { FlowButtons, type FlowPrimary } from "~~/components/trade/ui/FlowButtons";
import { useIsoLayoutEffect } from "~~/components/trade/ui/hooks";

/** What a step puts in the flow's action bar. */
export type FlowBarSpec = {
  primary: FlowPrimary;
};

/**
 * What the bar draws, as primitives, so a step re-rendering with the same CTA never re-renders the flow. The click
 * handler is read from the owner's latest spec when pressed.
 */
type BarView = {
  label: string;
  disabled: boolean;
  busy: boolean;
  hint: string | null;
  /** The caption under (phones) or beside the CTA. The bar takes text only; markup goes with FlowButtons directly. */
  after: string | null;
};

type Owner = { id: string; spec: MutableRefObject<FlowBarSpec> };
type Registry = {
  claim: (id: string, spec: MutableRefObject<FlowBarSpec>, view: BarView) => void;
  release: (id: string) => void;
};

const FlowBarContext = createContext<Registry | null>(null);

const sameView = (a: BarView | null, b: BarView) =>
  a !== null &&
  a.label === b.label &&
  a.disabled === b.disabled &&
  a.busy === b.busy &&
  a.hint === b.hint &&
  a.after === b.after;

const captionOf = (after: ReactNode): string | null =>
  typeof after === "string" || typeof after === "number" ? String(after) : null;

/**
 * Puts this step's CTA in the flow's one action bar while its screen is the current one, and lets go when it starts
 * to fade out (or unmounts). The incoming step claims the bar as it mounts, so the bar never blinks between steps:
 * only its label crossfades. Re-renders of the flow happen only when what the bar shows changes; the click handler is
 * read from the latest spec when pressed.
 *
 * Steps 1-5 only. Review and success never claim it: they render their own `.ts-review-bar`, so the flow's Enter
 * shortcut (which presses `.ts-flow-bar .ts-cta`) can never approve or open a position.
 */
export const useFlowBar = (spec: FlowBarSpec) => {
  const registry = useContext(FlowBarContext);
  const isPresent = useStagePresent();
  const id = useId();
  const latest = useRef(spec);
  useIsoLayoutEffect(() => {
    latest.current = spec;
  });
  const { label, disabled = false, busy = false } = spec.primary;
  const hint = spec.primary.hint ?? null;
  const after = captionOf(spec.primary.after);
  useIsoLayoutEffect(() => {
    if (!registry) return;
    if (isPresent) registry.claim(id, latest, { label, disabled, busy, hint, after });
    else registry.release(id);
  }, [registry, isPresent, id, label, disabled, busy, hint, after]);
  useEffect(() => () => registry?.release(id), [registry, id]);
};

/**
 * The flow's action bar and the registry its steps claim it through. Wrap the steps in `<FlowBarProvider>`, and render
 * `<FlowBar>` as a direct child of the column the bar should stick in, outside any step change, so it never moves
 * with the steps. Below 1024px it sticks above the tab bar on an opaque base; from 1024px it sits inline under the
 * left column (styles/trade.css).
 */
export const useFlowBarHost = () => {
  const owner = useRef<Owner | null>(null);
  const [view, setView] = useState<BarView | null>(null);
  const registry = useMemo<Registry>(
    () => ({
      claim: (id, spec, next) => {
        owner.current = { id, spec };
        setView(prev => (sameView(prev, next) ? prev : next));
      },
      release: id => {
        if (owner.current?.id !== id) return;
        owner.current = null;
        setView(null);
      },
    }),
    [],
  );
  return { registry, view, owner };
};

/** Hands the host's registry to the steps under it. */
export const FlowBarProvider = ({ registry, children }: { registry: Registry; children: ReactNode }) => (
  <FlowBarContext.Provider value={registry}>{children}</FlowBarContext.Provider>
);

/** The bar itself: fades in when a step claims it and out when none does (review and success have their own). */
export const FlowBar = ({
  view,
  owner,
  className = "",
}: {
  view: BarView | null;
  owner: MutableRefObject<Owner | null>;
  className?: string;
}) => {
  const reduce = useReducedMotion();
  return (
    <AnimatePresence initial={false}>
      {view && (
        <motion.div
          key="bar"
          className={`ts-flow-bar ${className}`}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: reduce ? 0.12 : 0.2, ease: TS_EASE }}
        >
          <FlowButtons
            primary={{
              label: view.label,
              disabled: view.disabled,
              busy: view.busy,
              hint: view.hint ?? undefined,
              after: view.after ?? undefined,
              onClick: () => owner.current?.spec.current.primary.onClick?.(),
            }}
          />
        </motion.div>
      )}
    </AnimatePresence>
  );
};
