import ScrollReveal from "./ScrollReveal";
import NodeGraphSvg from "./svg/NodeGraphSvg";

/**
 * Which side of a swap each product takes. Up buys the fixed side and Down the floating side
 * (components/PredictionCard.tsx); fixed-rate loans and the carry lock buy the fixed side (utils/fixRate.ts).
 */
const SIDES = [
  {
    product: "Fixed-rate loans",
    side: "Fixed side",
    detail: "Pay fixed, receive Aave's variable rate, next to your loan.",
  },
  {
    product: "Carry trades",
    side: "Fixed side",
    detail: "The same lock, used to fix what it costs to borrow to earn.",
  },
  { product: "Predict: Up", side: "Fixed side", detail: "Profits if the variable rate averages above its break-even." },
  {
    product: "Predict: Down",
    side: "Floating side",
    detail: "Profits if the variable rate averages below its break-even.",
  },
  { product: "Earn", side: "The pool", detail: "Liquidity providers take the other side of every swap." },
] as const;

/**
 * Swaps 101 (/learn): the mechanism every product shares, in two numbers. A server component: only ScrollReveal
 * hydrates. No ParallaxLayer here: its scroll-linked transform ignores prefers-reduced-motion.
 */
export default function LandingWhatIsKairos() {
  return (
    <section className="landing-section" aria-labelledby="learn-swap-title">
      <div className="landing-section__inner landing-two-col landing-two-col--reverse">
        <div className="landing-two-col__visual">
          <ScrollReveal direction="scale" delay={0.15}>
            <NodeGraphSvg className="landing-illustration" />
          </ScrollReveal>
        </div>

        <div className="landing-two-col__copy">
          <h2 id="learn-swap-title" className="landing-h2">
            A rate swap
            <br />
            <em>in two numbers</em>
          </h2>

          <p className="landing-body">
            A rate swap trades one interest rate for another over a set term. One side pays a fixed rate, agreed when
            the swap opens. The other pays the variable rate as it actually turns out. At expiry the two are netted and
            only the difference changes hands, worked out on an amount called the notional. Nobody lends or borrows the
            notional; it only sizes the payments.
          </p>

          <div className="card mb-8 max-w-xl">
            <div className="card-body gap-3 p-5 sm:p-6">
              <p className="font-mono text-xs uppercase tracking-[0.14em] text-[var(--l-text-3)]">Worked example</p>
              <p className="text-base leading-relaxed text-[var(--l-text-2)]">
                You pay 4% fixed and receive the variable rate. If the variable rate averages 5% over the term, you
                receive the difference: about 1% a year on the notional, for the length of the term, less fees and
                capped by the collateral the pool posts.
              </p>
              <p className="text-sm leading-relaxed text-[var(--l-text-3)]">
                On $100,000 for 30 days that is about $82 before fees. If it averages 3% instead, you pay about $82.
              </p>
            </div>
          </div>

          <p className="landing-body">Every Kairos product is one side of that trade:</p>
          <dl className="max-w-xl divide-y divide-[var(--l-glass-border)] border-y border-[var(--l-glass-border)]">
            {SIDES.map(({ product, side, detail }) => (
              <div key={product} className="grid gap-1 py-3 sm:grid-cols-[10rem_1fr] sm:gap-4">
                <dt className="font-semibold text-[var(--l-text-1)]">{product}</dt>
                <dd className="text-sm leading-relaxed text-[var(--l-text-2)]">
                  <span className="font-mono text-xs uppercase tracking-wider text-[var(--l-text-3)]">{side}.</span>{" "}
                  {detail}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </section>
  );
}
