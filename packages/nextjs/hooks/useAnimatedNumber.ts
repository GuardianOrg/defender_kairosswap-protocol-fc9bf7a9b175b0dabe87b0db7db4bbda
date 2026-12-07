import { useEffect, useRef, useState } from "react";

/**
 * Tween a numeric value toward its latest target over ~300ms (ease-out cubic)
 * so stat readouts transition instead of snapping. Returns the display value;
 * format it with your usual formatter (mono + tabular-nums prevents layout
 * shift while it runs).
 *
 * Feedback-motion only: bails to instant on the first render and whenever the
 * user prefers reduced motion.
 */
export const useAnimatedNumber = (target: number | null | undefined, durationMs = 300): number | null => {
  const [display, setDisplay] = useState<number | null>(target ?? null);
  const displayRef = useRef<number | null>(target ?? null);
  const frameRef = useRef<number | null>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    if (target === null || target === undefined || !Number.isFinite(target)) {
      displayRef.current = target ?? null;
      setDisplay(target ?? null);
      return;
    }

    const reduceMotion = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const from = displayRef.current;

    if (firstRender.current || reduceMotion || from === null || from === target) {
      firstRender.current = false;
      displayRef.current = target;
      setDisplay(target);
      return;
    }

    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - start) / durationMs, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      const value = from + (target - from) * eased;
      displayRef.current = value;
      setDisplay(value);
      if (t < 1) {
        frameRef.current = requestAnimationFrame(tick);
      } else {
        displayRef.current = target;
        setDisplay(target);
      }
    };
    frameRef.current = requestAnimationFrame(tick);

    return () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    };
  }, [target, durationMs]);

  return display;
};
