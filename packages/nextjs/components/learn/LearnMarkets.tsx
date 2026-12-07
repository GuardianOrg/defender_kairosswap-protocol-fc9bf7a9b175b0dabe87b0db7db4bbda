import { LearnCta } from "./LearnCta";
import { LearnCard, LearnSection, SERIF, TEXT_1, TEXT_2, TEXT_3 } from "./LearnSection";

/**
 * Ethereum mainnet allowlist (market_whitelist.ts): Aave V3 USDC and USDT borrow (Morpho Blue cbBTC/USDC from 30
 * days), one fixed/floating pair per term.
 */
const LADDER = [
  { term: "1 day", multiplier: "8x" },
  { term: "30 days", multiplier: "2x" },
  { term: "60 days", multiplier: "2x" },
  { term: "90 days", multiplier: "1.75x" },
];

/**
 * Swaps 101 #markets: rate × term × leverage multiplier, and the pool on the other side. "Leverage multiplier" matches
 * the market page (MarketMeta.tsx); the trade window's "Effective leverage" is notional ÷ collateral (OrderWidget.tsx),
 * so the copy names both and keeps them apart.
 */
export const LearnMarkets = () => (
  <LearnSection
    id="markets"
    eyebrow="Markets"
    title="What a market is"
    lead="A Kairos market sets three things in advance: the rate it tracks, how long each swap runs, and the leverage multiplier that decides how much collateral each side posts."
  >
    <div className="grid gap-4 md:grid-cols-3">
      <LearnCard title="Rate">
        <p>
          The onchain rate the market settles on. Live today on Ethereum: Aave V3&apos;s USDC and USDT variable borrow
          rates, and Morpho Blue&apos;s cbBTC/USDC variable borrow rate.
        </p>
      </LearnCard>
      <LearnCard title="Term">
        <p>
          How long each swap runs, counted from the moment you open it: 1, 30, 60 or 90 days. There is no shared expiry
          date.
        </p>
      </LearnCard>
      <LearnCard title="Leverage multiplier">
        <p>
          Set per market, not chosen by you. Collateral is roughly notional × rate × term ÷ multiplier, so a higher
          multiplier means less collateral and a narrower protected range.
        </p>
      </LearnCard>
    </div>

    <div className="mt-10 grid gap-8 lg:grid-cols-[minmax(0,24rem)_1fr] lg:gap-12">
      <div className="card self-start">
        <div className="card-body p-0">
          <table className="table">
            <caption className={`px-4 pt-4 text-left text-xs ${TEXT_3}`}>
              Live today on Ethereum, each for Aave V3 USDC and USDT borrow. Morpho Blue cbBTC/USDC borrow has the same
              30-, 60- and 90-day terms.
            </caption>
            <thead>
              <tr>
                <th scope="col">Term</th>
                <th scope="col">Leverage multiplier</th>
              </tr>
            </thead>
            <tbody>
              {LADDER.map(({ term, multiplier }) => (
                <tr key={term}>
                  <td className={TEXT_1}>{term}</td>
                  <td className={`font-mono ${TEXT_1}`}>{multiplier}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className={`space-y-4 text-base leading-relaxed ${TEXT_2}`}>
        <p>
          Each market comes as a pair: a fixed side and a floating side on the same rate and term. Fixed-rate loans and
          Up take the fixed side; Down takes the floating side.
        </p>
        <p>
          For scale: on a 30-day market with a 2x multiplier, with the rate near 5%, $100,000 of notional needs about
          $205 of collateral, plus a 2% liquidation bounty and the protocol fee.
        </p>
        <p>
          The trade window shows the result as effective leverage: your notional divided by the collateral you post.
          Here that is in the hundreds, far above the 2x multiplier, because collateral is sized to the rate payments,
          not to the notional.
        </p>
      </div>
    </div>

    <div className="mt-14 max-w-3xl">
      <h3 className={`${SERIF} text-3xl leading-tight ${TEXT_1}`}>Who takes the other side</h3>
      <div className={`mt-5 space-y-4 text-base leading-relaxed ${TEXT_2}`}>
        <p>
          Each market has a pool funded by liquidity providers. The pool is the counterparty to every swap in that
          market and locks collateral to back each one. Liquidity providers earn the utilization fees and risk premiums
          built into every quote, and they take the gains and losses when rates move for or against the pool.
        </p>
        <p>That backing is limited, which is why every fixed rate comes with a protected range.</p>
      </div>
    </div>

    <div className="mt-10 flex flex-wrap gap-3 empty:hidden">
      <LearnCta target="markets" />
      <LearnCta target="earn" variant="outline" />
    </div>
  </LearnSection>
);
