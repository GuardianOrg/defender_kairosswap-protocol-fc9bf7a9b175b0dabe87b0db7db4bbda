import { useState } from "react";
import { InfoTip } from "~~/components/InfoTip";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { useHeldWhileClosing } from "~~/components/ui/useHeldWhileClosing";
import { formatTokenAmount } from "~~/utils/swapMarkets";

export interface EarlyExitModalProps {
  isOpen: boolean;
  isLoading: boolean;
  /** True while the exit transaction is in flight — Confirm stays disabled so it can't be re-sent. */
  isSubmitting?: boolean;
  swapId: string;
  /** Settlement magnitude in swap-token base units; null while loading / on preview failure. */
  netObligation: bigint | null;
  /** true = buyer pays the settlement, false = buyer receives it, null while loading. */
  buyerOwes: boolean | null;
  /** Total returned to the buyer's wallet (remaining collateral + bounty); null when unavailable. */
  totalReturned: bigint | null;
  /** Human-readable reason the preview failed (e.g. a decoded E-code message); null when none. */
  errorMessage?: string | null;
  /** Swap token's ERC20 decimals and symbol, resolved by the parent for this swap's own token. */
  decimals: number | undefined;
  symbol: string | undefined;
  onClose: () => void;
  /** Called with the derived minExitAmount (0n = slippage protection off). */
  onConfirm: (minExitAmount: bigint) => void;
}

/**
 * Presentational confirmation dialog for exiting a swap early. All data-fetching
 * (the settlement preview) and the write/confirm call live in the parent; this
 * component only renders the previewed values.
 *
 * Presented with BottomSheet (portaled to document.body, so it escapes the aurora
 * `.card` containing block it would otherwise be trapped inside): a bottom sheet with
 * the actions pinned above the home indicator below lg, a centred dialog from lg up.
 */
export const EarlyExitModal = ({
  isOpen,
  isSubmitting = false,
  onClose,
  onConfirm,
  ...preview
}: EarlyExitModalProps) => {
  // The parent resets the preview as it closes; keep what was shown so the sheet slides out intact
  // rather than flashing the "Couldn't preview" state.
  const { isLoading, swapId, netObligation, buyerOwes, totalReturned, errorMessage, decimals, symbol } =
    useHeldWhileClosing(preview, isOpen);
  // Slippage tolerance (bps) between the previewed total-returned and execution,
  // default-on at 50; blank/0 disables. Passed to exitSwapEarly as minExitAmount,
  // which floors the buyer's TOTAL payout (settlement + escrow fallback, E552).
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [slippageBps, setSlippageBps] = useState("50");
  const sanitizeBps = (v: string) => v.split(".")[0].replace(/[^0-9]/g, "");

  const formatAmount = (val: bigint | null) => formatTokenAmount(val ?? undefined, decimals, symbol);

  const bps = parseInt(slippageBps, 10);
  const slippageActive = Number.isFinite(bps) && bps > 0 && totalReturned !== null && totalReturned > 0n;
  const minExitAmount = slippageActive ? (totalReturned * BigInt(10_000 - Math.min(bps, 10_000))) / 10_000n : 0n;

  return (
    <BottomSheet
      open={isOpen}
      onClose={onClose}
      // No swipe/backdrop/Escape dismissal while the exit tx is in flight.
      dismissible={!isSubmitting}
      title="Confirm Early Exit"
      desktopMaxWidth="lg:max-w-lg"
      footer={
        // Confirm is the full-width primary on top below lg; Cancel / Confirm sit right-aligned from lg up.
        <div className="flex flex-col-reverse gap-2 lg:flex-row lg:justify-end">
          <button className="btn btn-ghost max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-error max-lg:h-[50px] max-lg:w-full max-lg:text-[17px]"
            onClick={() => onConfirm(minExitAmount)}
            disabled={isLoading || isSubmitting || netObligation === null}
          >
            {isSubmitting ? <span className="loading loading-spinner loading-sm" /> : "Confirm Exit"}
          </button>
        </div>
      }
    >
      <div className="pt-2">
        {isLoading ? (
          <div className="flex flex-col items-center justify-center py-8">
            <div className="loading loading-spinner loading-lg"></div>
            <p className="mt-4">Calculating settlement...</p>
          </div>
        ) : netObligation !== null && buyerOwes !== null ? (
          <div className="space-y-4">
            <div className="alert alert-info">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                fill="none"
                viewBox="0 0 24 24"
                className="stroke-current shrink-0 w-6 h-6"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                ></path>
              </svg>
              <div className="flex flex-col">
                <span className="font-semibold">Early Exit Settlement</span>
                <span className="text-sm">
                  Swap ID: {swapId.slice(0, 10)}...{swapId.slice(-8)}
                </span>
              </div>
            </div>

            <div className={`stats shadow w-full ${buyerOwes ? "bg-error/10" : "bg-success/10"}`}>
              <div className="stat max-sm:!px-4">
                <div className="stat-title whitespace-normal">
                  Settlement {buyerOwes ? "(you pay)" : "(you receive)"}
                </div>
                <div
                  className={`stat-value whitespace-normal break-words text-xl sm:text-2xl ${buyerOwes ? "text-error" : "text-success"}`}
                >
                  {buyerOwes ? "-" : "+"}
                  {formatAmount(netObligation)}
                </div>
                <div className="stat-desc whitespace-normal mt-2">
                  {buyerOwes
                    ? "Interest owed so far, plus the projected cost of the rest of the term at today's rate, plus any early exit fee. Taken from your collateral, never more than it."
                    : "Interest earned so far, less any early exit fee. Added to your collateral."}
                </div>
              </div>
            </div>

            {totalReturned !== null && (
              <div className="stats shadow w-full bg-base-content/5">
                <div className="stat max-sm:!px-4">
                  <div className="stat-title whitespace-normal">Total returned to your wallet</div>
                  <div className="stat-value whitespace-normal break-words text-xl sm:text-2xl">
                    {formatAmount(totalReturned)}
                  </div>
                  <div className="stat-desc whitespace-normal mt-2">
                    Your remaining collateral
                    {buyerOwes ? " (after settlement)" : " plus settlement"} plus liquidation bounty
                  </div>
                </div>
              </div>
            )}

            <div className="text-sm text-base-content/60">
              <p>
                • Exiting closes your position at today&apos;s rates. If the rest of the term is projected to cost you,
                that cost is charged now. If it&apos;s projected to pay you, you give that up.
              </p>
              <p>• This is an estimate. Actual amount may vary.</p>
            </div>

            {/* Advanced: payout slippage. Default-on at 50 bps; 0/blank disables. */}
            {totalReturned !== null && (
              <details
                className="form-control"
                open={showAdvanced}
                onToggle={e => setShowAdvanced((e.target as HTMLDetailsElement).open)}
              >
                <summary className="cursor-pointer select-none mb-2 list-none [&::-webkit-details-marker]:hidden text-sm text-base-content/70 hover:text-base-content underline underline-offset-2 max-lg:-my-2 max-lg:flex max-lg:min-h-11 max-lg:items-center max-lg:text-[15px]">
                  {showAdvanced ? "Hide advanced options" : "See advanced options"}
                </summary>
                <div className="form-control">
                  <div className="flex justify-between items-center mb-1">
                    <span className="text-sm text-base-content/70">
                      Max slippage
                      <InfoTip width="w-64">
                        Reverts if the total returned to your wallet lands more than this tolerance below the preview
                        (the rate moved between preview and execution). 0 disables protection.
                      </InfoTip>
                    </span>
                    <span className="text-xs text-base-content/60">bps</span>
                  </div>
                  <input
                    type="number"
                    inputMode="numeric"
                    enterKeyHint="done"
                    autoComplete="off"
                    min="0"
                    step="1"
                    placeholder="50"
                    aria-label="Max slippage (bps)"
                    className="input input-bordered w-full"
                    value={slippageBps}
                    onChange={e => setSlippageBps(sanitizeBps(e.target.value))}
                  />
                  {minExitAmount > 0n ? (
                    <div className="text-xs text-base-content/60 mt-1">
                      Reverts if you&apos;d receive less than ≈ {formatAmount(minExitAmount)}
                    </div>
                  ) : (
                    <div className="text-xs text-warning mt-1">Slippage protection is off (0 bps).</div>
                  )}
                </div>
              </details>
            )}
          </div>
        ) : (
          <div className="alert alert-error">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              className="stroke-current shrink-0 h-6 w-6"
              fill="none"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M10 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2m7-2a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <div className="flex flex-col gap-1">
              <span className="font-semibold">Couldn&apos;t preview this exit</span>
              <span className="text-sm">{errorMessage || "Failed to fetch settlement preview. Please try again."}</span>
            </div>
          </div>
        )}
      </div>
    </BottomSheet>
  );
};

export default EarlyExitModal;
