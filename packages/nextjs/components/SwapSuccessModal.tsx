"use client";

import Link from "next/link";
import { formatUnits } from "viem";
import { BottomSheet } from "~~/components/ui/BottomSheet";
import { CopyableHash } from "~~/components/ui/CopyableHash";
import { SuccessCheck } from "~~/components/ui/SuccessCheck";
import { useHeldWhileClosing } from "~~/components/ui/useHeldWhileClosing";
import { getBlockExplorerTxLink } from "~~/utils/scaffold-eth";
import { formatSwapTerm } from "~~/utils/swapMarkets";

/**
 * Details of a freshly bought swap. On-chain amounts are raw base units / WAD bigints exactly
 * as decoded from the SwapCreated log; display-only fields (market name, token metadata) come
 * from the order widget's state. Every field except `swapId` is optional so a partially decoded
 * log still renders (missing values show as an em-dash, never "NaN").
 */
export interface SwapSuccessDetails {
  swapId: string;
  marketName?: string;
  /** 0 = buyer pays fixed / receives floating; 1 = buyer receives fixed / pays floating. */
  rateType?: number;
  notionalAmount?: bigint;
  /** The fixed leg the buyer locked in (WAD, 1e18 = 100%). */
  fixedRateWad?: bigint;
  swapTermSeconds?: number;
  entryTimestamp?: number;
  buyerCollateral?: bigint;
  protocolFee?: bigint;
  liquidationBounty?: bigint;
  tokenSymbol?: string;
  tokenDecimals?: number;
}

const PLACEHOLDER = "—";

// WAD rate → "8.25%". Same shape as PositionsTableWidget's formatSwapRate so the modal and the
// positions table the user lands on next agree to the digit.
const formatRate = (wad: bigint | undefined): string => {
  if (wad === undefined) return PLACEHOLDER;
  return new Intl.NumberFormat("en-US", {
    style: "percent",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(wad) / 1e18);
};

// Token base units → "1,234.56 USDC". Mirrors the widget's Required Collateral display (2 dp
// minimum) but keeps up to 6 dp so small fees such as the protocol fee don't collapse to 0.00.
const formatAmount = (value: bigint | undefined, decimals: number | undefined, symbol: string | undefined): string => {
  // 0 decimals is a legal ERC-20 configuration; only negative or non-finite values are invalid.
  if (value === undefined || !Number.isFinite(decimals) || (decimals as number) < 0) return PLACEHOLDER;
  const amount = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(
    Number(formatUnits(value, decimals as number)),
  );
  return symbol ? `${amount} ${symbol}` : amount;
};

// Notional ÷ buyer collateral (same base units, so unitless) — the realized figure the markets
// table's Leverage column previews, rounded the same way. The market's leverageMultiplier is only
// a divisor inside the collateral formula, not this ratio.
const formatEffectiveLeverage = (notional: bigint | undefined, collateral: bigint | undefined): string =>
  notional === undefined || collateral === undefined || collateral <= 0n
    ? PLACEHOLDER
    : `${new Intl.NumberFormat("en-US").format(Math.round(Number(notional) / Number(collateral)))}x`;

// Unix seconds → locale date+time, same options as the positions table's Entry column.
const formatDateTime = (seconds: number | undefined): string =>
  seconds === undefined || !Number.isFinite(seconds)
    ? PLACEHOLDER
    : new Date(seconds * 1000).toLocaleString(undefined, {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
      });

// Label keeps its width; the value takes the rest and wraps (e.g. "1,234,567.123456 USDC" on a
// 320px phone) instead of pushing the row past the sheet edge.
const Row = ({ label, value, valueClass }: { label: string; value: React.ReactNode; valueClass?: string }) => (
  <div className="flex items-baseline justify-between gap-3">
    <span className="text-base-content/60 shrink-0">{label}</span>
    <span className={`min-w-0 break-words text-right tabular-nums ${valueClass ?? "font-medium"}`}>{value}</span>
  </div>
);

/** [pays fixed, receives fixed] per variant. */
const SIDE_LABELS = { market: ["Pay Fixed", "Receive Fixed"], predict: ["Up", "Down"] } as const;

/**
 * Success confirmation shown after a market-page buySwap tx confirms. Summarizes the new
 * position from the receipt's SwapCreated log, links the tx and points the user to the
 * portfolio. Mirrors FixRateSuccessModal so the two flows feel like one product.
 */
export const SwapSuccessModal = ({
  isOpen,
  onClose,
  details: liveDetails,
  txHash,
  chainId,
  variant = "market",
}: {
  isOpen: boolean;
  onClose: () => void;
  details: SwapSuccessDetails | null;
  txHash?: `0x${string}`;
  chainId?: number;
  /** "predict" keeps the Up/Down wording of the /predict cards instead of swap terms. */
  variant?: "market" | "predict";
}) => {
  const open = isOpen && liveDetails !== null;
  // The parent clears `details` as it closes; keep the last one so the sheet slides out intact.
  const details = useHeldWhileClosing(liveDetails, open);
  const heldTxHash = useHeldWhileClosing(txHash, open);
  if (!details) return null;

  const {
    swapId,
    marketName,
    rateType,
    notionalAmount,
    fixedRateWad,
    swapTermSeconds,
    entryTimestamp,
    buyerCollateral,
    protocolFee,
    liquidationBounty,
    tokenSymbol,
    tokenDecimals,
  } = details;

  const isPredict = variant === "predict";
  const title = isPredict ? "Position opened" : "Swap purchased";
  // Side wording matches the widget's quote rows: "Pay Fixed" / "Receive Fixed" on the market page, and on
  // /predict "Up" (pays fixed, gains when the rate rises) / "Down".
  const sideLabel = rateType === undefined ? undefined : SIDE_LABELS[variant][rateType === 0 ? 0 : 1];
  const hasTerm = swapTermSeconds !== undefined && Number.isFinite(swapTermSeconds);
  const expiryTimestamp = hasTerm && entryTimestamp !== undefined ? entryTimestamp + swapTermSeconds : undefined;
  // Total pulled from the wallet at entry — the same sum the widget quoted as "Required Collateral".
  const totalCharged =
    buyerCollateral !== undefined ? buyerCollateral + (protocolFee ?? 0n) + (liquidationBounty ?? 0n) : undefined;
  // Empty string on local chains (no explorer) — hide the link rather than render a dead one.
  const txLink = heldTxHash && chainId !== undefined ? getBlockExplorerTxLink(chainId, heldTxHash) : "";

  // BottomSheet portals to <body>, so no transformed/sticky ancestor of the order widget can trap
  // it: a bottom sheet below lg (scrolls when taller than the screen, actions pinned above the home
  // indicator), the compact centred dialog from lg up.
  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={title}
      contentClassName="text-center"
      footer={
        // Stacked buttons below lg (primary on top, capped to the content column on tablets); inline and
        // centred from lg up.
        <div className="mx-auto flex w-full max-w-md flex-col gap-2 lg:flex-row lg:justify-center">
          <Link href="/portfolio" className="btn btn-primary w-full max-lg:h-[50px] max-lg:text-[17px] lg:w-auto">
            View in portfolio
          </Link>
          <button className="btn btn-ghost w-full max-lg:h-[50px] max-lg:text-[17px] lg:w-auto" onClick={onClose}>
            Close
          </button>
        </div>
      }
    >
      <div className="mx-auto w-full max-w-md">
        <SuccessCheck className="mb-3 h-16 w-16 sm:mb-4 sm:h-24 sm:w-24" />

        <h3 className="text-2xl font-bold">{title}</h3>
        <p className="text-base-content/70 mt-1 text-[15px] sm:text-base">Your position is now open.</p>

        {(marketName || sideLabel) && (
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            {marketName && <span className="font-semibold break-words">{marketName}</span>}
            {sideLabel && <span className="badge badge-primary badge-outline">{sideLabel}</span>}
          </div>
        )}

        <div className="bg-base-content/5 mt-5 flex flex-col gap-2.5 rounded-2xl p-4 text-left text-[15px] lg:gap-2 lg:text-sm">
          <Row
            label={isPredict ? "Position ID" : "Swap ID"}
            value={<CopyableHash value={swapId} className="-my-3 py-3 text-[15px] lg:my-0 lg:py-0 lg:text-sm" />}
          />
          <Row label="Notional" value={formatAmount(notionalAmount, tokenDecimals, tokenSymbol)} />
          <Row label="Fixed rate" value={formatRate(fixedRateWad)} valueClass="text-primary font-bold" />
          <Row label="Term" value={hasTerm ? formatSwapTerm(swapTermSeconds) : PLACEHOLDER} />
          <Row label="Expires" value={formatDateTime(expiryTimestamp)} />
          <Row label="Effective leverage" value={formatEffectiveLeverage(notionalAmount, buyerCollateral)} />
          <div className="divider my-0" />
          <Row label="Collateral posted" value={formatAmount(buyerCollateral, tokenDecimals, tokenSymbol)} />
          <Row label="Protocol fee" value={formatAmount(protocolFee, tokenDecimals, tokenSymbol)} />
          <Row label="Liquidation bounty" value={formatAmount(liquidationBounty, tokenDecimals, tokenSymbol)} />
          <Row
            label="Total charged"
            value={formatAmount(totalCharged, tokenDecimals, tokenSymbol)}
            valueClass="font-bold"
          />
        </div>

        <p className="text-base-content/60 mt-4 text-sm">
          {txLink ? (
            <>
              <a href={txLink} target="_blank" rel="noopener noreferrer" className="link link-primary">
                View transaction
              </a>{" "}
              or manage this position anytime on the{" "}
            </>
          ) : (
            <>You can manage or close this position anytime on the </>
          )}
          <Link href="/portfolio" className="link link-primary">
            Portfolio
          </Link>{" "}
          page.
        </p>
      </div>
    </BottomSheet>
  );
};

export default SwapSuccessModal;
