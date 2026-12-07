import { InfoTip } from "~~/components/InfoTip";
import { formatPctWad } from "~~/utils/fixedRateLoan";

/**
 * "Fixed while Aave averages between A% and B%." The swap only holds inside this band: above the cap the pool
 * side is liquidated (paid out early, loan goes variable); below the floor the buyer side is liquidated (prefunded
 * collateral forfeited, loan goes variable at the low rate).
 */
export const ProtectionBand = ({
  band,
  tokenSymbol,
  compact = false,
}: {
  band: { capWad: bigint; floorWad: bigint } | undefined;
  tokenSymbol: string;
  compact?: boolean;
}) => {
  if (!band) return null;
  const floor = band.floorWad > 0n ? band.floorWad : 0n;
  return (
    <div className={`flex justify-between gap-3 ${compact ? "text-xs" : "text-sm"}`}>
      <span className="text-base-content/70">
        Protected range
        <InfoTip width="w-72">
          Your rate stays fixed while Aave&apos;s {tokenSymbol} borrow rate averages inside this range over the term. If
          it averages above the top, the swap pays out its maximum early, less a liquidation fee, and closes; below the
          bottom, the swap is liquidated and you forfeit its collateral and liquidation bounty. Either way your Aave
          loan then continues at the variable rate.
        </InfoTip>
      </span>
      <span className="font-mono">
        {formatPctWad(floor)} – {formatPctWad(band.capWad)}
      </span>
    </div>
  );
};
