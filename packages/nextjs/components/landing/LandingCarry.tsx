"use client";

import UseCaseSection, { EYEBROW, PrimaryCta, SERIF, TEXT_1, TEXT_2, TextLink } from "./UseCaseSection";
import CarryGraphic from "./graphics/CarryGraphic";
import { LEARN_PATH, getUseCase, getUseCaseCta } from "./useCases";

const useCase = getUseCase("carry");
const cta = getUseCaseCta("carry");

/**
 * Illustrative numbers, not a quote. Keep BORROW_PCT at or above the live 90-day fixed rate (fee included) so the
 * example never undersells the real cost. Carry and the dollar figure are derived, so the arithmetic can't drift:
 * 7.10 − 4.80 = 2.30% a year; 10,000 × 2.30% × 90/365 ≈ $56.7, shown as ≈ +$57 (simple interest, as /carry does).
 */
const YIELD_PCT = 7.1;
const BORROW_PCT = 4.8;
const NOTIONAL_USD = 10_000;
const TERM_DAYS = 90;
const CARRY_PCT = YIELD_PCT - BORROW_PCT;
const CARRY_USD = Math.round((NOTIONAL_USD * CARRY_PCT * TERM_DAYS) / (100 * 365));
const pct = (n: number) => `${n.toFixed(2)}%`;

/** The three venues of a carry trade, as /carry describes them (app/carry/page.tsx steps). */
const STEPS = [
  {
    where: "On Aave",
    title: "Borrow",
    body: "Borrow a stablecoin on Aave, or use a loan you already hold there.",
  },
  {
    where: "On Kairos",
    title: "Fix the borrowing cost",
    body: "A Kairos swap locks that borrow rate for up to 90 days, within a protected range.",
  },
  {
    where: "Elsewhere",
    title: "Buy the yield",
    body: "Pick a yield that beats your fixed cost and buy the asset outside Kairos. Its yield and risks stay with it.",
  },
] as const;

/**
 * Homepage §4.2: carry trades. Kairos fixes the borrow leg only; the yield is bought elsewhere. Categories only,
 * never asset tickers. The aside is CarryGraphic: the same illustrative numbers, animated and labelled as such.
 */
export default function LandingCarry() {
  return (
    <UseCaseSection
      useCase={useCase}
      alt
      asideFirst
      title="Fix your borrowing cost. Find yields that beat it."
      lead="A live screen of dollar yields that clear today's Kairos fixed borrowing cost, fee included. Anything that doesn't clear it isn't listed."
      actions={
        <>
          <PrimaryCta cta={cta} useCase={useCase} />
          <TextLink href={`${LEARN_PATH}#${useCase.anchor}`}>How carry works</TextLink>
        </>
      }
      aside={
        // Below lg the card stays phone-sized, so the header, drawing and caption share one left edge.
        <div className="card cyg-card w-full max-w-md lg:max-w-none">
          <div className="card-body gap-0 p-5 sm:p-6">
            <CarryGraphic
              yieldPct={YIELD_PCT}
              borrowPct={BORROW_PCT}
              termDays={TERM_DAYS}
              caption={
                <>
                  A {pct(YIELD_PCT)} yield on a dollar asset bought elsewhere, less a {pct(BORROW_PCT)} Kairos fixed
                  borrowing cost (fee included), is +{pct(CARRY_PCT)} a year of carry: &asymp; +${CARRY_USD} on $
                  {NOTIONAL_USD.toLocaleString("en-US")} borrowed for {TERM_DAYS} days.
                </>
              }
            />
          </div>
        </div>
      }
      below={
        <ol className="grid gap-8 md:grid-cols-3 md:gap-8">
          {STEPS.map((step, i) => (
            <li key={step.title} className="border-t-2 border-[var(--uc)] pt-4">
              <p className={`flex items-center justify-between gap-3 ${EYEBROW}`}>
                <span aria-hidden="true">0{i + 1}</span>
                <span>{step.where}</span>
              </p>
              <h3 className={`${SERIF} mt-3 text-[1.375rem] leading-snug ${TEXT_1}`}>{step.title}</h3>
              <p className={`mt-2 text-[15px] leading-relaxed ${TEXT_2}`}>{step.body}</p>
            </li>
          ))}
        </ol>
      }
      footnote={
        <>
          Kairos fixes the borrow side only. You borrow on Aave and buy the yield asset elsewhere; its yield and risks
          are its own, and some assets are open only to verified or non-U.S. investors. Some yields may be fixed while
          others are variable. Carry is annualised on the amount borrowed, base yield only. Spreads can shrink or turn
          negative.
        </>
      }
    >
      <p className={`mt-4 leading-relaxed ${TEXT_2}`}>
        The screen covers savings rates, tokenized T-bills, private credit, synthetic dollars, fixed-yield tokens and
        more. Your borrowing cost holds within a protected range.
      </p>
    </UseCaseSection>
  );
}
