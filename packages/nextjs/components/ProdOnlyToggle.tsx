"use client";

import { IS_PROD_BUILD, useMarketFilterStore } from "~~/services/store/marketFilterStore";

/**
 * Dev-only switch between the prod allowlist (market_whitelist.ts, the default) and "all
 * markets". Renders nothing on prod builds, where the allowlist is always enforced. The
 * opt-out persists per browser (see marketFilterStore); every allowlist consumer re-renders on flip.
 */
export const ProdOnlyToggle = ({ className = "" }: { className?: string }) => {
  const prodOnly = useMarketFilterStore(s => s.prodOnly);
  const setProdOnly = useMarketFilterStore(s => s.setProdOnly);

  if (IS_PROD_BUILD) return null;

  return (
    <label
      className={`flex items-center gap-2 cursor-pointer ${className}`}
      title="Preview the market list exactly as the prod deploy shows it"
    >
      <span className="filter-bar__label text-sm font-medium text-base-content/70">Prod Only</span>
      <input
        type="checkbox"
        className="toggle toggle-sm toggle-primary"
        checked={prodOnly}
        onChange={e => setProdOnly(e.target.checked)}
        aria-label="Show only prod-approved markets"
      />
    </label>
  );
};

export default ProdOnlyToggle;
