import ScrollReveal from "./ScrollReveal";
import RateCurveSvg from "./svg/RateCurveSvg";

/** BIS semiannual OTC derivatives statistics, end-June 2025: interest rate swaps were ~81% of $665.8T IRD notional. */
const BIS_SOURCE_URL = "https://www.bis.org/publ/otc_hy2512.htm";

/**
 * Swaps 101 (/learn): context on why rate swaps matter. Sits near the bottom of the page, after the products.
 * A server component: only ScrollReveal hydrates. No ParallaxLayer: it ignores prefers-reduced-motion.
 */
export default function LandingOpportunity() {
  return (
    <section className="landing-section" aria-labelledby="landing-opportunity-title">
      <div className="landing-section__inner landing-two-col landing-two-col--wide-copy">
        <div className="landing-two-col__copy">
          <h2 id="landing-opportunity-title" className="landing-h2">
            Why rates <em>matter</em>
          </h2>

          <p className="landing-body">
            Interest rate swaps are the largest derivatives market in the world. Banks, funds and companies use them
            every day to fix what they pay on a loan, or to take a view on where rates are heading.
          </p>

          <p className="landing-body">
            Onchain borrowing is mostly variable: Aave&apos;s borrow rate can change with every block. Kairos brings the
            same tool onchain, on the rates DeFi borrowers actually pay, with collateral posted up front and settlement
            read from the lender&apos;s own index.
          </p>

          <div className="landing-stat-callout">
            <span className="landing-stat-callout__value">$500T+</span>
            <span className="landing-stat-callout__label">Interest rate swaps outstanding, mid-2025</span>
          </div>
          <p className="mt-3 text-xs text-[var(--l-text-3)]">
            Notional amount outstanding.{" "}
            <a
              href={BIS_SOURCE_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="link inline-flex min-h-11 items-center md:min-h-0"
            >
              Source: BIS OTC derivatives statistics
            </a>
          </p>
        </div>

        <div className="landing-two-col__visual">
          <ScrollReveal direction="scale" delay={0.15}>
            <RateCurveSvg className="landing-illustration" />
          </ScrollReveal>
        </div>
      </div>
    </section>
  );
}
