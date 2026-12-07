"use client";

import type { ReactNode } from "react";
import { useFlowBar } from "~~/components/trade/FlowBar";
import type { FlowPrimary } from "~~/components/trade/ui/FlowButtons";

/**
 * One step's body under the question: its controls, stacked from the top of the left column (or the one column on
 * phones), and an optional quiet line under them. Its CTA goes to the flow's one action bar (useFlowBar), which stays
 * put while the steps change.
 */
export const StepBody = ({
  children,
  hint,
  primary,
  className = "",
}: {
  children: ReactNode;
  hint?: ReactNode;
  primary: FlowPrimary;
  className?: string;
}) => {
  useFlowBar({ primary });
  return (
    <div className={`ts-step-body ${className}`}>
      {children}
      {hint && <div className="ts-step-body__hint">{hint}</div>}
    </div>
  );
};
