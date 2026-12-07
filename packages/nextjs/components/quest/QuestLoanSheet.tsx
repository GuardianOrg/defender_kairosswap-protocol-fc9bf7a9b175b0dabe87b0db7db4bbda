"use client";

import { useEffect, useState } from "react";
import { QuestChainGate } from "./QuestChainGate";
import { useAccount } from "wagmi";
import { BorrowFixedFlow, type BorrowFixedPreset } from "~~/components/fixedRateLoan/BorrowFixedFlow";
import { LockRateModal } from "~~/components/fixedRateLoan/LockRateModal";
import { FULLY_HEDGED_BPS } from "~~/components/portfolio/FixedRateLoansTab";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { type FixedRateLoanView, formatTokenAmount, useFixedRateLoans } from "~~/utils/fixedRateLoan";
import { PLAYBOOK_QUEST } from "~~/utils/quests/playbookQuest";

/** The wallet's Aave loans whose rate can still be fixed (the portfolio Loans tab's own rule). */
const useFixableLoans = () => {
  const { address } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const { loans, account, refetch } = useFixedRateLoans({ user: address, targetNetwork });
  const fixable = loans.filter(
    l => l.debt > 0n && l.coverage.coverageBps < FULLY_HEDGED_BPS && !!l.loanMarket && !!l.reserve,
  );
  return { fixable, account, refetch };
};

/**
 * "Already borrowing on Aave? Fix its rate", one row per unfixed loan. Mounted only with a wallet connected: the
 * loans read has no wallet gate of its own and would otherwise fetch every open swap.
 */
const FixableLoanRows = ({ onFixStart }: { onFixStart: (loan: FixedRateLoanView) => void }) => {
  const { fixable } = useFixableLoans();
  return (
    <>
      {fixable.map(loan => (
        <button
          key={loan.borrowAsset}
          type="button"
          className="flex items-center justify-between gap-3 rounded-box bg-primary/10 px-4 py-3 text-left transition-colors hover:bg-primary/15 active:bg-primary/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          onClick={() => onFixStart(loan)}
        >
          <span className="text-[15px]">
            Already borrowing {formatTokenAmount(loan.debt, loan.reserve?.decimals ?? 6, 0)} {loan.symbol} on Aave?
          </span>
          <span className="shrink-0 text-[15px] font-semibold">Fix its rate</span>
        </button>
      ))}
    </>
  );
};

/** Borrow Fixed in the sheet, with a way to fix an existing loan instead when the wallet has one. */
const LoanBody = ({
  initial,
  onOpened,
  onFixStart,
  onBusyChange,
}: {
  initial?: BorrowFixedPreset;
  onOpened: () => void;
  onFixStart: (loan: FixedRateLoanView) => void;
  onBusyChange: (busy: boolean) => void;
}) => {
  const { address } = useAccount();
  // Gone mid-loan (the chain gate took it away), the flow can't report its transaction settling: let the sheet close
  // rather than stay locked.
  useEffect(() => () => onBusyChange(false), [onBusyChange]);
  return (
    <div className="flex flex-col gap-6 pt-2">
      {address && <FixableLoanRows onFixStart={onFixStart} />}
      <BorrowFixedFlow
        variant="sheet"
        surface="quest"
        initial={initial}
        onOpened={onOpened}
        onBusyChange={onBusyChange}
      />
    </div>
  );
};

/**
 * The Fixed-rate loan quest's sheet: Borrow Fixed (the one-transaction Aave loan, moved unchanged from
 * /borrow), on the quest's swap chain. A wallet with an unfixed Aave loan can lock that loan's rate instead, in
 * /portfolio's own LockRateModal (rendered beside the sheet: a modal inside a transformed sheet would be clipped).
 */
export const QuestLoanSheet = ({
  open,
  initial,
  onClose,
  onOpened,
}: {
  open: boolean;
  /** Open on this asset, term and amount (the section card's pick). */
  initial?: BorrowFixedPreset;
  onClose: () => void;
  /** Fired once a loan is open or a loan's rate is locked. */
  onOpened: () => void;
}) => {
  const [fixing, setFixing] = useState<FixedRateLoanView>();
  // While an approval, signature or the open is in flight the sheet can't be dismissed: reopening it would allow a
  // second loan before the first lands.
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) setBusy(false);
  }, [open]);
  return (
    <>
      <BottomSheet
        open={open && !fixing}
        onClose={() => !busy && onClose()}
        title="Fixed-rate loan"
        size="full"
        desktopMaxWidth="lg:max-w-xl"
        dismissible={!busy}
      >
        <QuestChainGate chainId={PLAYBOOK_QUEST.chainId}>
          <LoanBody
            key={`${initial?.asset ?? ""}-${initial?.termDays ?? ""}-${initial?.amount ?? ""}`}
            initial={initial}
            onOpened={onOpened}
            onFixStart={setFixing}
            onBusyChange={setBusy}
          />
        </QuestChainGate>
      </BottomSheet>
      {fixing && (
        <FixLoan
          loan={fixing}
          onCancel={() => setFixing(undefined)}
          onLocked={() => {
            onOpened();
            // Done: back to the dashboard (its row ticks), not to the borrow form behind the modal.
            setFixing(undefined);
            onClose();
          }}
        />
      )}
    </>
  );
};

const FixLoan = ({
  loan,
  onCancel,
  onLocked,
}: {
  loan: FixedRateLoanView;
  onCancel: () => void;
  onLocked: () => void;
}) => {
  const { account, refetch } = useFixableLoans();
  if (!loan.reserve || !loan.loanMarket) return null;
  return (
    <LockRateModal
      loan={loan}
      loanMarket={loan.loanMarket}
      account={account}
      debtToken={loan.reserve.variableDebtToken}
      decimals={loan.reserve.decimals}
      borrowPriceUsd={loan.reserve.priceUsd || 1}
      // After a lock, onLocked has already closed the dashboard's sheet, so this close can't reopen the borrow form.
      onClose={onCancel}
      onLocked={() => {
        refetch();
        onLocked();
      }}
    />
  );
};
