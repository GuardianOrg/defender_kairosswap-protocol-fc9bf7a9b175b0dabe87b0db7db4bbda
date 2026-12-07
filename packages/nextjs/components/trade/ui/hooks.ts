import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

/** Small hooks shared by the /get-started flow's controls. */

/** useLayoutEffect in the browser, useEffect on the server (where a layout effect only warns). */
export const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

const subscribeTo = (query: string) => (onChange: () => void) => {
  const m = window.matchMedia(query);
  m.addEventListener("change", onChange);
  return () => m.removeEventListener("change", onChange);
};

/**
 * A media query's current match: false on the server and during hydration, then the real value. A component that
 * first mounts after hydration (TradeFlow, which the page mounts only once its intro has decided) reads the real
 * value on its first render. Where "not known yet" must differ from "no match", use `useMediaQueryOnClient`.
 */
export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback((onChange: () => void) => subscribeTo(query)(onChange), [query]);
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/**
 * A media query's current match, or undefined while it cannot be known: on the server and during hydration. What
 * mounts one of two twins by viewport (the glass card in the aside or in a step's slot) renders neither until it
 * resolves, so a hidden twin control is never in the DOM.
 */
export function useMediaQueryOnClient(query: string): boolean | undefined {
  const subscribe = useCallback((onChange: () => void) => subscribeTo(query)(onChange), [query]);
  return useSyncExternalStore<boolean | undefined>(
    subscribe,
    () => window.matchMedia(query).matches,
    () => undefined,
  );
}

/** The latest value of something, for event handlers and frame loops that must not re-subscribe. */
export function useLatest<V>(value: V) {
  const ref = useRef(value);
  useIsoLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

/** True while focus is in a field that takes typing, where letters and digits are text, not shortcuts. */
export const isEditable = (el: Element | null) =>
  !!el &&
  (el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable));
