import { LearnCta } from "./LearnCta";
import { EYEBROW, LearnCard, LearnFootnote, LearnSection, SERIF, TEXT_1, TEXT_2, TEXT_3 } from "./LearnSection";
import { PROTECTED_RANGE_ANCHOR, getUseCase } from "~~/components/landing/useCases";

const useCase = getUseCase("fixed");

/**
 * Worked example of the protected range. Band math (utils/aave/math.ts protectionBand): cap = s + P(1-i)/(N·T),
 * floor = s - C/(N·T); with both sides' collateral sized at rate·T/leverage (SwapFormulas.sol) that is roughly
 * s·(1 - 1/L) to s + b·(1 - i)/L. At 5%, 30 days, 2x, i = 2%: about 2.5% to 7.45%.
 */
const EXAMPLE = [
  {
    title: "A short spike is absorbed.",
    body: "What counts is Aave's average over the term. A week at 10% in an otherwise 5% month averages about 6.2%: inside the range, so your rate holds.",
  },
  {
    title: "A sustained move closes the lock early.",
    body: "If Aave's rate sits at 9% from day one, the swap reaches its maximum payout around day 18, pays it to you and closes. Your loan is variable for the rest of the term.",
  },
  {
    title: "A collapse costs the swap collateral.",
    body: "If Aave averages below about 2.5%, the swap is liquidated and you lose its collateral. Your loan keeps accruing, at that low variable rate.",
  },
];

/** Swaps 101 #fixed-rates: how the fixed rate is built and where it stops holding. */
export const LearnFixedRates = () => (
  <LearnSection
    id={useCase.anchor}
    eyebrow={useCase.eyebrow}
    accent={useCase.accentVar}
    title="One rate for the term, within a protected range"
    lead="Aave's variable borrow rate can change with every block. A Kairos fixed-rate loan gives you one rate for 30, 60 or 90 days on USDC or USDT borrowed on Aave V3, on Ethereum, within a protected range."
  >
    <div className="grid gap-4 md:grid-cols-2">
      <LearnCard title="How the fixed rate is built" accent={useCase.accentVar}>
        <p>
          Your loan stays on Aave, in your name, at Aave&apos;s variable rate. Kairos adds a swap next to it: you pay a
          fixed rate and receive Aave&apos;s variable rate. When Aave&apos;s rate rises, the swap pays you the
          difference; when it falls, you pay it. Net, your cost lands near the fixed rate.
        </p>
        <p>
          The fixed rate starts from Aave&apos;s recent average rate and adds a utilization fee and a risk premium, both
          paid to the pool on the other side. A protocol fee comes on top. Fixed rates often sit above today&apos;s
          variable rate: you are paying for certainty over the whole term.
        </p>
      </LearnCard>
      <LearnCard title="Two ways in">
        <p>
          <span className={`font-semibold ${TEXT_1}`}>A new loan.</span> Pick USDC or USDT, a term, and your collateral:
          ETH, WETH, wstETH, WBTC or cbBTC. One signed transaction supplies the collateral to Aave, borrows, and buys
          the swap, whose cost is added to the loan. Some wallets need a one-time approval first.
        </p>
        <p>
          <span className={`font-semibold ${TEXT_1}`}>A loan you already have.</span> Already borrowing on Aave? You can
          fix the rate on that loan too, without refinancing or moving it.
        </p>
      </LearnCard>
    </div>

    <div className="mt-14 grid gap-10 lg:grid-cols-[1fr_minmax(0,26rem)] lg:gap-12">
      <div>
        <h3 id={PROTECTED_RANGE_ANCHOR} className={`${SERIF} text-3xl leading-tight ${TEXT_1}`}>
          Why the rate holds within a range
        </h3>
        <div className={`mt-5 space-y-4 text-base leading-relaxed ${TEXT_2}`}>
          <p>
            Both sides of a swap post limited collateral: you, and the pool that backs it. That sets a range for
            Aave&apos;s average rate over the term, called the protected range. Inside it, your rate stays fixed.
            Outside it, the swap closes early:
          </p>
          <ul className="list-disc space-y-2 pl-5">
            <li>
              <span className={`font-semibold ${TEXT_1}`}>Above the top,</span> the pool&apos;s backing runs out. The
              swap pays you its maximum early and closes, and your loan continues at the variable rate.
            </li>
            <li>
              <span className={`font-semibold ${TEXT_1}`}>Below the bottom,</span> your swap collateral runs out. The
              swap is liquidated, you lose that collateral, and your loan continues at the lower variable rate.
            </li>
          </ul>
          <p>
            As a rule of thumb the range runs from about (1 − 1/L) to (1 + 1/L) times the fixed rate, where L is the
            market&apos;s leverage multiplier. The 30- and 60-day markets use 2x, so roughly half to one and a half
            times the fixed rate. The 90-day markets use 1.75x, a little wider. The loan quote shows your exact range,
            and you confirm it before you sign.
          </p>
          <p>
            When the term ends, the swap settles to your wallet; it does not repay Aave. From then on your loan is
            variable again until you lock it again or repay it.
          </p>
        </div>
      </div>

      <div className="card self-start">
        <div className="card-body gap-4 p-5 sm:p-6">
          <p className={EYEBROW}>Worked example</p>
          <p className={`text-lg font-semibold leading-snug ${TEXT_1}`}>5% fixed for 30 days, at 2x</p>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <p className={`text-xs ${TEXT_3}`}>Fixed rate</p>
              <p className={`font-mono text-xl sm:text-2xl ${TEXT_1}`}>5.0%</p>
            </div>
            <div>
              <p className={`text-xs ${TEXT_3}`}>Protected range</p>
              <p className={`font-mono text-xl sm:text-2xl ${TEXT_1}`}>≈2.5–7.5%</p>
            </div>
          </div>
          <ul className="space-y-3">
            {EXAMPLE.map(({ title, body }) => (
              <li key={title} className={`text-sm leading-relaxed ${TEXT_2}`}>
                <span className={`font-semibold ${TEXT_1}`}>{title}</span> {body}
              </li>
            ))}
          </ul>
          <p className={`text-xs leading-relaxed ${TEXT_3}`}>
            Illustrative. Assumes the fees in the rate are small next to the rate itself. Your quote shows the real
            range.
          </p>
        </div>
      </div>
    </div>

    <div className="mt-10 flex flex-wrap gap-3 empty:hidden">
      <LearnCta target="fixed" />
    </div>

    <LearnFootnote>
      Fixed within a protected range. Swap collateral can be liquidated; the most you can lose on the swap is the
      collateral, liquidation bounty and protocol fee you post. Your Aave loan carries Aave&apos;s own risks, including
      liquidation if your collateral falls in value. Aave V3 USDC and USDT on Ethereum.
    </LearnFootnote>
  </LearnSection>
);
