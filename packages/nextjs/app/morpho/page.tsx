import { ArrowTrendingUpIcon, BanknotesIcon } from "@heroicons/react/24/outline";
import { ProtocolLanding } from "~~/components/ProtocolLanding";
import { SERIF } from "~~/components/guided/serif";
import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

export const metadata = getMetadata({
  title: "Morpho Rate Swaps",
  description:
    "Trade in and out of fixed rates on Morpho. Borrowers and lenders on Morpho Blue (variable) and Morpho Midnight (fixed) use one cbBTC/USDC rate swap to switch sides.",
});

type Side = "long" | "short";
type Cell = { side: Side; from: string; to: string; text: string };

// Rows: where the position lives. Columns: borrower / lender. Long = profits when the rate rises.
const RATE_MATRIX: { venue: string; kind: string; borrower: Cell; lender: Cell }[] = [
  {
    venue: "Morpho Blue",
    kind: "Variable rate",
    borrower: {
      side: "long",
      from: "Variable",
      to: "Fixed",
      text: "You pay Blue's variable borrow rate. A long swap pays out as that rate rises, so your all-in cost stays near the fixed rate you lock.",
    },
    lender: {
      side: "short",
      from: "Variable",
      to: "Fixed",
      text: "You earn Blue's variable supply rate. A short swap pays out as rates fall, so your yield stays near the fixed rate you lock.",
    },
  },
  {
    venue: "Morpho Midnight",
    kind: "Fixed rate, fixed term",
    borrower: {
      side: "short",
      from: "Fixed",
      to: "Variable",
      text: "Locked into a fixed rate until maturity? A short swap gains when rates fall, so you capture cheaper money without repaying early.",
    },
    lender: {
      side: "long",
      from: "Fixed",
      to: "Variable",
      text: "Lent at a fixed rate? A long swap gains when rates rise, so a rate spike doesn't leave your loan book stuck below market.",
    },
  },
];

const SideBadge = ({ side }: { side: Side }) => (
  <span className={`badge badge-sm font-mono uppercase ${side === "long" ? "badge-success" : "badge-error"}`}>
    {side === "long" ? "Go long ↑" : "Go short ↓"}
  </span>
);

const MatrixCell = ({ role, cell }: { role: string; cell: Cell }) => (
  <div className="card border border-base-content/10 bg-base-200/60">
    <div className="card-body gap-2 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs uppercase tracking-widest text-base-content/60">{role}</span>
        <SideBadge side={cell.side} />
      </div>
      <h4 className="text-lg font-semibold">
        {cell.from} <span className="text-primary">→</span> {cell.to}
      </h4>
      <p className="text-sm text-base-content/70">{cell.text}</p>
    </div>
  </div>
);

const FixedRateMatrix = () => (
  <div className="mt-12">
    <div className="text-center">
      <h2 className={`${SERIF} text-3xl sm:text-4xl`}>
        Trade in and out of <em className="text-primary">fixed rates</em>
      </h2>
      <p className="mx-auto mt-3 max-w-2xl text-base-content/70">
        Borrowers and lenders on both Morpho Blue and Morpho Midnight use the same swap to switch between variable and
        fixed, in either direction, without touching their Morpho position.
      </p>
    </div>
    <div className="mt-8 grid gap-6">
      {RATE_MATRIX.map(row => (
        <div key={row.venue} className="grid gap-4 lg:grid-cols-[12rem_1fr_1fr] lg:items-stretch">
          <div className="flex flex-col justify-center lg:pr-2">
            <h3 className={`${SERIF} text-2xl`}>{row.venue}</h3>
            <span className="font-mono text-xs uppercase tracking-widest text-base-content/60">{row.kind}</span>
          </div>
          <MatrixCell role="Borrowers" cell={row.borrower} />
          <MatrixCell role="Lenders" cell={row.lender} />
        </div>
      ))}
    </div>
    <p className="mx-auto mt-6 max-w-3xl text-center text-xs text-base-content/50">
      Kairos Morpho swaps settle in USDC on Ethereum against the Morpho Blue cbBTC/USDC borrow rate. Midnight cbBTC/USDC
      positions (on Base) and Blue supply positions are hedged against that reference rate, so expect some difference
      between the rate you hedge and the rate you pay or earn.
    </p>
  </div>
);

const MorphoPage = () => (
  <ProtocolLanding
    // Matches "Morpho Blue Ethereum USDC/cbBTC borrow index" (the reference oracles' description).
    protocol={{ key: "morpho", label: "Morpho" }}
    chain="ethereum"
    logoSrc="/images/markets/morpho.svg"
    badge="Now live on Morpho"
    subtitle="Fix a variable rate on Morpho Blue, or float a fixed one on Morpho Midnight. One cbBTC/USDC rate swap for borrowers and lenders on both, settled in USDC."
    highlight={<FixedRateMatrix />}
    useCases={[
      {
        title: "Trade the Morpho rate",
        description:
          "Have a view on cbBTC/USDC borrow demand? Go long or short the rate with leverage over 30, 60 or 90 day terms.",
        Icon: ArrowTrendingUpIcon,
      },
      {
        title: "Earn as a liquidity provider",
        description:
          "Supply USDC to the Morpho swap pools and earn utilization fees and risk premiums from traders on both sides of the rate.",
        Icon: BanknotesIcon,
      },
    ]}
  />
);

export default MorphoPage;
