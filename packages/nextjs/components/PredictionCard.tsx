import Image from "next/image";
import { InfoTip } from "~~/components/InfoTip";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useSideQuote } from "~~/hooks/useSideQuote";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import { PREDICT_CARDS_SURFACE } from "~~/utils/analytics/inPageSurfaces";
import { MarketPair } from "~~/utils/buildMarketPairs";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { formatValue, useCurrentReferenceRate, useSwapTermRateChange, useTokenSymbol } from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/** Card direction: "up" buys the fixed twin (profits when rates rise), "down" buys the variable twin. */
export type PredictionDirection = "up" | "down";

/** First word of an oracle description, lowercased — the key into MARKET_IMAGES. null while unresolved. */
export const getFirstWord = (description: string | null | undefined): string | null => {
  if (!description || description === "Loading..." || description === "Oracle") {
    return null;
  }
  return description.split(" ")[0]?.toLowerCase() || null;
};

/** Oracle description for display, with the loading/fallback sentinels rendered as a dash. */
export const getFullDescription = (description: string | null | undefined): string => {
  if (!description || description === "Loading..." || description === "Oracle") {
    return description || "--";
  }
  return description;
};

/** WAD (1e18 = 100%) → "x.xx%". */
const formatWadPct = (wad: bigint): string => `${(Number(wad) / 1e16).toFixed(2)}%`;

/** Decimal (0.0326) → "3.26%". */
const formatPct = (value: number): string => `${(value * 100).toFixed(2)}%`;

/** Profit reads green; anything else (flat, loss, unknown) stays muted. */
const returnColor = (value: number | null) => (value !== null && value > 0 ? "text-success" : "text-base-content/50");

/**
 * Phone expiry in the iOS convention: "Sat 12:45 PM" within the coming week, where the weekday is
 * unambiguous, else "Oct 25, 12:45 PM" so a 30-day term doesn't read as this Saturday.
 */
const EXPIRY_WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const EXPIRY_DATE = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000;
const formatShortExpiry = (date: Date): string =>
  (date.getTime() - Date.now() < SIX_DAYS_MS ? EXPIRY_WEEKDAY : EXPIRY_DATE).format(date);

const SideQuote = ({
  label,
  term,
  quote,
  tooltipAlign,
}: {
  label: string;
  term: string;
  quote: ReturnType<typeof useSideQuote>;
  /** Which outer edge of this half-width column the return tooltip's ⓘ sits nearest. */
  tooltipAlign: "start" | "end";
}) => {
  const { yieldValue, aprValue, yieldLoading, breakEvenWad } = quote;
  const color = returnColor(yieldValue);
  return (
    <div className="flex flex-col items-center gap-0.5">
      <div className="prediction-card__label text-xs font-semibold uppercase tracking-wide text-base-content/70">
        {label}
      </div>
      {/* This column is half the card, so the bubble grows from the ⓘ toward the card centre. InfoTip
          also opens on tap, so the caveat is readable on touch screens, not only on hover. */}
      <div className="self-stretch text-center text-[11px] text-base-content/60">
        Current {term} Return
        <InfoTip position="below" align={tooltipAlign === "start" ? "left" : "right"} width="w-64">
          Quoted off today&apos;s rates and fees, not a promise. The variable rate moves over the term, so the return
          you actually receive can be higher, lower, or a loss.
        </InfoTip>
      </div>
      {yieldLoading ? (
        <span className="loading loading-spinner loading-sm" />
      ) : (
        <div className={`text-2xl font-mono font-bold ${color}`}>
          {yieldValue !== null ? formatPct(yieldValue) : "--"}
        </div>
      )}
      <div className="text-xs text-base-content/70">
        APR{" "}
        <span className={`font-mono font-semibold ${color}`}>
          {!yieldLoading && aprValue !== null ? formatPct(aprValue) : "--"}
        </span>
      </div>
      <div className="text-xs text-base-content/70">
        Break-even{" "}
        <span className="font-mono font-semibold text-base-content">
          {breakEvenWad !== null ? formatWadPct(breakEvenWad) : "--"}
        </span>
      </div>
    </div>
  );
};

const PredictionCard = ({
  marketPair,
  onButtonClick,
  position,
  surface = PREDICT_CARDS_SURFACE,
}: {
  marketPair: MarketPair;
  onButtonClick: (direction: PredictionDirection, marketPair: MarketPair) => void;
  /** 1-based slot in the card grid, sent with `Market Clicked`. */
  position: number;
  /** `Market Clicked`'s surface: /predict's card grid unless a host names its own (an in-page one, see Analytics). */
  surface?: string;
}) => {
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork?.id || 31337;
  const { longRateMarket, longRateMarketId, shortRateMarket, shortRateMarketId } = marketPair;

  const { oracleDescription, isLoadingDescription } = useOracleDescription(longRateMarket.referenceRateOracle);
  // Both sides of a pair settle in the same swapToken, so one symbol read covers the card. Same
  // icon lookup as the markets tables: no entry, no icon.
  const { symbol: tokenSymbol } = useTokenSymbol(longRateMarket.swapToken);
  const tokenIconPath = tokenSymbol ? TOKEN_IMAGES[tokenSymbol.toLowerCase()] : null;
  const { referenceRateWad, isLoading: rateLoading } = useCurrentReferenceRate(longRateMarketId);

  const referenceRateFormatted = referenceRateWad
    ? new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Number(referenceRateWad) / 10 ** 18)
    : null;

  const longQuote = useSideQuote(longRateMarket, longRateMarketId, chainId);
  const shortQuote = useSideQuote(shortRateMarket, shortRateMarketId, chainId);

  // Both sides share the reference rate, so one read covers the pair.
  const { changeFormatted: rateChange, isLoading: changeLoading } = useSwapTermRateChange(
    longRateMarketId,
    chainId,
    longRateMarket.swapTerm,
  );

  const term = formatValue("swapTerm", longRateMarket.swapTerm);
  const firstWord = getFirstWord(oracleDescription);
  const imagePath = firstWord ? MARKET_IMAGES[firstWord] : null;
  const expiry = new Date(Date.now() + Number(longRateMarket.swapTerm) * 1000);

  return (
    <div className="prediction-card card bg-base-100 shadow-lg border border-base-300">
      <div className="card-body p-5 sm:p-6">
        {/* Below lg the logo sits beside the title and the rate hugs them, so a card fits a phone screen. */}
        <div className="prediction-card__header mb-4 text-center max-lg:mb-3 max-lg:flex max-lg:flex-wrap max-lg:items-center max-lg:justify-center max-lg:gap-x-2">
          {imagePath && (
            <div className="flex justify-center mb-2 max-lg:mb-0">
              <div className="relative">
                <Image
                  src={imagePath}
                  alt={firstWord || ""}
                  width={32}
                  height={32}
                  className="rounded"
                  onError={e => {
                    e.currentTarget.style.display = "none";
                  }}
                />
                {/* Collateral token badge, tucked under the market logo's bottom-right corner. */}
                {tokenIconPath && (
                  <Image
                    src={tokenIconPath}
                    alt={tokenSymbol || ""}
                    width={16}
                    height={16}
                    className="absolute -bottom-1 -right-1 rounded-full ring-2 ring-base-100"
                  />
                )}
              </div>
            </div>
          )}
          <h3 className="text-lg font-bold text-center w-full max-lg:w-auto">
            {isLoadingDescription ? (
              <span className="loading loading-spinner loading-sm" />
            ) : (
              getFullDescription(oracleDescription)
            )}
          </h3>
          <div className="prediction-card__rate my-6 max-lg:mt-2 max-lg:mb-0 max-lg:w-full">
            {rateLoading ? (
              <span className="loading loading-spinner loading-sm" />
            ) : referenceRateFormatted ? (
              <div className="text-5xl font-bold text-base-content/70">{referenceRateFormatted}</div>
            ) : (
              <div className="text-5xl font-bold text-base-content/50">--</div>
            )}
          </div>
        </div>

        <div className="prediction-card__meta flex justify-between items-center text-sm text-base-content/70 mb-4">
          <div className="text-center">
            <div className="prediction-card__label text-xs uppercase tracking-wide mb-1">Duration</div>
            <div className="font-semibold">{term}</div>
          </div>
          <div className="text-center">
            <div className="prediction-card__label text-xs uppercase tracking-wide mb-1">Expiration</div>
            <div className="font-semibold">
              <span className="max-lg:hidden">{expiry.toLocaleString()}</span>
              <span className="lg:hidden [font-family:var(--font-dm-sans),sans-serif]">
                {formatShortExpiry(expiry)}
              </span>
            </div>
          </div>
        </div>

        <div className="prediction-card__change flex justify-between items-center mb-2">
          <h4 className="prediction-card__label text-sm font-semibold text-base-content/70 uppercase tracking-wide">
            {term} Rate Change
          </h4>
          {changeLoading ? (
            <span className="loading loading-spinner loading-sm" />
          ) : (
            <div className="text-lg font-mono text-base-content">{rateChange || "--"}</div>
          )}
        </div>

        <div className="prediction-card__yield mb-3">
          <div className="flex justify-center mb-2">
            <span className="text-xs text-base-content/50">
              How these are quoted
              <InfoTip position="below" width="w-72">
                Return on your collateral over the term if the variable rate holds, quoted at 1% of available liquidity.
                APR is that return annualised (simple, not compounded). Break-even is the average variable rate over the
                term at which the side neither gains nor loses, pool fee and protocol fee included.
              </InfoTip>
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <SideQuote label="Up ↑" term={term} quote={longQuote} tooltipAlign="start" />
            <SideQuote label="Down ↓" term={term} quote={shortQuote} tooltipAlign="end" />
          </div>
        </div>

        <div className="prediction-card__actions flex gap-2 mt-2">
          <button
            className="btn btn-success flex-1 flex-col h-auto py-3"
            onClick={() => onButtonClick("up", marketPair)}
            {...marketClickAttrs(
              marketLabel(tokenSymbol, longRateMarket.swapTerm, longRateMarket.rateType),
              surface,
              position,
            )}
          >
            <div className="text-sm font-semibold">
              Up <span aria-hidden="true">↑</span>
            </div>
          </button>
          <button
            className="btn btn-secondary flex-1 flex-col h-auto py-3"
            onClick={() => onButtonClick("down", marketPair)}
            {...marketClickAttrs(
              marketLabel(tokenSymbol, shortRateMarket.swapTerm, shortRateMarket.rateType),
              surface,
              position,
            )}
          >
            <div className="text-sm font-semibold">
              Down <span aria-hidden="true">↓</span>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
};

export default PredictionCard;
