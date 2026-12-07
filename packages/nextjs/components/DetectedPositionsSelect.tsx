"use client";

import { formatUnits } from "viem";
import type { FixRateMarketGroup } from "~~/utils/fixRate";
import type { PositionWithMatch } from "~~/utils/walletPositions";

export type FixRatePositionEntry = PositionWithMatch<FixRateMarketGroup>;

/** token base units → "1,234.56" for the option labels. */
const formatPositionAmount = (amountRaw: bigint, decimals: number): string =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(Number(formatUnits(amountRaw, decimals)));

const sideWord = (side: "debt" | "yield") => (side === "debt" ? "debt" : "yield");

interface DetectedPositionsSelectProps {
  entries: FixRatePositionEntry[];
  selectedId: string | undefined;
  onSelect: (entry: FixRatePositionEntry | undefined) => void;
  isLoading: boolean;
  className?: string;
}

/**
 * "Detected in your wallet" — every debt / yield position the scan found, as a select. Positions
 * with a matching market are selectable and prefill the widget; positions with no market yet are
 * listed (disabled) so the user sees we know about them, and are reported to desired_markets by
 * the page. Renders nothing for a wallet with no positions once the scan settles.
 */
export const DetectedPositionsSelect = ({
  entries,
  selectedId,
  onSelect,
  isLoading,
  className,
}: DetectedPositionsSelectProps) => {
  if (!isLoading && entries.length === 0) return null;

  const matched = entries.filter(e => e.group);
  const unmatched = entries.filter(e => !e.group);

  return (
    <div className={`form-control ${className ?? ""}`}>
      <label className="label flex-wrap whitespace-normal gap-y-0.5">
        <span className="label-text font-medium">Detected in your wallet</span>
        {isLoading ? (
          <span className="label-text-alt text-base-content/60 flex items-center gap-2 min-w-0">
            <span className="loading loading-dots loading-xs" aria-hidden />
            Scanning DeFi positions
          </span>
        ) : (
          <span className="label-text-alt text-base-content/60 min-w-0">
            {matched.length} of {entries.length} ready to fix
          </span>
        )}
      </label>
      <select
        className="select select-bordered w-full"
        value={selectedId ?? ""}
        disabled={isLoading && entries.length === 0}
        onChange={e => onSelect(entries.find(x => x.position.id === e.target.value))}
        aria-label="Detected wallet positions"
      >
        <option value="">{matched.length > 0 ? "Choose a position to fix…" : "Enter an amount manually"}</option>
        {matched.length > 0 && (
          <optgroup label="Ready to fix">
            {matched.map(({ position }) => (
              <option key={position.id} value={position.id}>
                {position.adapterName} · {position.label} ·{" "}
                {formatPositionAmount(position.amountRaw, position.assetDecimals)} {position.assetSymbol}
              </option>
            ))}
          </optgroup>
        )}
        {unmatched.length > 0 && (
          <optgroup label="No market yet — we've noted your interest">
            {unmatched.map(({ position }) => (
              <option key={position.id} value={position.id} disabled>
                {position.adapterName} · {position.label} ·{" "}
                {formatPositionAmount(position.amountRaw, position.assetDecimals)} {position.assetSymbol} (
                {sideWord(position.side)})
              </option>
            ))}
          </optgroup>
        )}
      </select>
    </div>
  );
};
