"use client";

import LandingCarry from "./LandingCarry";
import LandingFixedRates from "./LandingFixedRates";
import LandingFooterCTA from "./LandingFooterCTA";
import LandingHero from "./LandingHero";
import LandingLearnTeaser from "./LandingLearnTeaser";
import LandingPredict from "./LandingPredict";
import LandingRatesBoard from "./LandingRatesBoard";
import LandingUseCases from "./LandingUseCases";
import LandingWorstCase from "./LandingWorstCase";
import SmoothScrollProvider from "./SmoothScrollProvider";

/**
 * Homepage: what you can do here, then proof. The hero carries `.kairos-hero` itself; the sections below
 * sit outside it, because its unlayered `* { margin: 0; padding: 0 }` reset strips DaisyUI spacing.
 * The protocol explainer that used to live here is now Swaps 101 at /learn.
 *
 * Stays "use client" for now: LandingWorstCase and LandingLearnTeaser have no directive of their own, and as
 * server components they would break. They import class-name strings (SERIF, TEXT_*) from the "use client"
 * UseCaseSection module, which arrive on the server as client references, and LandingWorstCase passes heroicon
 * components (functions) as props to the client PointCards. Drop the directive once those constants live in a
 * plain module and the icons are resolved inside the client component.
 */
export default function LandingPage() {
  return (
    <SmoothScrollProvider>
      <div className="landing-root">
        <LandingHero />
        <LandingFixedRates />
        <LandingCarry />
        <LandingPredict />
        {/* "Built for Every Strategy": the other ways to use the same markets, leading into the full rates board. */}
        <LandingUseCases />
        <LandingRatesBoard />
        <LandingWorstCase />
        <LandingLearnTeaser />
        <LandingFooterCTA />
      </div>
    </SmoothScrollProvider>
  );
}
