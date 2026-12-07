import ScrollReveal from "./ScrollReveal";

/**
 * Whitepaper band at the foot of Swaps 101. A DaisyUI button rather than kh-btn: kh-* styles only apply under a
 * .kairos-hero ancestor, which this page does not have. `landing-banner__btn` gives it the dark ink on the gradient.
 */
export default function LandingWhitepaperBanner() {
  return (
    <section className="landing-banner" aria-label="Whitepaper call to action">
      <div className="landing-banner__noise" />
      <ScrollReveal className="landing-banner__content">
        <p className="landing-banner__text">
          Deep dive into market architecture, oracle design, and settlement mechanics.
        </p>
        <a
          href="https://docs.kairosswap.com/dev-docs/whitepaper"
          target="_blank"
          rel="noopener noreferrer"
          className="btn btn-lg landing-banner__btn min-h-11"
        >
          Read the Whitepaper
        </a>
      </ScrollReveal>
    </section>
  );
}
