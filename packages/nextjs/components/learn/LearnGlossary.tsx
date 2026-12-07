import { LearnSection, TEXT_1, TEXT_2 } from "./LearnSection";

/** Plain definitions, alphabetical. Figures match the live market params (market_whitelist.ts, prodMarkets.config.ts). */
const TERMS: { term: string; definition: string }[] = [
  {
    term: "Break-even",
    definition:
      "The average variable rate over the term at which a position neither gains nor loses, fees included. Up and Down each have their own.",
  },
  {
    term: "Collateral",
    definition:
      "What you post when a swap opens. It comes back at settlement, plus or minus the rate difference, unless the position is liquidated.",
  },
  {
    term: "Effective leverage",
    definition:
      "Your notional divided by the collateral you post, shown in the trade window. Collateral is sized to the rate payments, not the notional, so this is far higher than the market's leverage multiplier.",
  },
  {
    term: "Fixed side and floating side",
    definition:
      "The fixed side pays a fixed rate and receives the variable rate; fixed-rate loans and Up use it. The floating side does the reverse; Down uses it.",
  },
  {
    term: "Leverage multiplier",
    definition:
      "A setting on each market that divides the collateral both sides post. A higher multiplier means less collateral and a narrower protected range. Not the same as effective leverage.",
  },
  {
    term: "Liquidation",
    definition: "Closing a position before expiry because its collateral can no longer cover what it owes.",
  },
  {
    term: "Liquidation bounty",
    definition:
      "An extra 2% of your collateral, posted alongside it. You get it back at settlement; if the position is liquidated, it pays whoever liquidates it.",
  },
  {
    term: "Liquidity provider (LP)",
    definition: "Someone who deposits into a market's pool, which takes the other side of every swap in that market.",
  },
  {
    term: "Notional",
    definition: "The amount a swap's payments are worked out on. Nobody lends or borrows it.",
  },
  {
    term: "Protected range",
    definition: "The band of the rate's average over the term inside which a fixed rate holds to the end.",
  },
  {
    term: "Protocol fee",
    definition:
      "A fee charged up front when a swap opens, set as an annual rate on the notional and capped onchain at 3% a year.",
  },
  {
    term: "Reference rate",
    definition:
      "The variable rate a market settles on. For swaps, Aave V3's USDC or USDT borrow rate or Morpho Blue's cbBTC/USDC borrow rate, each measured by the lender's own borrow index.",
  },
  {
    term: "Risk premium",
    definition:
      "Part of the fixed rate, paid to the pool for carrying the other side. It comes from Kairos's pricing model as a signed feed.",
  },
  {
    term: "Term",
    definition: "How long a swap runs from the moment it opens: 1, 30, 60 or 90 days on today's markets.",
  },
  {
    term: "TWAR",
    definition:
      "Time-weighted average rate, computed onchain. Fixed quotes on Aave start from a TWAR of its borrow index, over 12 or 24 hours depending on the term. On Morpho Blue, a 24-hour TWAR is blended with the target rate from Morpho's interest rate model.",
  },
  {
    term: "Utilization fee",
    definition: "Part of the fixed rate that rises as more of the pool's capacity is in use.",
  },
];

/** Swaps 101 #glossary. */
export const LearnGlossary = () => (
  <LearnSection id="glossary" eyebrow="Glossary" title="The words, in plain English">
    <dl className="grid gap-x-10 md:grid-cols-2">
      {TERMS.map(({ term, definition }) => (
        <div key={term} className="border-b border-[var(--l-glass-border)] py-4">
          <dt className={`font-semibold ${TEXT_1}`}>{term}</dt>
          <dd className={`mt-1 text-[15px] leading-relaxed ${TEXT_2}`}>{definition}</dd>
        </div>
      ))}
    </dl>
  </LearnSection>
);
