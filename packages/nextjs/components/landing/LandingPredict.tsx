"use client";

import UseCaseSection, { FactList, PrimaryCta, TEXT_2, TEXT_3, TextLink } from "./UseCaseSection";
import PredictGraphic from "./graphics/PredictGraphic";
import { LEARN_PATH, getUseCase, getUseCaseCta } from "./useCases";
import { ORDER_BOOK_ENABLED } from "~~/utils/orderBookFlag";

const useCase = getUseCase("predict");
const cta = getUseCaseCta("predict");

/**
 * The section's copy: the order book's daily and 7-day series on Base once it is on (utils/orderBookFlag.ts), else the swap
 * markets (market_whitelist.ts: Ethereum, Aave V3 USDC/USDT borrow, 1/30/60/90-day terms).
 */
const COPY = ORDER_BOOK_ENABLED
  ? {
      title: "Think rates will move? Call the direction.",
      lead: "Pick Up if you expect Aave's or Compound's borrow rate, or Hyperliquid's funding rate, to average above its quote until the series ends, Down if below.",
      body: "Each side's quote is the order book's best price with the taker fee included. Up profits if the rate averages above Up's quote; Down profits if it averages below Down's. Between the two, both sides lose. Your collateral covers the worst case inside the series' settlement band, so nothing is liquidated: the most you can lose is the Total Required shown before you trade, and gains are capped at the band's edge.",
      facts: [
        { label: "Rate", value: "Aave or Compound USDC borrow, or Hyperliquid BTC funding" },
        { label: "Term", value: "Daily, or 7-day on Aave and Compound, ending 00:00 UTC" },
        { label: "Settles on", value: "The average to the series' end" },
        { label: "Network", value: "Base" },
      ],
      caption: "What counts is the average over the rest of the series, not where it ends.",
      footnote: "You can lose everything you post. Not available to U.S. persons or in other restricted regions.",
    }
  : {
      title: "Think rates will move? Call the direction.",
      lead: "Pick Up if you expect Aave's USDC or USDT borrow rate to average higher over the term, Down if lower.",
      body: "Each market quotes a break-even rate for each side. Up profits if the rate averages above Up's break-even; Down profits if it averages below Down's. Between the two, both sides lose to fees. Gains are capped, and the most you can lose is what you transfer when opening the position.",
      facts: [
        { label: "Rate", value: "Aave V3 USDC or USDT borrow rate" },
        { label: "Terms", value: "From 1 to 90 days" },
        { label: "Settles on", value: "The average over the term" },
        { label: "Network", value: "Ethereum" },
      ],
      caption: "What counts is the average over the whole term, not where it ends.",
      footnote:
        "Leveraged positions can be liquidated before expiry, and you can lose everything you post. Not available to U.S. persons or in other restricted regions.",
    };

/**
 * Homepage §4.3: Up/Down on the average rate. The aside is an illustration (graphics/PredictGraphic), never
 * PredictionCard or OrderWidget: their buttons would start a trade on "/".
 */
export default function LandingPredict() {
  return (
    <UseCaseSection
      useCase={useCase}
      title={COPY.title}
      lead={COPY.lead}
      actions={
        <>
          <PrimaryCta cta={cta} useCase={useCase} />
          <TextLink href={`${LEARN_PATH}#${useCase.anchor}`}>How the payoff works</TextLink>
        </>
      }
      aside={
        // Below lg the card stays phone-sized (as on the Carry card), so the drawing fills it and the caption
        // shares its edges, rather than a wide card with the short picture floating in the middle.
        <div className="card pdg-card w-full max-w-md lg:max-w-none">
          <div className="card-body gap-4 p-5 sm:p-6">
            <PredictGraphic />
            <p className={`text-sm ${TEXT_3}`}>{COPY.caption}</p>
          </div>
        </div>
      }
      footnote={<>{COPY.footnote}</>}
    >
      <p className={`mt-4 leading-relaxed ${TEXT_2}`}>{COPY.body}</p>
      <FactList facts={COPY.facts} />
    </UseCaseSection>
  );
}
