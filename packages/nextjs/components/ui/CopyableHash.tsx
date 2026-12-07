"use client";

import { useState } from "react";

/**
 * Renders a long hex hash (marketId, swapId, address) as "0xabcd…1234" with
 * click-to-copy. Extracted from PositionsTableWidget so any table can show
 * identifiers at a glance without overflowing.
 */
export function CopyableHash({ value, className }: { value: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const display = value.length > 18 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1200);
  };
  return (
    <button
      type="button"
      onClick={handleCopy}
      className={`font-mono hover:text-primary cursor-pointer ${className ?? "text-sm"}`}
      title={`Click to copy: ${value}`}
    >
      {display}
      {copied && <span className="ml-1 text-success text-xs">Copied!</span>}
    </button>
  );
}

export default CopyableHash;
