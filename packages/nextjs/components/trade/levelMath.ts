import type { Side } from "~~/utils/trade/payoff";

/**
 * The what-if average's maths (the Amount step's calculator, components/trade/ui/WhatIf, and the glass's violet line):
 * its 0.05-point grid and its default. Pure and all-bigint so it runs under tsx (levelMath.test.ts). Rates are signed
 * WAD, as everywhere in utils/trade/payoff; 0 is a real rate.
 */

/** The grid's pitch: 0.05 points (−/+, the arrow keys and the slider's snap). */
export const LEVEL_STEP_WAD = 5n * 10n ** 14n;

/** `v` rounded down (toward −∞) to a multiple of `step` (> 0). */
export const floorTo = (v: bigint, step: bigint) => {
  const q = v / step;
  return (v % step !== 0n && v < 0n ? q - 1n : q) * step;
};
/** `v` rounded up (toward +∞) to a multiple of `step` (> 0). */
export const ceilTo = (v: bigint, step: bigint) => {
  const q = v / step;
  return (v % step !== 0n && v > 0n ? q + 1n : q) * step;
};

/**
 * The what-if average a newcomer starts on (§10.3, review r7): today's rate, so the calculator's first answer is the
 * nothing-changes case ("What if Aave averages 5.10%? You'd lose about $16."), never an upside the user didn't ask
 * for. On the grid and rounded against the side (Up down, Down up), so it is never kinder than today's own rate; the
 * glass keeps it inside the slider's range.
 */
export const todayTarget = (side: Side, todayWad: bigint) =>
  side === 0 ? floorTo(todayWad, LEVEL_STEP_WAD) : ceilTo(todayWad, LEVEL_STEP_WAD);
