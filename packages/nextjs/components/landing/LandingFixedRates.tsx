"use client";

import UseCaseSection, { FactList, PointCards, PrimaryCta, TEXT_2, TEXT_3, TextLink } from "./UseCaseSection";
import FixedRateGraphic from "./graphics/FixedRateGraphic";
import { LEARN_PATH, PROTECTED_RANGE_ANCHOR, getUseCase, getUseCaseCta } from "./useCases";

const useCase = getUseCase("fixed");
const carry = getUseCase("carry");
const cta = getUseCaseCta("fixed");

/** What /borrow offers today: app/borrow/page.tsx, utils/aave/addresses.ts COLLATERAL_OPTIONS, market_whitelist.ts. */
const FACTS = [
  { label: "Borrow", value: "USDC or USDT" },
  { label: "Term", value: "30, 60 or 90 days" },
  { label: "Collateral", value: "ETH, WETH, wstETH, WBTC or cbBTC" },
  { label: "Where", value: "Aave V3 on Ethereum" },
] as const;

const POINTS = [
  {
    title: "Your loan stays on Aave.",
    body: "Collateral and debt sit in your own Aave V3 account, and the Kairos swap that fixes the rate is held in your name too.",
  },
  {
    title: "One all-in rate for the term.",
    body: "Your quote includes every fee. The swap's cost is added to the loan, so the whole debt is at the fixed rate.",
  },
  {
    title: "The protected range, before you sign.",
    body: "Your rate holds while Aave's average rate over the term stays inside it. Outside it, the swap closes early and the loan carries on at Aave's variable rate.",
    link: {
      href: `${LEARN_PATH}#${PROTECTED_RANGE_ANCHOR}`,
      label: (
        <>
          Learn more<span className="sr-only"> about the protected range</span>
        </>
      ),
    },
  },
] as const;

/**
 * Homepage §4.1: fixed-rate loans. Sells /borrow (founder decision 1); never links /fix-rate. Static in v1: no
 * quotes, the illustration (graphics/FixedRateGraphic) stands in for the live term ladder planned for v2.
 */
export default function LandingFixedRates() {
  return (
    <UseCaseSection
      useCase={useCase}
      title="Fixed-rate borrowing on Aave."
      lead="Borrow USDC or USDT against your crypto at one rate for 30, 60 or 90 days, within a protected range."
      actions={
        <>
          <PrimaryCta cta={cta} useCase={useCase} />
          <TextLink href={`${LEARN_PATH}#${useCase.anchor}`}>How a rate lock works</TextLink>
          <TextLink href={`#${carry.anchor}`}>Borrowing to earn? See carry trades</TextLink>
        </>
      }
      aside={
        // Below lg the aside stacks under the copy: size the card to the short graphic and keep it left-aligned
        // with the copy, rather than a wide card with the picture floating in the middle.
        <div className="card fxg-card w-full max-w-md lg:max-w-none">
          <div className="card-body gap-4 p-5 sm:p-6">
            <FixedRateGraphic />
            <p className={`text-xs ${TEXT_3}`}>Illustration, not real rates.</p>
          </div>
        </div>
      }
      below={<PointCards points={POINTS} />}
      footnote={
        <>
          Fixed within a protected range. After the term, or if the swap closes early, your loan continues at
          Aave&apos;s variable rate. The swap can be liquidated; the most you can lose on it is its cost (collateral,
          liquidation bounty and protocol fee), which is added to your loan. Your Aave loan can be liquidated if your
          collateral&apos;s value falls. Some wallets and tokens need a one-time approval before you open the loan. Aave
          V3 USDC and USDT on Ethereum.
        </>
      }
    >
      <p className={`mt-4 leading-relaxed ${TEXT_2}`}>
        It&apos;s an ordinary Aave V3 loan in your name, with a Kairos swap beside it that fixes the rate. One
        transaction supplies your collateral, opens the loan and locks the rate. When the term ends, the swap settles to
        your wallet and the loan carries on at Aave&apos;s variable rate.
      </p>
      <FactList facts={FACTS} />
    </UseCaseSection>
  );
}
