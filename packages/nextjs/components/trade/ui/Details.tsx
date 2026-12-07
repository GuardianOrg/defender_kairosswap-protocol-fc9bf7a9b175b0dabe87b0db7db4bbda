"use client";

import type { ReactNode } from "react";

/** The flow's one disclosure (§10.4): closed by default; the look is trade-review.css's `.tr-fine`. */
export const Details = ({
  summary = "Details",
  className = "",
  children,
}: {
  summary?: string;
  className?: string;
  children: ReactNode;
}) => (
  <details className={`tr-fine ${className}`}>
    <summary className="tr-fine__summary">
      {summary}
      <svg viewBox="0 0 12 12" width="12" height="12" fill="none" aria-hidden="true" className="tr-fine__chevron">
        <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </summary>
    <div className="tr-fine__body">{children}</div>
  </details>
);
