import { useEffect, useState } from "react";
import { ConnectGate } from "./ConnectGate";
import { InfoTip } from "./InfoTip";
import MarketDirectionSelector from "./MarketDirectionSelector";
import { SwapSuccessDetails, SwapSuccessModal } from "./SwapSuccessModal";
import { formatUnits, parseUnits } from "viem";
import { ArrowsUpDownIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { useScaffoldReadContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useTokenPricesUsd } from "~~/hooks/useIndexer";
import { type InputMode, useSwapOrder } from "~~/hooks/useSwapOrder";
import { celebrateSwapOpened } from "~~/services/fx/fx";
import { MARKET_TOUR } from "~~/utils/onboarding/marketFirstSwap";
import { tourAnchor } from "~~/utils/onboarding/types";
import { indexerChainName } from "~~/utils/scaffold-eth";
import {
  MarketData,
  netFixedRateWad,
  useBaseSwapRate,
  useCurrentReferenceRate,
  usePreviewUtilizationFee,
  useRiskPremium,
  useSwapRate,
} from "~~/utils/swapMarkets";

// formatUnits rather than Number division: an 18-decimal token loses precision once the bigint
// exceeds 2^53.
const formatTokenAmount = (amount: bigint, decimals: number) => {
  if (!Number.isFinite(decimals) || decimals < 0) return "0.00";
  try {
    return new Intl.NumberFormat("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(formatUnits(amount, decimals)));
  } catch {
    return "0.00";
  }
};

// Explicit sign on the spread — the typographic minus matches the LP return surfaces.
const formatSignedPct = (value: number) =>
  `${value < 0 ? "−" : "+"}${new Intl.NumberFormat("en-US", {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value))}`;

// Format the committed notional for display: group the integer part (en-US) but preserve every
// fraction digit the user entered. toLocaleString() defaults to rounding at 3 dp, so we split on the
// canonical string and append the fraction verbatim (also avoids float artifacts from re-parsing).
const formatNotionalDisplay = (value: string): string => {
  const [intPart, fracPart] = value.split(".");
  // Group on the string itself — Number() would lose precision above MAX_SAFE_INTEGER.
  const grouped = (intPart || "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
};

// The committed total, displayed like every other total on the card (formatTokenAmount's 2 dp) —
// the same quantity must not read as 5.11 in one input mode and 856.126911 in the other. The extra
// digits are a slider artifact anyway: its stops inherit the fraction of minTotalSize. Display only;
// the precise target stays in state and is what the solve and the approval are sized off.
const formatSpendDisplay = (value: string): string =>
  new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(value));

// The slider endpoints and the E503 notice quote the spend bounds themselves, which are now carried
// at the token's precision rather than at cents — and on an 18-decimal token a real bound can sit
// below a cent, where two fraction digits render it as a flat "0". Drop to significant digits there
// so the bound stays legible whatever the token's scale.
const formatBoundDisplay = (value: number, notation?: "compact"): string =>
  new Intl.NumberFormat(
    "en-US",
    value > 0 && value < 0.01 ? { notation, maximumSignificantDigits: 3 } : { notation, maximumFractionDigits: 2 },
  ).format(value);

// Trailing colon on the quote labels. Desktop keeps "Label ⓘ:"; below lg the colon after the
// larger info icon reads as stray punctuation, and the row layout already pairs label and value.
const LabelColon = () => <span className="max-lg:hidden">:</span>;

// Rate Display Component
const RateDisplay: React.FC<{
  market: MarketData;
  marketId: string;
  debouncedNotionalSize: string;
  swapTokenDecimals: number;
  // Receive rate minus pay rate, WAD. Computed by the parent, which already reads both legs and the
  // seasoned util fee; null while any of those is still resolving.
  currentSpreadWad: bigint | null;
  // Most this position can pay out, in swap-token base units, with its symbol. Both come from the
  // parent, which already holds the LP-collateral figure for the E503 gate; null while it resolves.
  maxProfit: bigint | null;
  // Notional ÷ the collateral the contract quoted for it, unitless. From the parent, which holds
  // that quote; null while it resolves or while it belongs to a stale notional.
  effectiveLeverage: number | null;
  tokenSymbol: string;
  // "predict" adds a Break-even row and drops "swap" from the tooltips; see OrderWidget's variant.
  variant: "market" | "predict";
}> = ({
  market,
  marketId,
  debouncedNotionalSize,
  swapTokenDecimals,
  currentSpreadWad,
  maxProfit,
  effectiveLeverage,
  tokenSymbol,
  variant,
}) => {
  const isPredict = variant === "predict";
  // "swap " ahead of "entry"/"term" in the tooltips on the market page; Predict never says swap.
  const swapQualifier = isPredict ? "" : "swap ";
  const decimalsReady = Number.isFinite(swapTokenDecimals) && swapTokenDecimals >= 0;

  // Calculate dynamic swap rate based on notional size using shared hook.
  // Default size when notional is 0 = 1,000,000 whole-token units (matches the prior 1e12 = 1M USDC fallback).
  const {
    swapRate: dynamicSwapRate,
    formattedRate: dynamicSwapRateFormatted,
    isLoading: swapRateLoading,
  } = useSwapRate(
    marketId,
    decimalsReady
      ? Number(debouncedNotionalSize) > 0
        ? parseUnits(debouncedNotionalSize, swapTokenDecimals)
        : parseUnits("1000000", swapTokenDecimals)
      : 0n,
  );

  // BUY_FLOATING "Receive Fixed" is THIS market's own base rate (the fixed leg buySwap books off
  // market.baseSwapRateOracle) — on a Cumulative pair the twin's quote is the bumped one.
  // Only the raw wad is needed now: the displayed figure is this rate net of the pool fee.
  const { baseRate: ownBaseRateRaw, isLoading: baseRateLoading } = useBaseSwapRate(marketId);

  // Convention-agnostic current rate via Views (15min window for cumulative oracles).
  const { referenceRateWad, isLoading: referenceRateLoading } = useCurrentReferenceRate(marketId);

  // Format reference rate for display
  const formatReferenceRate = () => {
    if (!referenceRateWad) return "N/A";
    try {
      // Rates are in WAD format (18 decimals) where 1e18 = 100%
      const rateAsDecimal = parseFloat(formatUnits(referenceRateWad, 18));
      return new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(rateAsDecimal);
    } catch {
      return "N/A";
    }
  };

  // Pool Fee = utilFee + riskPremium, charged on the side the buyer pays. Mirrors the
  // markets list view (MarketsTable.tsx) which uses the same formula.
  const { targetNetwork } = useTargetNetwork();
  const tradeSize =
    decimalsReady && Number(debouncedNotionalSize) > 0 ? parseUnits(debouncedNotionalSize, swapTokenDecimals) : 0n;
  // Authoritative seasoned util fee straight from the contract — matches what buySwap charges
  // (prices liquidity against the 1h EMA and blends over-capacity trades at f(100%), neither of
  // which is reproducible off-chain). The ?? 0n below is only an arithmetic placeholder for
  // poolFee/all-in math; the pool-fee and all-in-rate displays gate on `utilFeeFromContract ===
  // undefined` and render "..." while it's unresolved rather than a fee-omitting (understated) rate.
  const { utilizationFee: utilFeeFromContract } = usePreviewUtilizationFee(
    marketId,
    tradeSize > 0n ? tradeSize : undefined,
  );
  const utilFeeWad = utilFeeFromContract ?? 0n;
  // useRiskPremium hardcodes riskPremiumWad to 0n and never returns undefined, so isLoading is the
  // only way to tell "no premium" from "not read yet". Without it a configured premium shows as 0
  // for a beat and every rate carrying it — Pay Variable, Pool Fee — renders understated, then
  // jumps. utilFeeFromContract has the same shape: it goes undefined on every notional change
  // because usePreviewUtilizationFee re-keys with no placeholderData.
  const { riskPremiumWad, isLoading: riskPremiumLoading } = useRiskPremium(
    market.riskPremiumOracle,
    Number(targetNetwork.id),
  );
  const poolFeeWad = utilFeeWad + riskPremiumWad;
  const quoteFeesPending = utilFeeFromContract === undefined || riskPremiumLoading;

  // Protocol fee — annual rate set by Admin (0–3% capped). Charged at swap entry, scaled by notional and term.
  const { data: protocolFeeRateRaw } = useScaffoldReadContract({
    contractName: "Admin",
    functionName: "PROTOCOL_FEE_RATE" as any,
    query: { staleTime: 30_000 },
  } as any);
  const protocolFeeWad = (protocolFeeRateRaw as unknown as bigint | undefined) ?? 0n;

  const formatPct = (wad: bigint) =>
    new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(Number(wad) / 1e18);

  // BUY_FLOATING quote: "Pay Variable" is the bare reference rate and the pool fee is deducted
  // from "Receive Fixed" instead. Nets identically to the contract's referenceRate + fee on the
  // floating leg (see netFixedRateWad), and leaves the displayed fixed rate as the break-even.
  // Goes negative when the fee exceeds the fixed rate; rendered as-is.
  const netFixedWad = netFixedRateWad((ownBaseRateRaw as unknown as bigint | undefined) ?? undefined, poolFeeWad);
  const netFixedFormatted = netFixedWad !== undefined ? formatPct(netFixedWad) : null;

  // Predict only: the variable rate's term average at which the position comes out even. That is the
  // fixed rate as displayed (pool fee already in) moved by the Protocol Fee, which buySwap takes up
  // front as notional × rate × term / year and never returns, so it shifts break-even by exactly its
  // rate. Same maths as the Predict card's useSideQuote, but priced at the size entered here rather
  // than at 1% of liquidity. Pending mirrors the rows it is built from: Pay Fixed, or Receive Fixed
  // and the pool fee, plus the protocol fee read.
  const breakEvenPending =
    protocolFeeRateRaw === undefined || (market.rateType === 0 ? swapRateLoading : baseRateLoading || quoteFeesPending);
  const breakEvenWad =
    market.rateType === 0
      ? dynamicSwapRate
        ? dynamicSwapRate + protocolFeeWad
        : null
      : netFixedWad !== undefined
        ? netFixedWad - protocolFeeWad
        : null;

  // Check if notional size is selected (greater than 0)
  const hasNotionalSize = Number(debouncedNotionalSize) > 0;

  return (
    <div className="text-md mt-1" {...tourAnchor(MARKET_TOUR.orderQuote)}>
      {/* Profit Threshold Display — temporarily hidden */}
      {/* <div className="flex justify-between items-center mb-3">
        <span className="text-base">
          Profit Threshold
          <span className="relative ml-1 group">
            <span className="cursor-help text-base-content/60 hover:text-base-content/40">ⓘ</span>
            <div className="absolute bottom-full left-1/2 transform -translate-x-1/2 mb-2 px-2 py-1 text-xs text-neutral-content bg-neutral rounded opacity-0 group-hover:opacity-100 transition-opacity duration-200 pointer-events-none w-64">
              {market.rateType === 0
                ? "You profit when the time-weighted average variable rate exceeds this rate for the duration of the swap, excluding protocol fees."
                : "You profit when the time-weighted average variable rate stays below this rate for the duration of the swap, excluding protocol fees."}
            </div>
          </span>
          :
        </span>
        <span className="font-bold text-info text-lg">
          {!hasNotionalSize
            ? "--"
            : market.rateType === 0
              ? swapRateLoading
                ? "..."
                : dynamicSwapRateFormatted
                  ? `> ${dynamicSwapRateFormatted}`
                  : "N/A"
              : baseRateLoading
                ? "..."
                : dynamicBaseRateFormatted
                  ? `< ${dynamicBaseRateFormatted}`
                  : "N/A"}
        </span>
      </div> */}

      <div className="text-base font-semibold border-b border-base-300 pb-1 mb-2">Current Quote</div>

      <div className="text-md mt-1">
        <div className="flex justify-between items-center">
          <span>
            {market.rateType === 0 ? (
              <>
                Receive Variable
                <InfoTip width="w-64">
                  Current floating rate is shown. However, the rate used for settlement is an approximation of the
                  time-weighted average rate during the {swapQualifier}term.
                </InfoTip>
                <LabelColon />
              </>
            ) : (
              <>
                Pay Variable
                <InfoTip width="w-64">
                  The current floating rate of the underlying market. The rate used for settlement is an approximation
                  of the time-weighted average during the {swapQualifier}term.
                </InfoTip>
                <LabelColon />
              </>
            )}
          </span>
          <span className="font-bold">
            {!hasNotionalSize ? (
              "--"
            ) : referenceRateLoading ? (
              "..."
            ) : (
              <>
                {formatReferenceRate()}
                <sup className="ml-0.5 text-base-content/50">*</sup>
              </>
            )}
          </span>
        </div>
      </div>

      <div className="flex justify-between items-center mt-2">
        <span>
          {market.rateType === 0 ? (
            <>
              Pay Fixed
              <InfoTip width="w-64">This rate includes the Pool Fee, which is paid to LPs.</InfoTip>
              <LabelColon />
            </>
          ) : (
            <>
              Receive Fixed
              <InfoTip width="w-64">
                Your fixed rate after the Pool Fee is deducted. You profit while the variable rate averages below this
                over the term.
              </InfoTip>
              <LabelColon />
            </>
          )}
        </span>
        <span className="font-bold">
          {!hasNotionalSize
            ? "--"
            : market.rateType === 0
              ? swapRateLoading
                ? "..."
                : dynamicSwapRateFormatted || "N/A"
              : baseRateLoading || quoteFeesPending
                ? "..."
                : netFixedFormatted || "N/A"}
        </span>
      </div>

      {/* BUY_FLOATING: the pool fee rides the floating leg in the contract, but the quote
          shows it deducted from fixed — same net, and it makes break-even directly readable.
          Nest it under "Receive Fixed" so the deduction stays visible rather than silent.
          "net of" (not "less") and no minus sign: this states what is ALREADY out of the rate
          above, mirroring the BUY_FIXED "incl. Pool Fee" row. A minus reads as an instruction
          to subtract again, which is exactly how the first reader parsed it. */}
      {market.rateType === 1 && (
        <div className="flex justify-between items-center pl-4 mt-1 text-sm text-base-content/60">
          <span>
            ↳ net of Pool Fee
            <InfoTip width="w-64">
              Utilization fee plus risk premium, locked at {swapQualifier}entry and paid to LPs. Already taken out of
              the rate above. The contract prices this into the variable leg; we show it deducted from fixed instead,
              which nets out identically and makes the break-even directly readable.
            </InfoTip>
          </span>
          <span>{!hasNotionalSize ? "--" : quoteFeesPending ? "..." : formatPct(poolFeeWad)}</span>
        </div>
      )}

      {/* For BUY_FIXED the "Pay Fixed" row above already includes pool fee — nest it
          beneath that row to make the inclusion visually explicit. */}
      {market.rateType === 0 && (
        <div className="flex justify-between items-center pl-4 mt-1 text-sm text-base-content/60">
          <span>
            ↳ incl. Pool Fee
            <InfoTip width="w-64">
              Utilization fee plus risk premium charged at {swapQualifier}entry. Already baked into the rate above; paid
              to LPs.
            </InfoTip>
          </span>
          <span>{!hasNotionalSize ? "--" : quoteFeesPending ? "..." : formatPct(poolFeeWad)}</span>
        </div>
      )}

      {/* Protocol Fee — annualized rate set by governance, capped at 3% APR. */}
      <div className="flex justify-between items-center mt-2">
        <span>
          Protocol Fee
          <InfoTip width="w-64">
            Annual rate charged by the protocol at {swapQualifier}entry, scaled by notional and term.
          </InfoTip>
          <LabelColon />
        </span>
        {/* Distinguish "the protocol charges nothing" from "the rate hasn't been read yet" — both
            render 0.00% otherwise, and today's live rate genuinely is 0. */}
        <span className="font-bold">{protocolFeeRateRaw === undefined ? "..." : formatPct(protocolFeeWad)}</span>
      </div>

      {/* Predict only: the figure the Up/Down wording compares the average against (see breakEvenWad). */}
      {isPredict && (
        <div className="flex justify-between items-center mt-2">
          <span>
            Break-even
            <InfoTip width="w-64">
              {market.rateType === 0
                ? "Pay Fixed plus the Protocol Fee. If the variable rate averages above this over the term you gain at expiry; below it, you lose."
                : "Receive Fixed minus the Protocol Fee. If the variable rate averages below this over the term you gain at expiry; above it, you lose."}{" "}
              Priced at the size entered, so it can differ from the card&apos;s figure.
            </InfoTip>
            <LabelColon />
          </span>
          <span className="font-bold">
            {!hasNotionalSize
              ? "--"
              : breakEvenPending
                ? "..."
                : breakEvenWad !== null
                  ? formatPct(breakEvenWad)
                  : "N/A"}
          </span>
        </div>
      )}

      {/* Current Spread — the two rate rows above, netted. Fees already sit in whichever leg the
          buyer pays, so the sign reads the same in both market directions. Only a positive spread
          is tinted; a negative one stays default-weight rather than alarming in red, since it is a
          routine quote state and not an error. */}
      <div className="flex justify-between items-center mt-2">
        <span>
          Current Spread
          <InfoTip width="w-64">
            The receive rate minus the pay rate shown above, with the Pool Fee already included in whichever leg you
            pay. Positive means this position gains while the variable rate stays where it is.
          </InfoTip>
          <LabelColon />
        </span>
        <span
          className={`font-bold ${
            !hasNotionalSize || currentSpreadWad === null
              ? ""
              : currentSpreadWad < 0n
                ? "text-base-content"
                : "text-success"
          }`}
        >
          {!hasNotionalSize
            ? "--"
            : currentSpreadWad === null
              ? "..."
              : formatSignedPct(Number(currentSpreadWad) / 1e18)}
        </span>
      </div>

      {/* Notional over the collateral actually posted, so it moves with the live rate and fees
          rather than sitting at the market's leverage multiplier — which is a divisor inside the
          collateral formula, not this ratio. Untinted: it scales both gains and losses, so tinting
          it success would read as an upside figure. Rounded whole, matching the markets table. */}
      <div className="flex justify-between items-center mt-2">
        <span>
          Effective leverage
          <InfoTip width="w-64">
            Your notional divided by the collateral you post: how much notional each unit of collateral carries. Your
            gain or loss is the rate difference applied to that full notional over the term, not to the collateral
            itself.
          </InfoTip>
          <LabelColon />
        </span>
        <span className="font-bold">
          {!hasNotionalSize
            ? "--"
            : effectiveLeverage === null
              ? "..."
              : `${new Intl.NumberFormat("en-US").format(Math.round(effectiveLeverage))}x`}
        </span>
      </div>

      {/* A CEILING, not a forecast — the settlement cap, reached only if the variable rate moves far
          enough to exhaust the pool's backing. Deliberately untinted: text-success would sell it as
          an expected outcome, and the row that actually speaks to the likely result is the spread
          directly above. Labelled for the buyer rather than for the mechanism ("pool collateral"
          names what backs the cap, which belongs in the tooltip, not on the row). */}
      <div className="flex justify-between items-center mt-2">
        <span>
          Max profit
          <InfoTip width="w-64">
            The most this position can pay you. Your payout is capped at the collateral the pool posts to back this{" "}
            {isPredict ? "position" : "swap"}, so gains stop there however far the rate moves. Reaching it is the
            extreme case, not the expected one.
          </InfoTip>
          <LabelColon />
        </span>
        <span className="font-bold">
          {!hasNotionalSize ? (
            "--"
          ) : maxProfit === null ? (
            "..."
          ) : (
            <>
              {formatTokenAmount(maxProfit, swapTokenDecimals)}{" "}
              <span className="text-gray-400 text-sm font-normal">{tokenSymbol || "TOKEN"}</span>
            </>
          )}
        </span>
      </div>
    </div>
  );
};

// Order Widget Component
const OrderWidget: React.FC<{
  market: MarketData;
  marketId: string;
  markets?: MarketData[];
  marketIds?: string[];
  // Fired once a buySwap tx is mined, so the page can refresh the Positions table.
  // createdSwapId is the new swap's id from the receipt's SwapCreated log (undefined
  // when the log parse failed) — it lets the page retry its indexer refetch until
  // the new swap is actually returned, instead of one shot against a lagging indexer.
  onTransactionSuccess?: (createdSwapId?: string) => void;
  // Forwarded to MarketDirectionSelector: switch sides in place instead of navigating (see there).
  onSelectSide?: (marketId: string) => void;
  // "predict" (the Predict modal) words the sides Up/Down: the direction tabs, their explainer, the
  // submit label and the position noun. Copy only — amounts, approvals and slippage are untouched.
  variant?: "market" | "predict";
  // Reports while an approval or buy is in flight, so a host sheet can refuse to close (or switch market)
  // mid-transaction. Read-only: it reports the hook's own state and changes nothing.
  onBusyChange?: (busy: boolean) => void;
}> = ({
  market,
  marketId,
  markets,
  marketIds,
  onTransactionSuccess,
  onSelectSide,
  variant = "market",
  onBusyChange,
}) => {
  const isPredict = variant === "predict";
  // What the buyer is opening, in the host's words. The market page keeps "swap".
  const positionNoun = isPredict ? "position" : "swap";
  // Predict's submit label. The arrow is decoration, kept out of the button's accessible name.
  const predictSubmitLabel = (
    <>
      Buy {market.rateType === 0 ? "Up" : "Down"} <span aria-hidden="true">{market.rateType === 0 ? "↑" : "↓"}</span>
    </>
  );

  // The quote, the total-spend solver, slippage, approval and buySwap: the shared buy path (see
  // useSwapOrder). Everything below is presentation and card-local UI state.
  const {
    targetNetwork,
    notionalSize,
    setNotionalSize,
    debouncedNotionalSize,
    totalMode,
    totalTarget,
    switchInputMode,
    applyTotalTarget,
    commitAmount,
    rateSlippageBps,
    setRateSlippageBps,
    feeSlippageBps,
    setFeeSlippageBps,
    totalInSlippageBps,
    setTotalInSlippageBps,
    sanitizeBps,
    swapTokenDecimalsNum,
    decimalsReady,
    tokenSymbol,
    minNotionalSize,
    maxNotionalSize,
    minNotionalDisplay,
    minTotalSize,
    maxTotalSize,
    tokenStep,
    requiredCollateralBN,
    isRequiredCollateralLoading,
    liquidationBounty,
    protocolFeeAmount,
    totalBuyerRequired,
    belowMinimum,
    maxProfit,
    effectiveLeverage,
    currentSpreadWad,
    rateBoundPreview,
    markupBoundPreview,
    maxTotalInPreview,
    slippageQuoteMissing,
    notionalPending,
    totalSolvePending,
    solveFailed,
    notionalSolveSettling,
    totalRequiredSettling,
    awaitingTotalSeed,
    isAllowanceLoaded,
    requiresApproval: requiresApprovalModal,
    approve: handleApproveModal,
    isApproving: isApprovingModal,
    submit,
    isBuying,
  } = useSwapOrder({ market, marketId, analyticsProduct: isPredict ? "predict" : "markets" });
  const busy = isApprovingModal || isBuying;
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  // Order-confirmed feedback: toggles the one-shot border/glow pulse on the card.
  const [justSucceeded, setJustSucceeded] = useState(false);
  // Success modal payload, captured from the receipt's SwapCreated log. null = closed. Stays
  // null when the log can't be decoded so the flow degrades to the toast + card pulse alone.
  const [swapSuccess, setSwapSuccess] = useState<{ details: SwapSuccessDetails; txHash: `0x${string}` } | null>(null);
  const [isEditingNotional, setIsEditingNotional] = useState(false);
  const [editingNotionalValue, setEditingNotionalValue] = useState("0");
  // The Advanced slippage disclosure only controls visibility, never whether the bounds are sent
  // (useSwapOrder always sends them at whatever the fields hold).
  const [showAdvanced, setShowAdvanced] = useState(false);
  const { priceByToken: tokenPriceUsd } = useTokenPricesUsd(indexerChainName(targetNetwork));

  // The hook's switchInputMode is order state only; closing the inline edit is this card's part.
  const onSwitchInputMode = (mode: InputMode) => {
    setIsEditingNotional(false);
    switchInputMode(mode);
  };

  // Commit the inline edit in whichever unit is active.
  const commitEditedAmount = () => commitAmount(Number(editingNotionalValue));

  // Format a swap-token amount (base units) for display. Shared by the total and its breakdown,
  // so every row rounds identically.
  const formatSwapTokenAmount = (amount: bigint | null) =>
    amount === null ? "0.00" : formatTokenAmount(amount, swapTokenDecimalsNum);

  // Collateral / bounty / fee split of the total. Rendered wherever the total is currently shown —
  // under the panel in notional mode, under the input in total mode — so the decomposition always
  // sits with the number it decomposes. The protocol fee term is omitted while PROTOCOL_FEE_RATE is
  // 0 rather than rendering a permanent "0.00".
  const totalBreakdown =
    requiredCollateralBN === null ? null : (
      <>
        Collateral {formatSwapTokenAmount(requiredCollateralBN)} · Liquidation bounty{" "}
        {formatSwapTokenAmount(liquidationBounty)}
        {protocolFeeAmount !== null && protocolFeeAmount > 0n && (
          <> · Protocol fee {formatSwapTokenAmount(protocolFeeAmount)}</>
        )}
      </>
    );

  // USD beside a swap-token amount, rendered inline between the figure and its token symbol.
  // Parenthesized rather than prefixed with ≈: sitting against the amount it converts it already
  // reads as a conversion, and the bracket keeps it from being mistaken for a second figure. null
  // when the price feed hasn't resolved the token or there is nothing to convert, so nothing renders
  // rather than an empty bracket or a "($0.00)".
  const formatUsd = (tokens: number): string | null => {
    if (!Number.isFinite(tokens) || tokens <= 0) return null;
    const price = tokenPriceUsd.get(market.swapToken.toLowerCase());
    if (price === undefined) return null;
    return `(${new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 2,
    }).format(tokens * price)})`;
  };

  // Converts the QUOTED total, which is the figure both of its render sites derive from: the panel
  // value in notional mode, and the breakdown line under the input in total mode. Deliberately not
  // the typed target — the breakdown it leads decomposes the quote, so converting anything else
  // would leave the line's own terms failing to sum to it.
  const totalRequiredUsd =
    totalBuyerRequired !== null && decimalsReady
      ? formatUsd(Number(formatUnits(totalBuyerRequired, swapTokenDecimalsNum)))
      : null;

  const beginEditing = () => {
    setEditingNotionalValue(totalMode ? totalTarget : notionalSize);
    setIsEditingNotional(true);
  };

  // One input, rendered into whichever panel is active — a single element rather than a copy per
  // panel, so focus and the edit buffer cannot diverge between them.
  const amountInput = (
    <LocaleNumberInput
      className="text-center max-lg:text-left text-2xl max-lg:text-[34px] max-lg:leading-tight max-lg:[font-family:inherit]! font-bold max-lg:tabular-nums bg-transparent border-none outline-none w-full"
      value={editingNotionalValue}
      maxDecimals={swapTokenDecimalsNum}
      onValueChange={v => {
        if (v === "") {
          setEditingNotionalValue("0");
          return;
        }
        // Clamp to the cap for whichever unit is active. Conversion happens on COMMIT, never here:
        // LocaleNumberInput re-invokes onValueChange with its own truncated output, so converting
        // in this handler would feed back on itself.
        const numValue = Number(v);
        const cap = totalMode ? maxTotalSize : maxNotionalSize;
        setEditingNotionalValue(cap > 0 && numValue > cap ? cap.toString() : v);
      }}
      onBlur={() => {
        commitEditedAmount();
        setIsEditingNotional(false);
      }}
      enterKeyHint="done"
      autoComplete="off"
      aria-label={totalMode ? "Total required" : isPredict ? "Position size" : "Notional swap size"}
      onKeyDown={e => {
        if (e.key === "Enter") {
          commitEditedAmount();
          setIsEditingNotional(false);
        } else if (e.key === "Escape") {
          setEditingNotionalValue(totalMode ? totalTarget : notionalSize);
          setIsEditingNotional(false);
        }
      }}
      autoFocus
    />
  );

  // The two panels are one shell rendered twice. `active` is the one being typed, which the caller
  // always places on top; only the border, the ground and the pencil separate it from the derived
  // one, and both carry the same padding and border width so nothing shifts when they trade places.
  const panelShell = (active: boolean, label: string, tip: string, body: React.ReactNode, footer?: React.ReactNode) => (
    <div className="py-2">
      <div className="flex justify-between items-center mb-1">
        <span className="text-sm text-base-content/70">
          {label}
          <InfoTip width="w-64">{tip}</InfoTip>
        </span>
      </div>
      {/* Below lg the typed amount reads like a native input: a large left-aligned tabular figure
          on an inset field. The derived panel stays plain text, aligned to match. */}
      <div
        className={`text-center text-2xl font-bold max-lg:text-left max-lg:tabular-nums max-lg:[font-family:inherit]! max-lg:tracking-tight ${
          active
            ? "max-lg:rounded-xl max-lg:bg-base-200 max-lg:px-4 max-lg:py-2 max-lg:text-[34px] max-lg:leading-tight"
            : ""
        }`}
      >
        {body}
      </div>
      {footer}
    </div>
  );

  const totalPanel = (active: boolean) =>
    panelShell(
      active,
      "Total Required",
      isPredict ? "What leaves your wallet at entry." : "What leaves your wallet at swap entry.",
      active && isEditingNotional ? (
        amountInput
      ) : active ? (
        <button
          type="button"
          onClick={beginEditing}
          className="w-full cursor-text hover:opacity-80 transition-opacity max-lg:min-h-11 max-lg:text-left"
        >
          {/* Once the quote lands it — not the typed target — is what this reads. They agree to
              within the refine tolerance on a converged solve, and where they DON'T agree is exactly
              where the old behaviour was worst: a solve that stopped short kept advertising the ask
              while the wallet would pay the quote. Falls back to the target while the quote is in
              flight so the field is never blank. */}
          {totalBuyerRequired !== null && !notionalSolveSettling ? (
            formatSwapTokenAmount(totalBuyerRequired)
          ) : awaitingTotalSeed ? (
            <span className="loading loading-spinner loading-sm align-middle" />
          ) : (
            formatSpendDisplay(totalTarget)
          )}{" "}
          <span className="text-gray-400 text-base font-normal">{tokenSymbol || ""}</span>
        </button>
      ) : totalRequiredSettling ? (
        <span className="loading loading-spinner loading-sm align-middle" />
      ) : (
        <span className="text-base-content/70">
          {formatSwapTokenAmount(totalBuyerRequired)}{" "}
          <span className="text-gray-400 text-base font-normal">{tokenSymbol || "TOKEN"}</span>
        </span>
      ),
      // The USD and the split decompose the TOTAL, so they travel with this panel into either slot
      // rather than staying put and describing the notional half the time. The USD leads the line
      // because it converts that total; trailing it would sit against the liquidation bounty and
      // read as converting that. min-h reserves the row against a jump as the quote lands.
      <div className="text-center max-lg:text-left text-xs text-base-content/60 mt-1 min-h-4" key="total-sub">
        {totalRequiredSettling ? (
          // Only while this panel is the input: there the value above does not spin, so this line is
          // the one place a settling quote can show itself. Derived, the value already spins.
          active ? (
            <span className="loading loading-spinner loading-xs align-middle" />
          ) : null
        ) : (
          <>
            {totalRequiredUsd !== null && <>{totalRequiredUsd} · </>}
            {totalBreakdown}
          </>
        )}
      </div>,
    );

  const notionalPanel = (active: boolean) =>
    panelShell(
      active,
      isPredict ? "Position Size" : "Notional Swap Size",
      "The notional amount used for calculating payments.",
      active && isEditingNotional ? (
        amountInput
      ) : active ? (
        <button
          type="button"
          onClick={beginEditing}
          className="w-full cursor-text hover:opacity-80 transition-opacity max-lg:min-h-11 max-lg:text-left"
        >
          {formatNotionalDisplay(notionalSize)}{" "}
          <span className="text-gray-400 text-base font-normal">{tokenSymbol || ""}</span>
        </button>
      ) : notionalSolveSettling ? (
        <span className="loading loading-spinner loading-sm align-middle" />
      ) : (
        <span className="text-base-content/70">
          {/* Rounded behind a ~: solved backwards from the spend, so its fraction digits are an
              artifact of the inversion and shift as the quote refines. */}
          ~{new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(notionalSize))}{" "}
          <span className="text-gray-400 text-base font-normal">{tokenSymbol || "TOKEN"}</span>
        </span>
      ),
    );

  const handleBuySwap = async () => {
    const result = await submit();
    // Nothing executed on-chain (a guard tripped, a Safe proposal was queued, or the tx failed and
    // the hook has already reported it): skip every completed-order effect below.
    if (!result) return;
    // Confetti + cha-ching (each respects the user's sound/animation settings).
    celebrateSwapOpened(result.successDetails);
    // Only when the receipt's SwapCreated log decoded; otherwise the toast + card pulse alone.
    if (result.successDetails) setSwapSuccess({ details: result.successDetails, txHash: result.hash });
    // Let the host page refresh its Positions table now that the tx is mined.
    onTransactionSuccess?.(result.createdSwapId);
    // One border/glow pulse on the card to confirm the order landed.
    setJustSucceeded(true);
    window.setTimeout(() => setJustSucceeded(false), 1000);
  };

  return (
    <>
      <div className={`card lg:sticky lg:top-6 ${justSucceeded ? "order-flash" : ""}`} style={{ overflow: "visible" }}>
        <div className="card-body">
          {/* LONG/SHORT Market Selection */}
          <MarketDirectionSelector
            market={market}
            marketId={marketId}
            markets={markets}
            marketIds={marketIds}
            onSelectSide={onSelectSide}
            variant={variant}
          />

          {/* Available Liquidity Display — temporarily hidden */}
          {/* <div className="text-sm text-base-content/70 mb-2">
                Available Liquidity:{" "}
                {market ? formatTokenAmount(availableLiquidity, swapTokenDecimalsNum, tokenSymbol) : "N/A"}
              </div> */}

          {/* Size Input. The two denominations are one order seen two ways, stacked as identical
              panels with the ⇅ on the seam between them and the slider under both. The panel being
              TYPED is always on top and the derived one always below, so "the field is the top box"
              holds however the toggle is set — the ⇅ swaps which denomination occupies which slot.
              The slider drives whichever is on top. */}
          <div className="form-control mb-4">
            {/* Size controls only (not the quote below) — the onboarding tour spotlights this block. */}
            <div {...tourAnchor(MARKET_TOUR.orderSize)}>
              {totalMode ? totalPanel(true) : notionalPanel(true)}

              {/* ⇅ on the seam, drawn over a rule spanning the card so it reads as the hinge between
                the panels rather than a control belonging to either.
                Carries NO `btn` class, deliberately, which is the one place this file departs from
                the DaisyUI-classes house rule. The aurora theme styles buttons with !important at
                every turn — `border: none` on `.btn`, a 0.35-opacity grayscale filter on
                `.btn:disabled`, and a `--kv1-glass` ground that falls to rgba(255,255,255,0.03) in
                dark mode — so a `.btn` here inherits a hairline on near-nothing and no utility can
                override it. base-100/base-content are contrast-guaranteed by definition, and with no
                `.btn` in the class list none of those rules match. Never disabled, either: a control
                the user cannot find reads as a missing feature, not a loading one, and switching
                before the estimate resolves is harmless — the panel shows 0 for the moment the seed
                fee takes to land. */}
              <div className="relative flex justify-center my-2">
                <div className="absolute inset-x-0 top-1/2 border-t border-base-300" />
                <button
                  type="button"
                  className="relative flex h-8 w-8 items-center justify-center rounded-full border border-base-300 bg-base-100 text-base-content shadow-sm transition-colors hover:border-primary hover:text-primary after:absolute after:-inset-1.5 after:content-['']"
                  onClick={() => onSwitchInputMode(totalMode ? "notional" : "total")}
                  title={totalMode ? "Switch to entering a notional size" : "Switch to entering a total spend"}
                  aria-label={totalMode ? "Switch to entering a notional size" : "Switch to entering a total spend"}
                >
                  <ArrowsUpDownIcon className="h-4 w-4" strokeWidth={2} />
                </button>
              </div>

              {totalMode ? notionalPanel(false) : totalPanel(false)}

              {/* Drives whichever panel is on top — same control, re-denominated. */}
              <input
                type="range"
                min={totalMode ? minTotalSize : minNotionalSize}
                max={totalMode ? maxTotalSize : maxNotionalSize}
                step={
                  // ~100 stops across the range in either unit, but never finer than the token can
                  // express. A cent floor would collapse to a handful of stops — or one — on any
                  // token whose whole spend range is worth less than a dollar.
                  totalMode
                    ? Math.max(maxTotalSize / 100, tokenStep)
                    : Math.max(1000, Math.floor(maxNotionalSize / 100))
                }
                className="range range-primary mt-4 w-full"
                value={totalMode ? totalTarget : notionalSize}
                onChange={e => (totalMode ? applyTotalTarget(Number(e.target.value)) : setNotionalSize(e.target.value))}
              />
              {/* Endpoints carry no unit: they bound the panel they drive, which is already labelled
                with the token. */}
              <div className="flex justify-between text-xs text-base-content/60 mb-2">
                <span>{formatBoundDisplay(totalMode ? minTotalSize : minNotionalSize, "compact")}</span>
                <span>{formatBoundDisplay(totalMode ? maxTotalSize : maxNotionalSize, "compact")}</span>
              </div>

              {/* Keeps its own subject ("Collateral and bounty") rather than opening with a bare
                "Returned at settlement", which would attach to whichever panel sat above it. Naming
                it is what lets one sentence serve both orderings. Entry timing is left implicit:
                nothing is returned that was not first taken. Ungated, because it describes the
                mechanic rather than any solved number and must not reflow as the quote settles.

                The max-loss clause is an identity, not a rounding: every path caps the buyer's loss
                at collateral + bounty + protocol fee, which IS the total required. Expiry and early
                exit return the bounty and so come in under it (Utils.settleSwap); buyer-side
                liquidation sends collateral to the pool and the bounty to the liquidator, reaching
                it exactly. It earns its place now that Max profit is on the card — an upside figure
                with no downside anchor beside it is the half of the pair that sells.
                "on this swap" is load-bearing: the cap is per position, and unscoped the sentence
                invites reading as an account-wide floor by someone holding several. */}
              <p className="text-xs text-base-content/60 mb-4">
                Collateral and bounty are returned at settlement, plus any gains or minus any losses from the rate
                difference over the term. Total Required is the most you can lose on this {positionNoun}.
              </p>
            </div>

            {/* Dynamic Rate Display */}
            <RateDisplay
              market={market}
              marketId={marketId}
              debouncedNotionalSize={debouncedNotionalSize}
              swapTokenDecimals={swapTokenDecimalsNum}
              currentSpreadWad={currentSpreadWad}
              maxProfit={maxProfit}
              effectiveLeverage={effectiveLeverage}
              tokenSymbol={tokenSymbol || ""}
              variant={variant}
            />
          </div>

          {/* Advanced: slippage tolerance. Collapsed by default, but the tolerances inside are
                  live either way — this disclosure reveals them, it does not arm them. Clearing a
                  field is what turns that bound off. */}
          <details
            className="group form-control mb-4"
            open={showAdvanced}
            onToggle={e => setShowAdvanced((e.target as HTMLDetailsElement).open)}
          >
            {/* Below lg: a 44px disclosure row with a rotating chevron instead of an underlined link. */}
            <summary className="cursor-pointer select-none mb-2 list-none [&::-webkit-details-marker]:hidden text-sm text-base-content/70 hover:text-base-content underline underline-offset-2 max-lg:flex max-lg:min-h-11 max-lg:items-center max-lg:justify-between max-lg:text-[15px] max-lg:no-underline">
              {showAdvanced ? "Hide advanced options" : "See advanced options"}
              <ChevronRightIcon
                aria-hidden="true"
                className="h-4 w-4 text-base-content/50 transition-transform group-open:rotate-90 lg:hidden"
                strokeWidth={2}
              />
            </summary>
            <div className="flex flex-col gap-3">
              <div className="form-control">
                <div className="flex justify-between items-center mb-1">
                  <span className="text-sm text-base-content/70">
                    {market.rateType === 0 ? "Max fixed rate slippage" : "Min fixed rate slippage"}
                    <InfoTip width="w-64">
                      {market.rateType === 0
                        ? "Order reverts if the fixed rate you pay exceeds the current quote by more than this amount."
                        : "Order reverts if the fixed rate you receive falls below the current quote by more than this amount."}
                    </InfoTip>
                  </span>
                  <span className="text-xs text-base-content/60">bps</span>
                </div>
                <input
                  type="number"
                  inputMode="numeric"
                  enterKeyHint="done"
                  autoComplete="off"
                  min="0"
                  step="1"
                  placeholder="10"
                  className="input input-bordered"
                  value={rateSlippageBps}
                  onChange={e => setRateSlippageBps(sanitizeBps(e.target.value))}
                />
                {rateBoundPreview && (
                  <div className="text-xs text-base-content/60 mt-1">
                    {market.rateType === 0
                      ? `Order reverts if fixed rate > ${rateBoundPreview}`
                      : `Order reverts if fixed rate < ${rateBoundPreview}`}
                  </div>
                )}
              </div>

              {market.rateType === 1 && (
                <div className="form-control">
                  <div className="flex justify-between items-center mb-1">
                    <span className="text-sm text-base-content/70">
                      Max fee slippage
                      <InfoTip width="w-64">
                        Reverts if the pool fee (utilization + risk premium) exceeds the current quote by more than this
                        amount.
                      </InfoTip>
                    </span>
                    <span className="text-xs text-base-content/60">bps</span>
                  </div>
                  <input
                    type="number"
                    inputMode="numeric"
                    enterKeyHint="done"
                    autoComplete="off"
                    min="0"
                    step="1"
                    placeholder="10"
                    className="input input-bordered"
                    value={feeSlippageBps}
                    onChange={e => setFeeSlippageBps(sanitizeBps(e.target.value))}
                  />
                  {markupBoundPreview && (
                    <div className="text-xs text-base-content/60 mt-1">
                      Reverts if pool fee &gt; {markupBoundPreview}
                    </div>
                  )}
                </div>
              )}

              <div className="form-control">
                <div className="flex justify-between items-center mb-1">
                  <span className="text-sm text-base-content/70">
                    Max total cost slippage
                    <InfoTip width="w-64">
                      Reverts if the total tokens pulled from your wallet (collateral + protocol fee + liquidation
                      bounty) exceed the current estimate by more than this. Bounds spend even when the rate moves
                      favorably, since collateral is sized off the absolute rate.
                    </InfoTip>
                  </span>
                  <span className="text-xs text-base-content/60">bps</span>
                </div>
                <input
                  type="number"
                  inputMode="numeric"
                  enterKeyHint="done"
                  autoComplete="off"
                  min="0"
                  step="1"
                  placeholder="50"
                  className="input input-bordered"
                  value={totalInSlippageBps}
                  onChange={e => setTotalInSlippageBps(sanitizeBps(e.target.value))}
                />
                {maxTotalInPreview && (
                  <div className="text-xs text-base-content/60 mt-1">
                    Reverts if total cost &gt; {maxTotalInPreview} {tokenSymbol || "TOKEN"}
                  </div>
                )}
              </div>
            </div>
          </details>

          {!market.earlyExitAllowed && (
            // A lasting commitment the buyer can't undo after submit (exitSwapEarly reverts E550), so it
            // gets the same alert weight as the blocking notices below rather than inline italics.
            <div role="alert" className="alert alert-warning py-2 mb-4 text-xs text-base-content/80!">
              <span>
                No early exit in this market — once opened, this {positionNoun} must be held until it expires.
              </span>
            </div>
          )}

          {/* The solve stopped without reaching the spend that was asked for, so submit is blocked.
              Without a line here the Buy button is simply dead with no reason given — this is the
              explanation for a blocking state, not a badge on something that heals itself. The
              headline above already shows the spend that IS achievable. */}
          {totalMode && solveFailed && !belowMinimum && (
            <div role="alert" className="alert alert-warning py-2 mb-4 text-xs text-base-content/80!">
              <span>
                Couldn&apos;t size a position at that exact spend — the closest is shown above. Adjust the amount, or
                switch to entering a notional size.
              </span>
            </div>
          )}

          {belowMinimum && (
            // Collateral would land below the market's minimum — buySwap would revert E503.
            <div role="alert" className="alert alert-error py-2 mb-4 text-xs text-base-content/80!">
              <span>
                This size is below the market minimum
                {totalMode
                  ? minTotalSize > 0 && ` (min ≈ ${formatBoundDisplay(minTotalSize)} ${tokenSymbol || "TOKEN"} total)`
                  : minNotionalDisplay !== null && ` (min ≈ ${minNotionalDisplay} ${tokenSymbol || "TOKEN"})`}
                . Try a larger size.
              </span>
            </div>
          )}

          {/* Action Button — <ConnectGate> enforces the geofence + ToS gate and renders this only once connected.
              Below lg it is a sticky action bar: pinned above the tab bar on a frosted strip while any
              part of the form is on screen, so it stays under the thumb while the size is edited. The
              strip bleeds to the card edges (-mx = card padding) and keeps a 16px gutter inside. */}
          <div
            className="max-lg:sticky max-lg:bottom-[var(--app-bottom-inset)] max-lg:z-20 max-lg:-mx-[var(--card-p,1.5rem)] max-lg:rounded-t-2xl max-lg:border-t max-lg:border-base-content/10 max-lg:bg-base-100/95 max-lg:px-4 max-lg:pt-2.5 max-lg:pb-3 max-lg:backdrop-blur-xl max-lg:backdrop-saturate-150"
            {...tourAnchor(MARKET_TOUR.orderSubmit)}
          >
            <ConnectGate className="w-full max-lg:h-[3.25rem] max-lg:text-base">
              {() => {
                // Approval gate is sized to the total amount the contract will pull
                // (collateral + liquidation bounty + protocol fee). Not offered for a size the
                // contract would reject anyway (E503) — the disabled button below explains why.
                if (totalBuyerRequired && requiresApprovalModal && !belowMinimum) {
                  return (
                    <button
                      className="btn btn-primary w-full max-lg:h-[3.25rem] max-lg:text-base"
                      onClick={handleApproveModal}
                      disabled={isApprovingModal}
                    >
                      {isApprovingModal ? "Approving..." : "Approve"}
                    </button>
                  );
                }

                const isProcessing = isBuying;
                // Fail closed while the allowance read is in flight: requiresApproval is
                // false then, so without this a click would skip the approval step and
                // die in wallet pre-flight on transferFrom.
                //
                // Fail closed on the quote for the same reason. maxTotalIn and the approval are both
                // sized from `totalBuyerRequired`, so a click while it is null or being re-read sends
                // caps built from a quote that has already moved — E513, or an allowance short of what
                // buySwap pulls. `notionalPending` only covers the notional axis; the quote also moves
                // with the base rate and the util fee, both of which are watched and refetch in place.
                const disabled =
                  isProcessing ||
                  Number(notionalSize) === 0 ||
                  notionalPending ||
                  totalSolvePending ||
                  belowMinimum ||
                  slippageQuoteMissing ||
                  totalBuyerRequired === null ||
                  isRequiredCollateralLoading ||
                  !isAllowanceLoaded;
                return (
                  <button
                    className={`btn w-full max-lg:h-[3.25rem] max-lg:text-base ${disabled ? "btn-disabled" : "btn-primary"}`}
                    onClick={handleBuySwap}
                    disabled={disabled}
                  >
                    {isProcessing
                      ? "Buying..."
                      : Number(totalMode ? totalTarget : notionalSize) === 0
                        ? "Enter an amount"
                        : belowMinimum
                          ? "Below Minimum Size"
                          : slippageQuoteMissing || !isAllowanceLoaded
                            ? "Loading quote..."
                            : isPredict
                              ? predictSubmitLabel
                              : "Buy Swap"}
                  </button>
                );
              }}
            </ConnectGate>
          </div>
        </div>
      </div>

      <SwapSuccessModal
        isOpen={swapSuccess !== null}
        onClose={() => setSwapSuccess(null)}
        details={swapSuccess?.details ?? null}
        txHash={swapSuccess?.txHash}
        chainId={Number(targetNetwork.id)}
        variant={variant}
      />
    </>
  );
};

export default OrderWidget;
