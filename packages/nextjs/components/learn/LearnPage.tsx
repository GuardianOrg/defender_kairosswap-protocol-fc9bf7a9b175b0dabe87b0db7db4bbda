import { LearnCarry } from "./LearnCarry";
import { LearnFaq } from "./LearnFaq";
import { LearnFixedRates } from "./LearnFixedRates";
import { LearnGlossary } from "./LearnGlossary";
import { LearnHeader } from "./LearnHeader";
import { LearnMarkets } from "./LearnMarkets";
import { LearnMotion } from "./LearnMotion";
import { LearnPredict } from "./LearnPredict";
import { LearnRisks } from "./LearnRisks";
import LandingFeatures from "~~/components/landing/LandingFeatures";
import LandingOpportunity from "~~/components/landing/LandingOpportunity";
import LandingWhatIsKairos from "~~/components/landing/LandingWhatIsKairos";
import LandingWhitepaperBanner from "~~/components/landing/LandingWhitepaperBanner";

/**
 * Swaps 101 (/learn): the protocol explainer that used to be the homepage, rewritten (tasks/plan-homepage-use-cases.md
 * §7).
 *
 * A server component: the copy renders as static HTML, and only the motion islands (ScrollReveal, the
 * LandingFeatures grid) hydrate. LearnMotion makes those
 * entrances honour prefers-reduced-motion. `.landing-root` supplies the --l-* tokens; there is no `.kairos-hero`
 * here, so nothing below uses kh-* classes.
 */
export default function LearnPage() {
  return (
    <div className="landing-root">
      <LearnMotion>
        <LearnHeader />
        <LandingWhatIsKairos />
        <LearnFixedRates />
        <LearnCarry />
        <LearnPredict />
        <LearnMarkets />
        <LandingFeatures />
        <LearnRisks />
        <LandingOpportunity />
        <LearnGlossary />
        <LearnFaq />
        <LandingWhitepaperBanner />
      </LearnMotion>
    </div>
  );
}
