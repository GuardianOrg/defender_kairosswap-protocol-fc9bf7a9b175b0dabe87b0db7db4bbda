import { LearnSection, TEXT_1, TEXT_2 } from "./LearnSection";

const FAQ: { q: string; a: string }[] = [
  {
    q: "Is a fixed rate fixed no matter what?",
    a: "No. It holds while Aave's average rate stays inside the protected range shown on your quote. A sustained move beyond it closes the lock early, and your loan is variable again for the rest of the term.",
  },
  {
    q: "Do I have to move my Aave loan?",
    a: "No. A new fixed-rate loan is opened on Aave in your name, and a loan you already have stays where it is. Kairos adds a swap next to the loan; it never takes the loan over.",
  },
  {
    q: "What happens when the term ends?",
    a: "The swap settles: its collateral comes back to your wallet, plus or minus the rate difference. It does not repay Aave for you. Your loan continues at the variable rate until you repay it or lock it again.",
  },
  {
    q: "What is the most I can lose?",
    a: "On a swap, the collateral, liquidation bounty and protocol fee you post, shown before you sign. A loan on Aave carries Aave's own risks too, including liquidation if your collateral falls in value.",
  },
  {
    q: "Who is on the other side of my swap?",
    a: "The market's pool, funded by liquidity providers. It locks collateral to back each swap and earns the fees built into the fixed rate.",
  },
  {
    q: "Which chains and rates are supported?",
    a: `Live today on Ethereum: Aave V3's USDC and USDT borrow rates, with terms of 1, 30, 60 and 90 days, and Morpho Blue's cbBTC/USDC borrow rate, with terms of 30, 60 and 90 days. Fixed-rate loans use Aave's 30-, 60- and 90-day terms. On Base, the order book and Predict trade daily series on Aave and Compound USDC borrow rates and Hyperliquid BTC funding, plus 7-day series on Aave and Compound.`,
  },
  {
    q: "Is my position an NFT?",
    a: "Positions are recorded onchain in your name. You can optionally wrap one as an ERC-721 NFT to make it transferable.",
  },
  {
    q: "Can I use Kairos from the United States?",
    a: "No. Kairos is not available to U.S. persons, including U.S.-organised entities, or in other restricted regions.",
  },
];

/** Swaps 101 #faq. Native details/summary (DaisyUI collapse), so it works without JavaScript. */
export const LearnFaq = () => (
  <LearnSection id="faq" eyebrow="FAQ" title="Short answers">
    <div className="join join-vertical w-full max-w-3xl">
      {FAQ.map(({ q, a }) => (
        <details key={q} className="collapse collapse-arrow join-item border border-[var(--l-glass-border)]">
          <summary className={`collapse-title min-h-11 font-semibold ${TEXT_1}`}>{q}</summary>
          <div className={`collapse-content text-[15px] leading-relaxed ${TEXT_2}`}>
            <p>{a}</p>
          </div>
        </details>
      ))}
    </div>
  </LearnSection>
);
