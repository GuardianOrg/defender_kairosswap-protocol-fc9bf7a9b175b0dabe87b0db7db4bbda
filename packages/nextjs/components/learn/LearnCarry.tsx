import { LearnCta } from "./LearnCta";
import { EYEBROW, LearnCard, LearnFootnote, LearnSection, TEXT_1, TEXT_2, TEXT_3 } from "./LearnSection";
import { getUseCase } from "~~/components/landing/useCases";

const useCase = getUseCase("carry");

/** Three venues, three steps (adapted from app/carry/page.tsx). Kairos is only step 2. */
const STEPS = [
  ["Borrow on Aave", "Borrow USDC or USDT on Aave V3, or use a loan you already have there."],
  ["Fix the rate with Kairos", "Lock that borrow rate for a term of up to 90 days."],
  [
    "Buy the yield asset elsewhere",
    "Savings rates, tokenized T-bills, synthetic dollars, private credit or fixed-yield tokens, each on its own venue.",
  ],
] as const;

/** What a Kairos lock covers in a carry trade, and what it leaves open (app/carry/page.tsx disclaimer). */
const LOCKED = [
  "Your borrow rate, on the swap's notional, for the term.",
  "It holds within the protected range, like any fixed rate on Kairos.",
];
const NOT_LOCKED = [
  "The asset's yield. Most yields float. A fixed-yield token is fixed only if you hold it to maturity, and its price moves before then.",
  "The asset's price, redemption terms and issuer risk, including depegs.",
  "Liquidation of your Aave loan if your collateral falls in value.",
  "What it costs to lock again after the term.",
];

/** Swaps 101 #carry: the borrow leg is locked, the yield leg is not. */
export const LearnCarry = () => (
  <LearnSection
    id={useCase.anchor}
    eyebrow={useCase.eyebrow}
    accent={useCase.accentVar}
    title="Lock the borrowing cost, not the yield"
    lead="A carry trade borrows at one rate and holds an asset that pays more. The usual risk is that the borrowing rate rises and eats the gap. Kairos fixes that rate; the yield is still up to the asset."
  >
    <ol className="grid gap-6 md:grid-cols-3">
      {STEPS.map(([title, body], i) => (
        <li key={title} className="border-t-2 border-[var(--l-accent-2)] pt-3">
          <p className={`font-mono text-xs ${TEXT_3}`}>0{i + 1}</p>
          <p className={`font-semibold ${TEXT_1}`}>{title}</p>
          <p className={`mt-1 text-sm leading-relaxed ${TEXT_2}`}>{body}</p>
        </li>
      ))}
    </ol>
    <p className={`mt-6 max-w-3xl text-sm leading-relaxed ${TEXT_2}`}>
      Three venues are involved: Aave lends, Kairos fixes the rate, and the asset comes from its own issuer or market.
    </p>

    <div className="mt-10 grid gap-4 md:grid-cols-2">
      <LearnCard title="Locked" accent={useCase.accentVar}>
        <ul className="list-disc space-y-2 pl-5">
          {LOCKED.map(item => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </LearnCard>
      <LearnCard title="Not locked">
        <ul className="list-disc space-y-2 pl-5">
          {NOT_LOCKED.map(item => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </LearnCard>
    </div>

    <div className="card mt-10 max-w-2xl">
      <div className="card-body gap-3 p-5 sm:p-6">
        <p className={EYEBROW}>Illustrative, not a current quote</p>
        <p className={`font-mono text-lg leading-snug sm:text-xl ${TEXT_1}`}>
          Earn 7.10% − borrow 4.80% fixed = +2.30% a year
        </p>
        <p className={`text-sm ${TEXT_2}`}>About +$57 on $10,000 borrowed, over 90 days.</p>
      </div>
    </div>

    <p className={`mt-8 max-w-3xl text-base leading-relaxed ${TEXT_2}`}>
      The carry screen lists only trades whose current yield beats today&apos;s fixed borrowing cost, protocol fee
      included. If nothing clears it, nothing is listed.
    </p>

    <div className="mt-8 flex flex-wrap gap-3 empty:hidden">
      <LearnCta target="carry" />
    </div>

    <LearnFootnote>
      Kairos fixes the borrow side only. You borrow on Aave and buy the yield asset elsewhere; its yield and risks are
      its own. Carry is annualised on the amount borrowed, base yield only, without incentives. Spreads can shrink or
      turn negative after you enter.
    </LearnFootnote>
  </LearnSection>
);
