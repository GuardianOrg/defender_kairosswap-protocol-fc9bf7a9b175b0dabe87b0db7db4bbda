"use client";

import { useEffect, useState } from "react";
import { ProtectionBand } from "./ProtectionBand";
import { TermChip } from "./TermChip";
import { Address, formatUnits } from "viem";
import { useAccount } from "wagmi";
import { InfoTip } from "~~/components/InfoTip";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useGlobalState } from "~~/services/store/store";
import { AaveUserAccount } from "~~/utils/aave/hooks";
import { healthFactorWithNewDebt } from "~~/utils/aave/math";
import { marketLabel } from "~~/utils/analytics";
import {
  FixedRateLoanView,
  LoanMarket,
  formatDate,
  formatHealthFactor,
  formatPctWad,
  formatTokenAmount,
  healthFactorClass,
  useFixedRateLoanQuote,
  useOpenFixedRateLoan,
} from "~~/utils/fixedRateLoan";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { createdSwapFromReceipt } from "~~/utils/swapReceipt";

const WAD = 10n ** 18n;

/**
 * Fix the rate on the unhedged part of an existing Aave loan in one transaction: the router borrows just the
 * swap's upfront cost against the user's existing collateral and buys a swap whose notional covers the uncovered
 * debt plus that extra borrow.
 */
export const LockRateModal = ({
  loan,
  loanMarket,
  account,
  debtToken,
  decimals,
  borrowPriceUsd,
  onClose,
  onLocked,
}: {
  loan: FixedRateLoanView;
  /** The markets offered for this loan's asset now (the tab only opens the modal when there are some). */
  loanMarket: LoanMarket;
  account: AaveUserAccount | undefined;
  debtToken: Address;
  decimals: number;
  borrowPriceUsd: number;
  onClose: () => void;
  onLocked: () => void;
}) => {
  const { targetNetwork } = useTargetNetwork();
  const { address: user } = useAccount();
  const chainId = targetNetwork.id;
  const addOptimisticSwap = useGlobalState(s => s.addOptimisticSwap);
  const symbol = loanMarket.symbol;
  const [marketId, setMarketId] = useState(loanMarket.options[0]?.marketId);
  const [acknowledged, setAcknowledged] = useState(false);
  const option = loanMarket.options.find(o => o.marketId === marketId) ?? loanMarket.options[0];
  useEffect(() => setAcknowledged(false), [marketId]);

  // Frozen when the modal opens: live debt accrues every block, and a moving target would restart the quote solve.
  const [uncoveredWhole] = useState(() => formatUnits(loan.coverage.uncovered, decimals));
  const loanQuote = useFixedRateLoanQuote({
    market: option?.market,
    marketId: option?.marketId,
    correspondingMarketId: option?.correspondingMarketId,
    targetWhole: uncoveredWhole,
    decimals,
  });
  const { notional, maxTotalIn, quote } = loanQuote;

  // Only the swap's cost is new debt.
  const newDebtUsd = maxTotalIn !== undefined ? Number(formatUnits(maxTotalIn, decimals)) * borrowPriceUsd : 0;
  const hfAfter = account ? healthFactorWithNewDebt(account, newDebtUsd) : undefined;
  const minHealthFactorWad =
    hfAfter !== undefined && Number.isFinite(hfAfter)
      ? BigInt(Math.floor(Math.max(1.01, Math.min(hfAfter, 50) * 0.97) * 1e4)) * 10n ** 14n
      : WAD;

  const request =
    option && notional && maxTotalIn && loanQuote.rateBound !== undefined
      ? {
          borrowAsset: loanMarket.borrowAsset,
          debtToken,
          borrowAmount: maxTotalIn,
          marketId: option.marketId as `0x${string}`,
          notional,
          rateBound: loanQuote.rateBound,
          maxTotalIn,
          minHealthFactorWad,
        }
      : undefined;
  // Fixes the rate on an existing Aave loan, so it is told apart from a new loan opened on /borrow.
  const open = useOpenFixedRateLoan({
    chainId,
    request,
    analytics: {
      action: "lock_loan",
      market: option ? marketLabel(loanMarket.symbol, option.swapTermSeconds, option.market.rateType) : undefined,
    },
  });

  const blocker = open.plan.unsupportedReason
    ? open.plan.unsupportedReason
    : account && account.eModeCategory > 0
      ? "Aave E-mode accounts aren't supported yet"
      : quote.exceedsLiquidity
        ? "More than the fixed-rate liquidity available"
        : quote.belowMinimum
          ? "Unhedged amount too small for this term"
          : hfAfter !== undefined && hfAfter < 1.1
            ? "Health factor too low — add collateral on Aave first"
            : !acknowledged
              ? "Confirm the terms above"
              : undefined;
  const busy = open.step !== "idle";
  const ready = !blocker && loanQuote.isReady && open.plan.isReady && !!request;
  const fixedUntil = option ? formatDate(Math.floor(Date.now() / 1000) + option.swapTermSeconds) : "";

  const handleLock = async () => {
    if (!ready) return;
    const receipt = await open.execute();
    if (!receipt) return;
    // The swap owner is the connected account (onBehalfOf) — NOT receipt.from, which under a Safe or a relayed
    // smart account is the executor, so the SwapCreated lookup would miss and the optimistic hedge never show.
    if (!user) return;
    const owner = user;
    const created = createdSwapFromReceipt({
      receipt,
      swapCoreAbi: (deployedContracts as any)[chainId]?.SwapCore?.abi,
      owner,
      chain: indexerChainName(targetNetwork),
    });
    if (created) addOptimisticSwap(created.optimistic);
    onLocked();
    onClose();
  };

  return (
    <div className="modal modal-open">
      <div className="modal-box max-w-lg">
        <h3 className="text-xl font-bold">Lock the rate on your {symbol} loan</h3>
        <p className="text-sm text-base-content/70 mt-1">
          {formatTokenAmount(loan.coverage.uncovered, decimals)} {symbol} of your Aave debt is at the variable rate. The
          swap&apos;s cost is borrowed against your existing collateral, so this is one transaction.
        </p>

        <div className="mt-5">
          <span className="font-mono text-xs uppercase tracking-widest text-base-content/70">Fix the rate for</span>
          <div className="mt-2 flex gap-2" role="radiogroup" aria-label="Fixed-rate term">
            {loanMarket.options.map(o => (
              <TermChip
                key={o.marketId}
                option={o}
                notional={notional}
                active={o.marketId === option?.marketId}
                onSelect={() => setMarketId(o.marketId)}
              />
            ))}
          </div>
        </div>

        <div className="mt-5 bg-base-200 border border-base-content/10 p-4 flex flex-col gap-2 text-sm">
          <div className="flex justify-between items-end">
            <span className="text-base-content/70">Fixed rate</span>
            <span className="font-mono text-2xl font-bold text-primary">
              {loanQuote.isReady ? formatPctWad(quote.allInRateWad) : "…"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-base-content/70">Debt fixed</span>
            <span className="font-mono">
              {loanQuote.isReady ? `${formatTokenAmount(notional, decimals)} ${symbol}` : "…"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-base-content/70">
              Swap cost (added to the loan)
              <InfoTip width="w-64">
                Borrowed from Aave with your loan. The swap&apos;s collateral, plus or minus the rate difference, comes
                back to your wallet when it settles.
              </InfoTip>
            </span>
            <span className="font-mono">
              {loanQuote.isReady ? `≤ ${formatTokenAmount(maxTotalIn, decimals)} ${symbol}` : "…"}
            </span>
          </div>
          <div className="flex justify-between">
            <span className="text-base-content/70">Health factor after</span>
            <span className={`font-mono ${healthFactorClass(hfAfter)}`}>{formatHealthFactor(hfAfter)}</span>
          </div>
          {loanQuote.isReady && <ProtectionBand band={loanQuote.band} tokenSymbol={symbol} compact />}
        </div>

        <label className="label cursor-pointer items-start justify-start gap-3 whitespace-normal mt-3">
          <input
            type="checkbox"
            className="checkbox checkbox-primary checkbox-sm mt-0.5"
            checked={acknowledged}
            onChange={e => setAcknowledged(e.target.checked)}
          />
          <span className="label-text text-xs text-base-content/70">
            My rate is fixed until {fixedUntil} while Aave&apos;s {symbol} rate averages inside the protected range.
            After that, or if the swap closes early, my loan continues at the variable rate.
          </span>
        </label>

        <div className="modal-action">
          <button className="btn btn-outline" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary" onClick={handleLock} disabled={!ready || busy}>
            {busy && <span className="loading loading-spinner loading-sm" />}
            {busy ? (open.step === "signing" ? "Sign in your wallet…" : "Locking…") : (blocker ?? "Sign & lock rate")}
          </button>
        </div>
      </div>
      <button className="modal-backdrop" onClick={busy ? undefined : onClose} aria-label="Close" />
    </div>
  );
};
