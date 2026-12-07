"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { hasSeenOnboarding, markOnboardingSeen } from "~~/utils/onboarding/storage";
import type { OnboardingSeries } from "~~/utils/onboarding/types";

interface UseOnboardingTourOptions {
  /**
   * Gate for the automatic first-view open. While false the tour never auto-opens (e.g. another
   * required modal is showing, or the page is still loading). It can still be opened manually via
   * `open`. The first-view check runs once per mount, the first time this becomes true.
   */
  autoOpen?: boolean;
}

/**
 * Open / step / persistence state for one onboarding series.
 *
 * - Opens itself once, on the first visit (localStorage-backed, per series id + version).
 * - `close` and finishing the last step both mark the series seen; the tour then stays closed on
 *   later visits until it is reopened from the help pill or Guide button.
 * - `open` always restarts from step 0.
 */
export const useOnboardingTour = (series: OnboardingSeries, { autoOpen = true }: UseOnboardingTourOptions = {}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const autoOpenedRef = useRef(false);

  useEffect(() => {
    if (!autoOpen || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    if (!hasSeenOnboarding(series)) {
      setStepIndex(0);
      setIsOpen(true);
    }
  }, [autoOpen, series]);

  const open = useCallback(() => {
    setStepIndex(0);
    setIsOpen(true);
  }, []);

  const close = useCallback(() => {
    markOnboardingSeen(series);
    setIsOpen(false);
  }, [series]);

  const stepCount = series.steps.length;
  const next = useCallback(() => {
    setStepIndex(i => {
      if (i + 1 >= stepCount) return i;
      return i + 1;
    });
  }, [stepCount]);
  const previous = useCallback(() => setStepIndex(i => Math.max(0, i - 1)), []);

  const isLast = stepIndex >= stepCount - 1;
  const isFirst = stepIndex === 0;

  return {
    isOpen,
    stepIndex,
    step: series.steps[stepIndex],
    stepCount,
    isFirst,
    isLast,
    open,
    close,
    next,
    previous,
  };
};
