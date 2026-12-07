"use client";

import Link from "next/link";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { SuccessCheck } from "~~/components/ui/SuccessCheck";
import { useHeldWhileClosing } from "~~/components/ui/useHeldWhileClosing";

export interface FixRateSuccessSummary {
  fixedRate: string;
  loanAmount: string;
  tokenSymbol: string;
  rateSource: string;
  term: string;
  collateral: string;
}

export interface SuccessRow {
  label: string;
  value: string;
  valueClass?: string;
}

// The value wraps instead of pushing the row past the sheet edge on a 320px phone.
const Row = ({ label, value, valueClass }: SuccessRow) => (
  <div className="flex items-baseline justify-between gap-4">
    <span className="text-base-content/60 shrink-0">{label}</span>
    <span className={`min-w-0 break-words text-right tabular-nums ${valueClass ?? "font-medium"}`}>{value}</span>
  </div>
);

/**
 * Success confirmation shown after a "Lock my rate" buySwap tx confirms. Summarizes the
 * locked position, points the user to the portfolio, and plays the shared one-shot success
 * animation (re-triggered each open because the sheet body only mounts while presented).
 * A bottom sheet below lg, a centred dialog from lg up.
 *
 * Other rate-lock flows (the fixed-rate loan) pass their own `rows`, `title` and `portfolioHref`.
 */
export const FixRateSuccessModal = ({
  open: isOpen,
  onClose,
  summary: liveSummary,
  rows: liveRows,
  title = "Rate locked!",
  subtitle = "Your fixed-rate position is now open.",
  portfolioHref = "/portfolio",
}: {
  open: boolean;
  onClose: () => void;
  summary: FixRateSuccessSummary | null;
  rows?: SuccessRow[];
  title?: string;
  subtitle?: string;
  portfolioHref?: string;
}) => {
  const open = isOpen && (liveSummary !== null || liveRows !== undefined);
  // The parent clears `summary`/`rows` as it closes; keep the last ones so the sheet slides out intact.
  const summary = useHeldWhileClosing(liveSummary, open);
  const rows = useHeldWhileClosing(liveRows, open);
  const shownRows: SuccessRow[] | null =
    rows ??
    (summary
      ? [
          { label: "Fixed rate", value: summary.fixedRate, valueClass: "text-primary font-bold" },
          { label: "Loan amount", value: `${summary.loanAmount} ${summary.tokenSymbol}` },
          { label: "Rate source", value: summary.rateSource },
          { label: "Term", value: summary.term },
          { label: "Collateral posted", value: summary.collateral },
        ]
      : null);
  if (!shownRows) return null;

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={title}
      contentClassName="text-center"
      footer={
        // Stacked buttons below lg (primary on top, capped to the content column on tablets); inline and
        // centred from lg up.
        <div className="mx-auto flex w-full max-w-md flex-col gap-2 lg:flex-row lg:justify-center">
          <Link href={portfolioHref} className="btn btn-primary w-full max-lg:h-[50px] max-lg:text-[17px] lg:w-auto">
            Go to Portfolio
          </Link>
          <button className="btn btn-outline w-full max-lg:h-[50px] max-lg:text-[17px] lg:w-auto" onClick={onClose}>
            Done
          </button>
        </div>
      }
    >
      <div className="mx-auto w-full max-w-md">
        <SuccessCheck />

        <h3 className="text-2xl font-bold">{title}</h3>
        <p className="text-base-content/70 mt-1 text-[15px] lg:text-base">{subtitle}</p>

        <div className="bg-base-content/5 mt-5 flex flex-col gap-2.5 rounded-2xl p-4 text-left text-[15px] lg:gap-2 lg:text-sm">
          {shownRows.map(r => (
            <Row key={r.label} {...r} />
          ))}
        </div>

        <p className="text-base-content/60 mt-4 text-sm">
          You can manage or close this position anytime on the{" "}
          <Link href={portfolioHref} className="link link-primary">
            Portfolio
          </Link>{" "}
          page.
        </p>
      </div>
    </BottomSheet>
  );
};

export default FixRateSuccessModal;
