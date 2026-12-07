import LandingTrustSection from "./LandingTrustSection";
import { ALT_BG, Eyebrow, PointCards, Reveal, SERIF, TEXT_1, TEXT_2, TextLink, sectionVars } from "./UseCaseSection";
import { ScaleIcon, ShieldCheckIcon, UserGroupIcon } from "@heroicons/react/20/solid";
import { AUDITS } from "~~/utils/heroStats";

const ORACLES_POST = "/blog/how-kairos-secures-its-oracles";

const POINTS = [
  {
    icon: ShieldCheckIcon,
    title: "Your maximum loss comes first.",
    body: "Before you sign, every quote shows the swap's full cost: collateral, liquidation bounty and protocol fee. That total is the most you can lose on the swap.",
  },
  {
    icon: ScaleIcon,
    title: "Settlement reads the lender directly.",
    body: "A swap settles on how much the lender's variable-borrow index (Aave V3 or Morpho Blue) grows between entry and expiry. The fixed quote starts from the same lender's onchain rates.",
  },
  {
    icon: UserGroupIcon,
    title: "Someone takes the other side.",
    body: "A pool of liquidity providers backs every swap. That backing is finite, which is why a fixed rate holds within a range and gains are capped. On Up and Down, you can see your max profit before opening a position.",
  },
] as const;

/**
 * Homepage §4.5: what a user relies on, then the trust band. Static in v1 (no live volume). The links go to the audit
 * reports and the blog.
 */
export default function LandingWorstCase() {
  return (
    <section
      id="worst-case"
      aria-labelledby="worst-case-title"
      style={sectionVars(undefined, true)}
      className={`border-t border-[var(--l-glass-border)] pt-16 md:pt-24 ${ALT_BG}`}
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <Reveal className="max-w-2xl">
          <Eyebrow>Risks, up front</Eyebrow>
          <h2 id="worst-case-title" className={`${SERIF} mt-4 text-4xl leading-[1.08] md:text-5xl ${TEXT_1}`}>
            Know the worst case before you sign.
          </h2>
          <p className={`mt-5 text-lg leading-relaxed ${TEXT_2}`}>What you&apos;re relying on, in plain words.</p>
        </Reveal>

        <Reveal delay={0.05} className="mt-10 md:mt-12">
          <PointCards points={POINTS} />
        </Reveal>

        <div className="mt-8 flex flex-col gap-x-8 gap-y-2 md:flex-row md:items-center md:justify-between">
          <p className={`max-w-2xl text-[15px] leading-relaxed ${TEXT_2}`}>
            Positions are recorded onchain in your name, and you can optionally wrap one as a transferable ERC-721 NFT.
          </p>
          <div className="flex flex-col gap-x-6 sm:flex-row sm:flex-wrap">
            <TextLink href={AUDITS.reportUrl} external>
              Read the audit reports
            </TextLink>
            <TextLink href={ORACLES_POST}>How our oracles work</TextLink>
          </div>
        </div>
      </div>

      <div className="mt-12 md:mt-16">
        <LandingTrustSection variant="band" />
      </div>
    </section>
  );
}
