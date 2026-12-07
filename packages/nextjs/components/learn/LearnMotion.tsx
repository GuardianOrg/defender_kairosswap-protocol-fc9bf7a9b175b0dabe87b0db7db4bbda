"use client";

import type { ReactNode } from "react";
import { MotionConfig } from "motion/react";

/**
 * Makes every motion entrance on Swaps 101 (ScrollReveal, the LandingFeatures grid) honour prefers-reduced-motion:
 * transforms jump to their end state and only the fade remains. SSR-stable, unlike useReducedMotion, because the
 * server and the first client render both start from the same `initial` variant. The same pattern as the homepage
 * (components/landing/UseCaseSection.tsx, Reveal). Scroll-linked transforms (ParallaxLayer) are not covered, so
 * /learn does not use them.
 */
export const LearnMotion = ({ children }: { children: ReactNode }) => (
  <MotionConfig reducedMotion="user">{children}</MotionConfig>
);
