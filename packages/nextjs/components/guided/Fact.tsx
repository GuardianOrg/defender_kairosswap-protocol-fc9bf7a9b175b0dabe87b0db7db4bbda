import type { ReactNode } from "react";
import { InfoTip } from "~~/components/InfoTip";

/**
 * One label/value row of a `<dl>`: muted label (with an optional ⓘ), tabular value on the right.
 *
 * @param sub Optional full-width line under the row, e.g. "Returned when it ends, plus any gain or minus any
 *            loss." It renders as a second `<dd>`, so it is read with the value. Without it the markup is exactly
 *            `/borrow`'s.
 */
export const Fact = ({
  label,
  value,
  tip,
  valueClass = "",
  sub,
}: {
  label: ReactNode;
  value: ReactNode;
  tip?: string;
  valueClass?: string;
  sub?: ReactNode;
}) => (
  <div
    className={
      sub
        ? "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5 border-b border-base-content/8 last:border-0 text-sm"
        : "flex items-baseline justify-between gap-4 py-2.5 border-b border-base-content/8 last:border-0 text-sm"
    }
  >
    <dt className="text-base-content/60">
      {label}
      {tip && <InfoTip width="w-64">{tip}</InfoTip>}
    </dt>
    <dd className={`tabular-nums text-right ${valueClass}`}>{value}</dd>
    {sub ? <dd className="basis-full text-xs leading-relaxed text-base-content/50">{sub}</dd> : null}
  </div>
);
