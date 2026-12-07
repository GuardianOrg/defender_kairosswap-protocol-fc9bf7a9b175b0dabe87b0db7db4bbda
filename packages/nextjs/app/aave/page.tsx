import Link from "next/link";
import { ArrowTrendingUpIcon, BanknotesIcon, LockClosedIcon, ShieldCheckIcon } from "@heroicons/react/24/outline";
import { ProtocolLanding } from "~~/components/ProtocolLanding";
import { SERIF } from "~~/components/guided/serif";
import { COLLATERAL_OPTIONS } from "~~/utils/aave/addresses";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Aave Rate Swaps",
  description:
    "Interest rate swaps on Aave V3's USDC and USDT borrow rates. Fix your Aave borrow cost, lock in lending yield, trade the rate, or earn as an LP.",
});

// Collateral /borrow offers on Ethereum, from its own config. ETH and WETH are one asset, so the
// wrapped duplicate is dropped from the sentence.
const COLLATERAL_LIST = (() => {
  const symbols = (COLLATERAL_OPTIONS[1] ?? []).map(o => o.symbol).filter(s => s !== "WETH");
  return symbols.length > 1 ? `${symbols.slice(0, -1).join(", ")} or ${symbols.at(-1)}` : (symbols[0] ?? "collateral");
})();

// What /borrow's one transaction does, in order (mirrors its "What happens when you sign" section).
const BORROW_FIXED_STEPS = [
  ["Collateral goes in", `Your ${COLLATERAL_LIST} is supplied to Aave V3 in your name.`],
  ["The loan comes out", "Aave lends you USDC or USDT at its variable rate."],
  ["The rate is locked", "Part of the loan buys a Kairos swap that pays Aave's variable rate while you pay fixed."],
  ["The term ends", "The swap settles to your wallet. Your Aave loan carries on at the variable rate."],
] as const;

const BorrowFixedSection = () => (
  <div className="mt-12 rounded-box border border-primary/30 bg-base-200/60 p-6 md:p-10">
    <div className="grid gap-8 lg:grid-cols-[minmax(0,22rem)_1fr] lg:gap-12">
      <div>
        <span className="badge badge-outline badge-primary font-mono uppercase tracking-widest">Borrow Fixed</span>
        <h2 className={`${SERIF} mt-4 text-3xl leading-tight sm:text-4xl`}>
          A fixed-rate Aave loan in <em className="text-primary">one transaction</em>
        </h2>
        <p className="mt-3 text-base-content/70">
          Pick your collateral, amount and term. Kairos opens the Aave loan and locks its rate in the same transaction,
          so you know your interest cost for the whole term. Your loan and collateral stay on Aave, in your name.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link href="/borrow" className="btn btn-primary">
            Borrow at a fixed rate
          </Link>
          <Link href="/fix-rate" className="btn btn-outline">
            Already borrowing? Fix your rate
          </Link>
        </div>
      </div>
      <ol className="grid content-start gap-6 sm:grid-cols-2">
        {BORROW_FIXED_STEPS.map(([title, body], i) => (
          <li key={title} className="flex gap-4">
            <span className={`${SERIF} text-4xl leading-none text-primary`}>{i + 1}</span>
            <div>
              <h3 className="font-semibold">{title}</h3>
              <p className="mt-1 text-sm text-base-content/70">{body}</p>
            </div>
          </li>
        ))}
      </ol>
    </div>
    <p className="mt-8 text-xs text-base-content/50">
      The fixed rate holds only while Aave&apos;s rate averages inside the swap&apos;s protected range, and your Aave
      position can be liquidated if your collateral&apos;s value falls. See the risks on the Borrow Fixed page before
      borrowing.
    </p>
  </div>
);

const AavePage = () => (
  <ProtocolLanding
    // Matches "Aave V3 Ethereum USDC variable borrow index" (the reference oracles' description).
    protocol={{ key: "aave", label: "Aave" }}
    chain="ethereum"
    logoSrc="/images/markets/aave.svg"
    badge="Live on Aave V3"
    highlight={<BorrowFixedSection />}
    subtitle="Trade, hedge or fix the Aave V3 USDC and USDT variable borrow rates on Ethereum. Settled in stablecoins, with no change to your Aave position."
    useCases={[
      {
        title: "Fix your Aave borrow rate",
        description:
          "Borrowing USDC or USDT on Aave? Go long the rate: the swap pays out as the borrow rate climbs, offsetting your extra interest so your cost stays near the fixed rate you locked.",
        Icon: LockClosedIcon,
      },
      {
        title: "Lock in lending yield",
        description:
          "Supplying stablecoins to Aave? Go short the rate so a falling rate is offset by the swap, turning variable income into a predictable return.",
        Icon: ShieldCheckIcon,
      },
      {
        title: "Trade the Aave rate",
        description:
          "Have a view on stablecoin borrow demand? Go long or short the rate with leverage across 1, 30, 60 and 90 day terms.",
        Icon: ArrowTrendingUpIcon,
      },
      {
        title: "Earn as a liquidity provider",
        description:
          "Supply USDC or USDT to the Aave swap pools and earn utilization fees and risk premiums from traders on both sides of the rate.",
        Icon: BanknotesIcon,
      },
    ]}
  />
);

export default AavePage;
