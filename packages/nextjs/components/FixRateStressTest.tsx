import { RateScenario, buildRateScenarios } from "~~/utils/fixRateScenarios";

// Loan size used when the user hasn't entered a balance yet, so the table is never empty.
const EXAMPLE_AMOUNT = 100_000;

const fmt = (n: number) => new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(n));
const pct = (n: number) => `${n.toFixed(2)}%`;

const RANGE_NOTE: Record<Exclude<RateScenario["range"], "inside">, string> = {
  above: "Above protected range · partly covered",
  below: "Below protected range · swap liquidated",
};

// Neutral text with a warning-coloured rule: text-warning at 12px fails AA contrast on base-200 in light themes.
const RangeNote = ({ range }: { range: RateScenario["range"] }) =>
  range === "inside" ? null : (
    <span className="mt-1 block border-l-2 border-warning pl-1.5 font-sans text-xs text-base-content/70">
      {RANGE_NOTE[range]}
    </span>
  );

type Props = {
  /** Loan balance in token units; 0/NaN falls back to an example amount. */
  amount: number;
  tokenSymbol: string;
  variablePct?: number;
  fixedPct?: number;
  termSeconds?: number;
  termLabel?: string;
  /** Top of the lock's protected range, in % (utils/aave/math.ts protectionBand). Omitted: not priced yet. */
  capPct?: number;
  /** Bottom of the protected range, in %. */
  floorPct?: number;
  /** True when `fixedPct` already includes the protocol fee (/borrow's all-in rate). */
  feeIncluded?: boolean;
};

/**
 * "What a rate spike costs" — prices the user's current rate-lock inputs against a few variable-rate
 * scenarios, capped by the lock's protected range, next to a dated case study of a real squeeze.
 */
export const FixRateStressTest = ({
  amount,
  tokenSymbol,
  variablePct,
  fixedPct,
  termSeconds,
  termLabel,
  capPct,
  floorPct,
  feeIncluded = false,
}: Props) => {
  const isExample = !(amount > 0);
  const loan = isExample ? EXAMPLE_AMOUNT : amount;
  const ready = variablePct !== undefined && fixedPct !== undefined && !!termSeconds;
  const scenarios = ready ? buildRateScenarios(loan, variablePct, fixedPct, termSeconds, { capPct, floorPct }) : [];
  const hasRange = capPct !== undefined;
  const rangeLabel = hasRange
    ? floorPct !== undefined
      ? `${pct(Math.max(0, floorPct))} – ${pct(capPct)}`
      : `up to ${pct(capPct)}`
    : undefined;

  return (
    <section className="container mx-auto px-4 py-12 md:py-16 max-w-6xl border-t border-base-300">
      <span className="badge badge-outline badge-warning mb-4 font-mono uppercase tracking-widest">Stress test</span>
      <h2 className="text-3xl font-bold tracking-tight">What a rate spike costs you</h2>
      <p className="mt-3 text-base-content/70 max-w-2xl">
        Variable rates follow pool utilization. When a lending pool runs dry, rates can jump several times over in a
        day, and every borrower in the pool pays it.
      </p>

      <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] gap-6 md:gap-10 mt-8 md:mt-10 items-start">
        {/* Scenario table — driven by the rate-lock widget above */}
        <div className="card bg-base-200 border border-base-content/10">
          <div className="card-body gap-4">
            <p className="font-mono text-xs uppercase tracking-widest text-base-content/60">
              Interest on {fmt(loan)} {tokenSymbol}
              {isExample && " (example)"}
              {termLabel && ` over ${termLabel}`}
            </p>
            {!ready ? (
              <p className="text-sm text-base-content/60">
                Enter a loan balance in the rate lock above to price these scenarios with live rates.
              </p>
            ) : (
              <>
                {rangeLabel && (
                  <p className="text-xs text-base-content/60">
                    Protected range: <span className="font-mono text-base-content">{rangeLabel}</span>
                  </p>
                )}
                {/* Phones: one stacked row per scenario, so every figure is visible without a side-scroll. */}
                <div className="sm:hidden">
                  <p className="text-xs text-base-content/60 mb-3">
                    Locked at <span className="font-mono text-base-content">{pct(fixedPct)}</span> vs variable
                    averaging:
                  </p>
                  <ul className="divide-y divide-base-content/10">
                    {scenarios.map(s => (
                      <li key={s.label} className="py-3 first:pt-0 last:pb-0">
                        <p className="text-sm">
                          {s.label} <span className="font-mono text-warning">{pct(s.variablePct)}</span>
                          <RangeNote range={s.range} />
                        </p>
                        <dl className="grid grid-cols-3 gap-2 mt-1.5">
                          <div className="min-w-0">
                            <dt className="text-[11px] uppercase tracking-wide text-base-content/60">Unhedged</dt>
                            <dd className="font-mono text-sm">{fmt(s.unhedged)}</dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="text-[11px] uppercase tracking-wide text-base-content/60">Locked</dt>
                            <dd className="font-mono text-sm">{fmt(s.locked)}</dd>
                          </div>
                          <div className="min-w-0">
                            <dt className="text-[11px] uppercase tracking-wide text-base-content/60">
                              {s.saved > 0 ? "Saved" : "Premium"}
                            </dt>
                            <dd
                              className={`font-mono text-sm ${s.saved > 0 ? "text-success" : "text-base-content/60"}`}
                            >
                              {s.saved > 0 ? `+${fmt(s.saved)}` : fmt(-s.saved)}
                            </dd>
                          </div>
                        </dl>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="hidden sm:block overflow-x-auto">
                  <table className="table table-sm">
                    <thead>
                      <tr>
                        <th>If variable averages</th>
                        <th className="text-right">Unhedged</th>
                        <th className="text-right">Locked at {pct(fixedPct)}</th>
                        <th className="text-right">Difference</th>
                      </tr>
                    </thead>
                    <tbody className="font-mono">
                      {scenarios.map(s => (
                        <tr key={s.label}>
                          <td>
                            <span className="font-sans">{s.label}</span>{" "}
                            <span className="text-warning">{pct(s.variablePct)}</span>
                            <RangeNote range={s.range} />
                          </td>
                          <td className="text-right">{fmt(s.unhedged)}</td>
                          <td className="text-right">{fmt(s.locked)}</td>
                          <td className={`text-right ${s.saved > 0 ? "text-success" : "text-base-content/60"}`}>
                            {s.saved > 0 ? `+${fmt(s.saved)} saved` : `${fmt(-s.saved)} premium`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <p className="text-xs text-base-content/50">
              Illustrative: simple interest over one term, {feeIncluded ? "including" : "excluding"} the protocol fee.
              The premium row is what the lock costs if rates stay calm — the price of the protection.
            </p>
            {ready && (
              <p className="text-xs text-base-content/50">
                {hasRange
                  ? "Above the protected range the swap pays out its maximum and closes early, and the loan floats for the rest of the term. Below it the swap is liquidated and its collateral and liquidation bounty are forfeited (the bounty is not in these figures)."
                  : "These figures assume the lock covers every rate shown. It only holds inside its protected range, which is priced with your quote."}
              </p>
            )}
          </div>
        </div>

        {/* Case study. Arithmetic for the mainnet 30d USDC market (2x leverage, 2% liquidation incentive,
            hardhat/tasks/prodMarkets.config.ts MAINNET_30D_PARAMS), taking the base rate ≈ the 5% fixed rate:
            unhedged 1M × 14% × 30/365 ≈ 11,507; max payout = pool backing × (1 − 0.02)
            ≈ (1M × 5% × 30/365 ÷ 2) × 0.98 ≈ 2,014, i.e. a cap ≈ 5% + 2.45% ≈ 7.5%;
            locked ≈ 11,507 − 2,014 ≈ 9,493 (vs 4,110 at a flat 5%). */}
        <div className="card bg-base-100 border border-warning/30">
          <div className="card-body gap-3">
            <p className="font-mono text-xs uppercase tracking-widest text-warning">Case study · April 2026</p>
            <h3 className="card-title text-lg">The Aave USDC squeeze</h3>
            <p className="text-sm text-base-content/70">
              After the KelpDAO rsETH bridge exploit, withdrawals drove Aave&apos;s USDC pool to nearly 100%
              utilization. Borrow rates hit their ~14% ceiling within days, and a governance proposal followed to raise
              the ceiling toward 40–50% to pull in new deposits.
            </p>
            <div className="stats stats-vertical bg-base-200 mt-2">
              <div className="stat py-3">
                <div className="stat-title max-lg:whitespace-normal">$1M borrowed for 30 days at 14%</div>
                <div className="stat-value text-2xl text-error">≈ $11,500</div>
                <div className="stat-desc max-lg:whitespace-normal">unhedged interest</div>
              </div>
              <div className="stat py-3">
                <div className="stat-title max-lg:whitespace-normal">Same loan, locked at 5%</div>
                <div className="stat-value text-2xl text-warning">≈ $9,500</div>
                <div className="stat-desc max-lg:whitespace-normal">
                  vs ≈ $4,100 if 5% held all month: the spike is only partly covered
                </div>
              </div>
            </div>
            <p className="text-xs text-base-content/50">
              A 5% lock on the 30-day market covers a rise up to the top of its protected range, roughly 7.5%. Above
              that the swap pays out its maximum, about $2,000, and closes early, and the loan pays the variable rate
              for the rest of the month. Figures are illustrative and exclude the protocol fee.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
};
