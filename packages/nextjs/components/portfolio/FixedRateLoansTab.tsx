"use client";

import { useState } from "react";
import Link from "next/link";
import { LockRateModal } from "~~/components/fixedRateLoan/LockRateModal";
import { ProtectionBand } from "~~/components/fixedRateLoan/ProtectionBand";
import { EmptyState } from "~~/components/ui/EmptyState";
import { PanelSkeleton } from "~~/components/ui/Skeletons";
import { useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { aprToApy, effectiveRate, rayToApr } from "~~/utils/aave/math";
import { marketLabel } from "~~/utils/analytics";
import {
  FixedRateLoanView,
  PairedSwap,
  formatCountdown,
  formatDate,
  formatHealthFactor,
  formatPct,
  formatPctWad,
  formatTokenAmount,
  formatUsd,
  healthFactorClass,
  useFixedRateLoans,
} from "~~/utils/fixedRateLoan";
import { formatSwapTerm } from "~~/utils/swapMarkets";

/** Hedges covering at least this share of the debt count as "fixed" — no Lock-rate nudge below it. */
export const FULLY_HEDGED_BPS = 9_500;

const Stat = ({
  label,
  value,
  valueClass,
  sub,
}: {
  label: string;
  value: string;
  valueClass?: string;
  sub?: string;
}) => (
  <div className="stat px-4 py-3">
    <div className="stat-title text-xs">{label}</div>
    <div className={`stat-value text-xl font-mono ${valueClass ?? ""}`}>{value}</div>
    {sub && <div className="stat-desc">{sub}</div>}
  </div>
);

/** marketLabel() of the swaps a Settle covers when they are all in one market, for its transaction events. */
const settleMarket = (symbol: string, swaps: PairedSwap[]): string | undefined => {
  const labels = swaps.map(p => marketLabel(symbol, p.swap.swapTerm, p.market?.rateType));
  return labels.every(label => label === labels[0]) ? labels[0] : undefined;
};

const HedgeRow = ({ p, decimals, symbol }: { p: PairedSwap; decimals: number; symbol: string }) => (
  <tr>
    <td className="font-mono">
      {formatTokenAmount(p.notional, decimals)} {symbol}
    </td>
    <td className="font-mono text-primary">{formatPctWad(p.swapRateWad)}</td>
    <td>{formatSwapTerm(p.swap.swapTerm)}</td>
    <td>
      <div>{formatDate(p.expiry)}</div>
      <div className="text-xs text-base-content/60">{formatCountdown(p.expiry)}</div>
    </td>
    <td className="font-mono text-xs">
      {p.band ? `${formatPctWad(p.band.floorWad > 0n ? p.band.floorWad : 0n)} – ${formatPctWad(p.band.capWad)}` : "--"}
    </td>
    <td>{p.viaRouter && <span className="badge badge-outline badge-primary badge-sm">Borrow Fixed</span>}</td>
  </tr>
);

const LoanCard = ({
  loan,
  aaveUrl,
  canTransact,
  onLockRate,
  onSettled,
}: {
  loan: FixedRateLoanView;
  aaveUrl: string;
  canTransact: boolean;
  onLockRate: () => void;
  onSettled: () => void;
}) => {
  const { reserve, coverage } = loan;
  const symbol = loan.symbol;
  const decimals = reserve?.decimals ?? 6;
  const variableApr = rayToApr(loan.variableBorrowRateRay);
  const blendedFixed = coverage.blendedRateWad !== undefined ? Number(coverage.blendedRateWad) / 1e18 : undefined;
  const effective =
    blendedFixed !== undefined
      ? effectiveRate(loan.debt, coverage.hedged, blendedFixed, aprToApy(variableApr))
      : aprToApy(variableApr);
  const coveragePct = Number.isFinite(coverage.coverageBps) ? coverage.coverageBps / 100 : undefined;
  const underHedged = loan.debt > 0n && coverage.coverageBps < FULLY_HEDGED_BPS;
  const { writeContractAsync: settle, isMining: settling } = useScaffoldWriteContract({ contractName: "SwapCore" });
  const lastEndedAt = loan.lastEnded ? (loan.lastEnded.swap.closedTimestamp ?? loan.lastEnded.expiry) : undefined;

  return (
    <div className="card bg-base-200 border border-base-content/10">
      <div className="card-body gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="card-title">{symbol} loan · Aave V3</h3>
          {loan.debt > 0n &&
            (coverage.coverageBps >= FULLY_HEDGED_BPS ? (
              <span className="badge badge-success">Fixed</span>
            ) : coverage.hedged > 0n ? (
              <span className="badge badge-warning">Partly fixed</span>
            ) : (
              <span className="badge badge-warning badge-outline">Variable</span>
            ))}
        </div>

        <div className="stats stats-vertical sm:stats-horizontal bg-base-100 w-full">
          <Stat label="Outstanding debt" value={`${formatTokenAmount(loan.debt, decimals)} ${symbol}`} />
          <Stat
            label="Fixed rate"
            value={blendedFixed !== undefined ? formatPct(blendedFixed) : "—"}
            valueClass="text-primary"
            sub={coveragePct !== undefined ? `${coveragePct.toFixed(0)}% of debt` : undefined}
          />
          <Stat
            label="Aave variable rate"
            value={formatPct(aprToApy(variableApr))}
            valueClass="text-warning"
            sub="APY now"
          />
          <Stat label="Your effective rate" value={formatPct(effective)} />
        </div>

        {coverage.coverageBps > 10_000 && (
          <div className="alert alert-info py-2 text-sm">
            <span>
              Your swaps fix more than your current debt ({formatTokenAmount(coverage.hedged, decimals)} {symbol}). The
              extra keeps paying or charging the rate difference until it expires.
            </span>
          </div>
        )}

        {loan.active.length > 0 && (
          <div className="overflow-x-auto">
            <table className="table table-sm">
              <thead>
                <tr>
                  <th>Fixed amount</th>
                  <th>Rate</th>
                  <th>Term</th>
                  <th>Expires</th>
                  <th>Protected range</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {loan.active.map(p => (
                  <HedgeRow key={p.swap.swapId} p={p} decimals={decimals} symbol={symbol} />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {loan.active[0]?.band && <ProtectionBand band={loan.active[0].band} tokenSymbol={symbol} compact />}

        {loan.awaitingSettlement.length > 0 && (
          <div className="alert alert-warning py-3 text-sm flex flex-wrap justify-between gap-3">
            <span>
              Your fixed rate ended on {formatDate(Math.min(...loan.awaitingSettlement.map(p => p.expiry)))}. This part
              of your loan is now at the variable rate ({formatPct(aprToApy(variableApr))}). Settle the swap to receive
              its payout.
            </span>
            {canTransact && (
              <button
                className="btn btn-sm btn-warning"
                disabled={settling}
                onClick={() =>
                  settle(
                    {
                      functionName: "makePayment",
                      args: [loan.awaitingSettlement.map(p => p.swap.swapId)] as any,
                    },
                    {
                      analytics: {
                        product: "borrow_fixed",
                        action: "settle",
                        market: settleMarket(symbol, loan.awaitingSettlement),
                      },
                    },
                  )
                    .then(hash => hash && onSettled())
                    .catch(e => console.error("[FixedRateLoansTab] settle failed", e))
                }
              >
                {settling ? <span className="loading loading-spinner loading-xs" /> : "Settle swap"}
              </button>
            )}
          </div>
        )}

        {loan.active.length === 0 &&
          loan.awaitingSettlement.length === 0 &&
          lastEndedAt !== undefined &&
          loan.debt > 0n && (
            <div className="alert py-2 text-sm">
              <span>
                Your last rate lock ended on {formatDate(lastEndedAt)}. The loan is at Aave&apos;s variable rate now.
              </span>
            </div>
          )}

        <div className="card-actions justify-between items-center">
          <a href={aaveUrl} target="_blank" rel="noreferrer" className="link link-hover text-sm text-base-content/60">
            Manage or repay on Aave ↗
          </a>
          {canTransact &&
            underHedged &&
            (loan.loanMarket ? (
              <button className="btn btn-primary btn-sm" onClick={onLockRate}>
                {coverage.hedged > 0n ? "Lock rate on the rest" : "Lock rate"}
              </button>
            ) : (
              <span className="text-xs text-base-content/60">No fixed-rate term is offered for {symbol} right now</span>
            ))}
        </div>
      </div>
    </div>
  );
};

/**
 * Portfolio "Loans" tab: the user's Aave V3 debts in hedgeable assets, paired with the Kairos swaps that fix them.
 */
export const FixedRateLoansTab = ({
  address,
  canTransact,
}: {
  address: `0x${string}` | undefined;
  canTransact: boolean;
}) => {
  const { targetNetwork } = useTargetNetwork();
  const { loans, account, aave, hasLoanMarkets, isLoading, refetch } = useFixedRateLoans({
    user: address,
    targetNetwork,
  });
  const [lockFor, setLockFor] = useState<FixedRateLoanView | undefined>();

  if (isLoading && loans.length === 0) return <PanelSkeleton />;

  if (!hasLoanMarkets) {
    return (
      <EmptyState title="Fixed-rate loans aren't available on this network" subtitle="They're on Ethereum mainnet." />
    );
  }

  const hf = account ? Number(account.healthFactorWad) / 1e18 : undefined;

  return (
    <div className="flex flex-col gap-6">
      {account && account.debtUsd > 0 && (
        <div className="stats stats-vertical sm:stats-horizontal bg-base-200 w-full">
          <Stat label="Aave collateral" value={formatUsd(account.collateralUsd)} />
          <Stat label="Aave debt" value={formatUsd(account.debtUsd)} />
          <Stat
            label="Health factor"
            value={formatHealthFactor(hf)}
            valueClass={healthFactorClass(hf)}
            sub="Liquidation below 1.00"
          />
        </div>
      )}

      {loans.length === 0 ? (
        <EmptyState
          title="No Aave loans yet"
          subtitle="Borrow USDC or USDT on Aave at a fixed rate in one transaction."
        >
          <Link href="/borrow" className="btn btn-primary mt-4">
            Borrow at a fixed rate
          </Link>
        </EmptyState>
      ) : (
        loans.map(loan => (
          <LoanCard
            key={loan.borrowAsset}
            loan={loan}
            aaveUrl={aave?.appUrl ?? "https://app.aave.com"}
            canTransact={canTransact}
            onLockRate={() => setLockFor(loan)}
            onSettled={refetch}
          />
        ))
      )}

      {lockFor?.reserve && lockFor.loanMarket && (
        <LockRateModal
          loan={lockFor}
          loanMarket={lockFor.loanMarket}
          account={account}
          debtToken={lockFor.reserve.variableDebtToken}
          decimals={lockFor.reserve.decimals}
          borrowPriceUsd={lockFor.reserve.priceUsd || 1}
          onClose={() => setLockFor(undefined)}
          onLocked={refetch}
        />
      )}
    </div>
  );
};

export default FixedRateLoansTab;
