import type { ReactNode } from "react";
import { ExclamationCircleIcon, InformationCircleIcon } from "@heroicons/react/24/outline";

/** A button inside a fault line ("Use 6.12", "Try another term"), or a link that opens in a new tab (an explorer). */
export type FaultAction = { label: string } & (
  | { onClick: () => void; href?: never }
  | { href: string; onClick?: never }
);

/**
 * The one line under the amount (or above the review's button) that says what is in the way and how to fix it, styled
 * by styles/trade.css (`.ts-fault`). `error` is for faults that block the trade (red is reserved for these);
 * `neutral` for news that is not a fault (a cancelled signature, a queued Safe proposal, a moved price to re-check).
 *
 * A live region is only announced reliably when its content changes after it exists, so a host that mounts and
 * unmounts the line keeps a persistent `<FaultRegion>` around it and passes `live={false}`.
 */
export const FaultLine = ({
  tone,
  children,
  actions = [],
  compact = false,
  live = true,
}: {
  tone: "error" | "neutral";
  children: ReactNode;
  actions?: FaultAction[];
  /** Tighter, for the review's sticky bar, where every line costs screen on a phone. */
  compact?: boolean;
  /** Give the line its own role (alert for an error, status otherwise). False inside a `FaultRegion`. */
  live?: boolean;
}) => {
  const Icon = tone === "error" ? ExclamationCircleIcon : InformationCircleIcon;
  return (
    <div
      role={live ? (tone === "error" ? "alert" : "status") : undefined}
      className={`ts-fault ts-fault--${tone} ${compact ? "ts-fault--compact" : ""}`}
    >
      <Icon className="ts-fault__icon" aria-hidden="true" />
      <div className="ts-fault__body">
        <p className="m-0">{children}</p>
        {actions.length > 0 && (
          <div className="ts-fault__actions">
            {actions.map(a =>
              a.href !== undefined ? (
                <a key={a.label} href={a.href} target="_blank" rel="noopener noreferrer" className="ts-fault__action">
                  {a.label}
                </a>
              ) : (
                <button key={a.label} type="button" onClick={a.onClick} className="ts-fault__action">
                  {a.label}
                </button>
              ),
            )}
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * A polite live region that stays mounted while the fault line inside it comes and goes, so a notice that appears
 * with its text already in it ("The price moved…") is still announced. Renders no box of its own.
 */
export const FaultRegion = ({ children, className = "" }: { children: ReactNode; className?: string }) => (
  <div aria-live="polite" aria-atomic="true" className={className}>
    {children}
  </div>
);
