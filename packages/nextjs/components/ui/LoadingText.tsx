import React from "react";

/**
 * Inline loading placeholder for a text value. Desktop keeps the literal text; below lg it is a
 * skeleton bar, with the text kept for screen readers.
 */
export const LoadingText: React.FC<{ text?: string; className?: string }> = ({
  text = "Loading...",
  className = "w-24",
}) => (
  <>
    <span className="max-lg:sr-only">{text}</span>
    <span aria-hidden="true" className={`skeleton inline-block h-[0.9em] align-middle lg:hidden ${className}`} />
  </>
);
