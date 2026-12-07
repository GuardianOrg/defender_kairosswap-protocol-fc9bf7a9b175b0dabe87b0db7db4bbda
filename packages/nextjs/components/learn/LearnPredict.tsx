import { LearnCta } from "./LearnCta";
import { EYEBROW, LearnCard, LearnFootnote, LearnSection, TEXT_1, TEXT_2, TEXT_3 } from "./LearnSection";
import { getUseCase } from "~~/components/landing/useCases";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";

const useCase = getUseCase("predict");

/**
 * The payoff rules, as the trade window states them: average over the term (MarketDirectionSelector.tsx), one
 * break-even per side, fees between (PredictionCard.tsx "How these are quoted"), capped gains and Total Required as
 * the maximum loss (OrderWidget.tsx). Exported for /get-started's "How Up and Down work" explainer, so both say the same;
 * `id` is how a reader picks a rule out (never its position), and is not rendered.
 */
export type LearnRule = { id: "average" | "breakEvens" | "gainsCapped" | "maxLoss"; title: string; body: string };

export const RULES: readonly LearnRule[] = [
  {
    id: "average",
    title: "The average counts, not the end value.",
    body: "Settlement compares the rate's average over the whole term with the fixed rate. A rate that jumps on the last day after sitting low all term still averages low.",
  },
  {
    id: "breakEvens",
    title: "Each side has its own break-even.",
    body: "Up profits if the rate averages above Up's break-even; Down profits if it averages below Down's. Fees sit between the two, so if the average lands between them, both sides lose.",
  },
  {
    id: "gainsCapped",
    title: "Gains are capped.",
    body: "Your payout can't exceed the collateral the pool posts to back your position, however far the rate moves.",
  },
  {
    id: "maxLoss",
    title: "Your maximum loss is shown first.",
    body: "It is the collateral, liquidation bounty and protocol fee you post, shown as Total Required before you sign. A position can be liquidated before expiry if the rate moves far enough against it.",
  },
];

/** The same rules for Predict on the order book's daily series (utils/orderBookFlag.ts), where nothing is liquidated. */
const ORDER_BOOK_RULES: readonly LearnRule[] = [
  {
    id: "average",
    title: "The average counts, not the end value.",
    body: "Settlement uses the rate's average from your trade until the series ends at 00:00 UTC. A rate that jumps in the last hour after sitting low until then still averages low.",
  },
  {
    id: "breakEvens",
    title: "Each side has its own break-even.",
    body: "Up's is the order book's best offer plus the taker fee; Down's is the best bid minus it. If the average lands between them, both sides lose.",
  },
  {
    id: "gainsCapped",
    title: "Gains are capped.",
    body: "Each series has a settlement band around the recent rate. It caps how far settlement can move, so it caps what a position can win as well as lose.",
  },
  {
    id: "maxLoss",
    title: "Your maximum loss is shown first.",
    body: "It is the Total Required you post, shown before you sign. Collateral always covers the worst case inside the band, so a position is never liquidated.",
  },
];

/** Illustrative outcomes against made-up break-evens of 5.30% (Up) and 4.90% (Down). */
const OUTCOMES = [
  { average: "5.60%", up: "Profit", down: "Loss" },
  { average: "5.10%", up: "Loss", down: "Loss" },
  { average: "4.60%", up: "Loss", down: "Profit" },
];

/** Illustrative outcomes against made-up order book break-evens of 4.80% (Up) and 4.70% (Down). */
const ORDER_BOOK_OUTCOMES = [
  { average: "4.95%", up: "Profit", down: "Loss" },
  { average: "4.75%", up: "Loss", down: "Loss" },
  { average: "4.55%", up: "Loss", down: "Profit" },
];

/** The section's copy, per product. */
const COPY = ORDER_BOOK_ENABLED
  ? {
      title: "Call the direction of the rate",
      lead: "Predict trades the order book's daily series on Aave's and Compound's USDC borrow rates and Hyperliquid's BTC funding rate, plus 7-day series on Aave and Compound, on Base. Pick Up if you expect the rate to average above its quote until the series ends at 00:00 UTC, Down if below.",
      sides:
        "Up pays a fixed rate and receives the floating one; Down receives a fixed rate and pays the floating one. The quotes are the order book's best prices, so they move as traders post and take orders.",
      rules: ORDER_BOOK_RULES,
      example:
        "Say the quotes, fee included, are 4.80% for Up and 4.70% for Down. What decides each side is where the rate averages until the series ends:",
      caption: "Outcome for each side by the rate's average to the series' end",
      column: "Rate averages",
      outcomes: ORDER_BOOK_OUTCOMES,
      between: "At 4.75% the average sits between the two break-evens, so both sides lose.",
      footnote: "You can lose everything you post. Not available to U.S. persons or in other restricted regions.",
    }
  : {
      title: "Call the direction of Aave's borrow rate",
      lead: "Each Predict market tracks Aave V3's USDC or USDT borrow rate over a set term, from 1 to 90 days. Pick Up if you expect the rate to average higher over the term, Down if lower.",
      sides:
        "Up takes the fixed side of a swap: you pay a fixed rate and receive the variable one. Down takes the floating side: you receive a fixed rate and pay the variable one.",
      rules: RULES,
      example:
        "Say a 30-day USDC market shows a break-even of 5.30% for Up and 4.90% for Down. What decides each side is where Aave's rate averages over the 30 days:",
      caption: "Outcome for each side by the rate's 30-day average",
      column: "Aave averages",
      outcomes: OUTCOMES,
      between: "At 5.10% the average sits between the two break-evens, so both sides lose to fees.",
      footnote:
        "Leveraged positions can be liquidated before expiry. Not available to U.S. persons or in other restricted regions.",
    };

/** Swaps 101 #predict: Up and Down on the borrow rate, and how the payoff really works. */
export const LearnPredict = () => (
  <LearnSection
    id={useCase.anchor}
    eyebrow={useCase.eyebrow}
    accent={useCase.accentVar}
    title={COPY.title}
    lead={COPY.lead}
  >
    <p className={`max-w-3xl text-base leading-relaxed ${TEXT_2}`}>{COPY.sides}</p>

    <div className="mt-8 grid gap-4 md:grid-cols-2">
      {COPY.rules.map(({ title, body }, i) => (
        <LearnCard key={title} title={title} accent={i === 0 ? useCase.accentVar : undefined}>
          <p>{body}</p>
        </LearnCard>
      ))}
    </div>

    <div className="card mt-10 max-w-2xl">
      <div className="card-body gap-4 p-5 sm:p-6">
        <p className={EYEBROW}>Worked example, illustrative numbers</p>
        <p className={`text-base leading-relaxed ${TEXT_2}`}>{COPY.example}</p>
        <div className="overflow-x-auto">
          <table className="table">
            <caption className="sr-only">{COPY.caption}</caption>
            <thead>
              <tr>
                <th scope="col">{COPY.column}</th>
                <th scope="col">Up</th>
                <th scope="col">Down</th>
              </tr>
            </thead>
            <tbody>
              {COPY.outcomes.map(({ average, up, down }) => (
                <tr key={average}>
                  <td className={`font-mono ${TEXT_1}`}>{average}</td>
                  <td className={TEXT_2}>{up}</td>
                  <td className={TEXT_2}>{down}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className={`text-xs leading-relaxed ${TEXT_3}`}>{COPY.between}</p>
      </div>
    </div>

    <div className="mt-10 flex flex-wrap gap-3 empty:hidden">
      <LearnCta target="predict" />
    </div>

    <LearnFootnote>{COPY.footnote}</LearnFootnote>
  </LearnSection>
);
