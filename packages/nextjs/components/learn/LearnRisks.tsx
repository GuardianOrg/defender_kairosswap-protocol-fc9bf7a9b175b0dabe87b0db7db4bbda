import Link from "next/link";
import { LearnCard, LearnFootnote, LearnSection } from "./LearnSection";
import { AUDITS } from "~~/utils/heroStats";

/**
 * Swaps 101 #risks. Sources: max loss = Total Required (OrderWidget.tsx); fee cap MAX_PROTOCOL_FEE_RATE 3%
 * (hardhat Admin.sol) applied per year of term (SwapCore.sol); settlement on Aave's variable-borrow index
 * (CumulativeIndexBorrowAave.sol); 24h TWAR base rate and signed premium (blog: how-kairos-secures-its-oracles);
 * MIN_SAFE_HF 1.1 (app/borrow/page.tsx); access rules (app/terms/page.tsx, utils/geoRestrictions.ts); audit
 * reports link (AUDITS.reportUrl, utils/heroStats.ts).
 */
export const LearnRisks = () => (
  <LearnSection
    id="risks"
    eyebrow="Risks"
    title="Know the worst case before you sign"
    lead="What you are relying on, and what can go wrong, in plain words."
  >
    <div className="grid gap-4 md:grid-cols-2">
      <LearnCard title="Liquidation">
        <p>
          Each side of a swap posts limited collateral. If the rate moves far enough against your position before
          expiry, it is liquidated and you lose the collateral and bounty you posted.
        </p>
        <p>
          A fixed-rate loan carries a second, separate risk: Aave can liquidate the loan if your collateral falls in
          value. The loan page won&apos;t open a loan below a health factor of 1.1.
        </p>
      </LearnCard>

      <LearnCard title="The protected range">
        <p>
          A fixed rate holds only while Aave&apos;s average rate stays inside its protected range. Above it, the swap
          pays its maximum early and closes; below it, the swap is liquidated. Either way your loan is variable again
          for the rest of the term.
        </p>
      </LearnCard>

      <LearnCard title="Maximum loss and fees">
        <p>
          The most you can lose on a swap is the collateral, liquidation bounty and protocol fee you post. Every quote
          shows it before you sign.
        </p>
        <p>
          The protocol fee is capped onchain at 3% a year of the notional, charged up front for the term. The fixed rate
          also includes a utilization fee and a risk premium, paid to the pool.
        </p>
      </LearnCard>

      <LearnCard title="Oracle design">
        <p>
          Swaps settle on the growth of the lender&apos;s variable-borrow index (Aave V3 or Morpho Blue) from entry to
          expiry, read straight from the lender. On Aave, the fixed quote is priced from a trailing average of that
          index, over 12 or 24 hours depending on the term, computed onchain, plus a risk premium. On Morpho Blue, a
          24-hour trailing average is blended with the target rate from Morpho&apos;s interest rate model, which carries
          most of the weight at these terms, plus a risk premium.
        </p>
        <p>
          On swaps, the premium is the one offchain input: a signed feed whose moves are bounded onchain. If an oracle
          can&apos;t give a valid reading, new swaps are refused rather than priced on a guess.
        </p>
        <p>
          Order book series on Base settle differently. Aave and Compound series read the lender&apos;s index on Base.
          Hyperliquid&apos;s BTC funding is reported to Base through a Chainlink CRE feed, so that series relies on an
          offchain source.
        </p>
        <p>
          <Link
            href="/blog/how-kairos-secures-its-oracles"
            className="link font-semibold inline-flex min-h-11 items-center md:min-h-0"
          >
            How our oracles work
          </Link>
        </p>
      </LearnCard>

      <LearnCard title="Smart contracts and audits">
        <p>
          Smart contracts can have bugs, and onchain losses are usually permanent. Audits reduce that risk; they
          don&apos;t remove it.
        </p>
        <p>
          <a
            href={AUDITS.reportUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="link font-semibold inline-flex min-h-11 items-center md:min-h-0"
          >
            Read the audit reports
          </a>
        </p>
      </LearnCard>

      <LearnCard title="Who can use Kairos">
        <p>
          Kairos is not available to U.S. persons, including U.S.-organised entities, or in sanctioned or otherwise
          restricted regions. Trading through a VPN is blocked.
        </p>
      </LearnCard>
    </div>

    <LearnFootnote>
      Rates are estimates until your transaction executes onchain. Nothing on this page is investment advice. See the{" "}
      <Link href="/terms" className="link">
        Terms of Service
      </Link>
      .
    </LearnFootnote>
  </LearnSection>
);
