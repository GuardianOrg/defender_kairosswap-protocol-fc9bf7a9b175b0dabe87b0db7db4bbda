"use client";

import React, { useId, useState } from "react";
import { ChevronDownIcon } from "@heroicons/react/24/outline";
import InfoTip from "~~/components/InfoTip";
import { LoadingText } from "~~/components/ui/LoadingText";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { currentThemeName } from "~~/styles/theme";
import { getBlockExplorerAddressLink } from "~~/utils/scaffold-eth";
import {
  formatValue,
  useAvailableLiquidity,
  useBaseSwapRate,
  useCurrentReferenceRate,
  useMarketPoolState,
  useTokenDecimals,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import { MarketData } from "~~/utils/swapMarkets";

type MarketMetaProps = {
  market: MarketData;
  marketId: string;
};

// List row: label (with tooltip) on the left, value on the right on one line, like an iOS
// settings cell; a long value wraps within the right-hand column. `stacked` rows (address
// values with an oracle description) put the value under the label below sm instead, so
// the description doesn't squeeze into a ragged 2-3 word column.
// Module-level so re-renders of MarketMeta don't remount rows (which would close an open InfoTip).
const Row: React.FC<{ label: string; tooltip: string; value: React.ReactNode; stacked?: boolean }> = ({
  label,
  tooltip,
  value,
  stacked = false,
}) => (
  <div
    className={`flex py-2.5 border-b border-base-300 last:border-b-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${
      stacked ? "flex-col items-start gap-1" : "items-center justify-between gap-4 max-lg:min-h-11"
    }`}
  >
    <div className="flex items-center shrink-0 whitespace-nowrap text-sm text-base-content/70">
      <span>{label}</span>
      <InfoTip width="w-64" align="left" label={label}>
        {tooltip}
      </InfoTip>
    </div>
    <div className={`text-sm break-words max-lg:min-w-0 sm:text-right ${stacked ? "" : "text-right"}`}>{value}</div>
  </div>
);

const MarketMeta: React.FC<MarketMetaProps> = ({ market, marketId }) => {
  const { targetNetwork } = useTargetNetwork();
  const theme = currentThemeName;
  // Below lg the details sit behind a disclosure row; lg+ always shows them.
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const { symbol: tokenSymbol } = useTokenSymbol(market.swapToken);
  const { data: swapTokenDecimalsRaw } = useTokenDecimals(market.swapToken, Number(targetNetwork.id));
  const swapTokenDecimals = Number(
    Array.isArray(swapTokenDecimalsRaw) ? swapTokenDecimalsRaw[0] : swapTokenDecimalsRaw,
  );
  const { oracleDescription: referenceRateDescription } = useOracleDescription(market.referenceRateOracle);
  const { oracleDescription: baseSwapRateDescription } = useOracleDescription(market.baseSwapRateOracle);
  const { oracleDescription: riskPremiumDescription } = useOracleDescription(market.riskPremiumOracle);

  // Pool liquidity. Rate selection mirrors MarketMetadataWidget on the market
  // page; React Query dedupes these reads with that component's identical
  // calls, so no extra RPC traffic is incurred.
  const { referenceRateWad } = useCurrentReferenceRate(marketId);
  const { baseRate: baseRateRaw } = useBaseSwapRate(market.correspondingMarketId);
  const baseRateValue = Array.isArray(baseRateRaw) ? baseRateRaw[0] : baseRateRaw;
  const rateForLiquidity = market.rateType === 0 ? referenceRateWad : baseRateValue;
  const { availableLiquidity } = useAvailableLiquidity(
    marketId,
    rateForLiquidity,
    market.swapTerm,
    market.leverageMultiplier,
  );

  // Views v2 payload — used for the vesting row (undefined on old lenses /
  // oracle reverts, which hides the row).
  const { poolState } = useMarketPoolState(marketId);

  const truncateAddress = (addr?: string) => {
    if (!addr) return "-";
    return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
  };

  const buildExplorerLink = (addr?: string) => {
    if (!addr) return "#";
    return getBlockExplorerAddressLink(targetNetwork, addr);
  };

  // Format a WAD bigint (1e18 = 100%) as a percentage string.
  const formatWadPct = (wad: bigint, dp = 2) => `${(Number(wad) / 1e16).toFixed(dp)}%`;
  // Format a leverage multiplier (WAD, 1e18 = 1×) as "N×", up to two decimals with trailing
  // zeros trimmed — 3.5e18 renders "3.5×", not a rounded "4×".
  const formatLeverage = (wad: bigint) => `${parseFloat((Number(wad) / 1e18).toFixed(2))}×`;
  // Format a swap-token amount given the token's decimals.
  const formatTokenAmount = (amount: bigint, decimals: number) => {
    if (!Number.isFinite(decimals) || decimals <= 0) return amount.toString();
    return (Number(amount) / 10 ** decimals).toLocaleString(undefined, { maximumFractionDigits: decimals });
  };

  // Address value (right side): optional description + the truncated address as a
  // direct link to the block explorer.
  const AddressValue: React.FC<{ address?: string; description?: string }> = ({ address, description }) => (
    <div className="flex items-center justify-start gap-2 flex-wrap sm:justify-end">
      {description && <span className="text-sm text-base-content/50">{description}</span>}
      <a
        href={buildExplorerLink(address)}
        target="_blank"
        rel="noreferrer"
        className="text-sm !text-base-content hover:underline"
      >
        {truncateAddress(address)}
      </a>
    </div>
  );

  // Section heading + bordered list container.
  const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
    <div className="mt-6 first:mt-0">
      <h4 className="text-xs font-semibold uppercase tracking-wide text-base-content/50 mb-1">{title}</h4>
      {/* Phones/tablets: no inner frame — the rows sit straight on the card, iOS grouped-list style. */}
      <div className="border border-base-300 rounded-md px-4 divide-y divide-base-300 max-lg:border-0 max-lg:rounded-none max-lg:px-0">
        {children}
      </div>
    </div>
  );

  return (
    <div className={`market-meta-widget market-meta-widget--${theme} card`} style={{ overflow: "visible" }}>
      {/* Phones/tablets: a 52px disclosure row stands in for the header; the rows below it stay
          collapsed until it is tapped. */}
      <button
        type="button"
        className="list-row-press flex min-h-[52px] w-full items-center justify-between gap-3 rounded-[inherit] px-4 text-left text-[17px] font-medium text-base-content focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary lg:hidden"
        aria-expanded={expanded}
        aria-controls={contentId}
        onClick={() => setExpanded(e => !e)}
      >
        Market details
        <ChevronDownIcon
          aria-hidden="true"
          className={`h-5 w-5 shrink-0 text-base-content/50 transition-transform ${expanded ? "rotate-180" : ""}`}
          strokeWidth={2}
        />
      </button>
      <div id={contentId} className={`card-body max-lg:px-4 max-lg:pt-0 ${expanded ? "" : "max-lg:hidden"}`}>
        <div className="flex items-start justify-between">
          <div>
            <h3 className="market-meta-widget__title max-lg:hidden">Market Details</h3>
            <div className="mt-1 text-xs text-base-content/50 break-all max-lg:mt-0">{marketId}</div>
          </div>
        </div>

        <Section title="Swap Terms">
          <Row
            label="Collateral Token"
            stacked
            tooltip="ERC20 used for collateral, settlement, and LP supply on this market."
            value={
              <AddressValue address={market.swapToken} description={tokenSymbol ? `${tokenSymbol} -` : undefined} />
            }
          />
          <Row
            label="Term"
            tooltip="How long each swap on this market lasts before it expires and settles."
            value={formatValue("swapTerm", market.swapTerm)}
          />
          <Row
            label="Leverage Multiplier"
            tooltip="Proportional increase or decrease in the default collateral required for a swap. A higher value implies larger payouts on rate moves, but a smaller buffer before liquidation."
            value={formatLeverage(market.leverageMultiplier)}
          />
          <Row
            label="Min Collateral"
            tooltip="Minimum buyer collateral required to open a swap on this market. Trades smaller than this revert."
            value={`${formatTokenAmount(market.minCollateral, swapTokenDecimals)}${tokenSymbol ? ` ${tokenSymbol}` : ""}`}
          />
          <Row
            label="Bucket Layout"
            tooltip="Time-bucketing scheme used internally for mark-to-market accounting. Doesn't directly affect user pricing; exposed for transparency."
            value={`${Number(market.bucketInterval)}s × ${Number(market.numBuckets)} buckets`}
          />
        </Section>

        <Section title="Liquidity">
          <Row
            label="Available Liquidity"
            tooltip="Maximum notional the pool can currently back for new swaps, given the pool collateral, base rate, term, and leverage."
            value={
              // Check explicitly against null (the loading sentinel) so a real
              // `0n` (no spare capacity) renders as 0 rather than "N/A".
              availableLiquidity !== null ? (
                `${formatTokenAmount(availableLiquidity, swapTokenDecimals)}${tokenSymbol ? ` ${tokenSymbol}` : ""}`
              ) : (
                <LoadingText text="..." />
              )
            }
          />
          <Row
            label="LP Collateral"
            tooltip="Total collateral token supplied by LPs to back this market's pool."
            value={`${formatTokenAmount(market.pool.totalCollateral, swapTokenDecimals)}${tokenSymbol ? ` ${tokenSymbol}` : ""}`}
          />
          <Row
            label="Vesting Into Pool"
            tooltip="Pool gains from recently early-exited or liquidated swaps, dripping into the pool's share value over the vesting window. Withdrawals don't receive it (excluded from the burn price) and new deposits pay for it upfront (included in the mint price), so it can't be captured by minting. 0 means nothing is currently vesting."
            value={
              poolState !== undefined ? (
                `${formatTokenAmount(poolState.vestingOutstanding, swapTokenDecimals)}${tokenSymbol ? ` ${tokenSymbol}` : ""}`
              ) : (
                <LoadingText text="..." />
              )
            }
          />
        </Section>

        <Section title="Oracles">
          <Row
            label="Reference Rate Oracle"
            stacked
            tooltip="Source for the underlying floating rate. The protocol accumulates it into an internal index, and the variable leg payout at settlement is derived from the index growth between swap entry and expiry."
            value={
              <AddressValue
                address={market.referenceRateOracle}
                description={referenceRateDescription ? `${referenceRateDescription} -` : undefined}
              />
            }
          />
          <Row
            label="Base Rate Oracle"
            stacked
            tooltip="Provides the fixed-side base rate used when entering new swaps on this market."
            value={
              <AddressValue
                address={market.baseSwapRateOracle}
                description={baseSwapRateDescription ? `${baseSwapRateDescription} -` : undefined}
              />
            }
          />
          <Row
            label="Risk Premium Oracle"
            stacked
            tooltip="Optional add-on premium charged on each new swap, paid to LPs. Returns 0 if no premium is configured."
            value={
              <AddressValue
                address={market.riskPremiumOracle}
                description={riskPremiumDescription ? `${riskPremiumDescription} - ` : undefined}
              />
            }
          />
        </Section>

        <Section title="Risk Parameters">
          <Row
            label="Early Exit"
            tooltip={
              market.earlyExitAllowed
                ? "Buyers may settle this swap before its term ends. The early-exit fee is applied to the remaining fee revenue and accrues to LPs."
                : "Buyers must hold this swap until expiry; early exit is disabled by the market owner."
            }
            value={market.earlyExitAllowed ? `Allowed (${formatWadPct(market.earlyExitFee)} fee)` : "Not allowed"}
          />
          <Row
            label="Liquidation Incentive"
            tooltip="Bounty paid to whoever liquidates an undercollateralized swap. Prefunded from buyer collateral at swap entry; returned to the buyer if the swap settles normally."
            value={formatWadPct(market.liquidationIncentive)}
          />
          <Row
            label="Util Fee Curve"
            tooltip="Utilization fee charged to buyers, paid to LPs. Scales linearly up to the kink utilization, then quadratically toward the cap as the pool fills up."
            value={`slope ${formatWadPct(market.utilFeeSlopeWad)} · kink ${formatWadPct(
              market.kinkUtilization,
            )} · cap ${formatWadPct(market.maxKinkFeeWad)}`}
          />
          <Row
            label="LP Whitelist"
            tooltip="If enabled, only addresses approved by the market owner can supply LP collateral. Open markets allow any address to LP."
            value={market.lpWhitelistEnabled ? "Enabled" : "Open"}
          />
          <Row
            label="Status"
            tooltip="Active markets accept new swaps and LP supply. Terminated markets only allow settlement of existing positions and LP withdrawal."
            value={market.terminated ? "Terminated" : "Active"}
          />
        </Section>
      </div>
    </div>
  );
};

export default MarketMeta;
