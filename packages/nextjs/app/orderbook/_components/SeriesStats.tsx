import Image from "next/image";
import { ScheduledBook } from "./useOrderBook";
import { InfoTip } from "~~/components/InfoTip";
import { currentThemeName } from "~~/styles/theme";
import MARKET_IMAGES from "~~/utils/marketImgs";
import {
  DAY,
  HOUR,
  formatCompactUsdc,
  formatDuration,
  formatLocal,
  formatLocalTime,
  formatRate,
} from "~~/utils/rateOrderBook";
import { useTokenSymbol } from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

/** The series header above the book, in the market page's header-widget style. */
export const SeriesStats = ({ data }: { data: ScheduledBook }) => {
  const { series, index, expiry, now, math, profile } = data;
  const open = !!series && series.openedAt !== 0n;
  const opened = open ? Number(series.openedAt) : undefined;
  // Measured on the book's own clock: a funding series accrues from the hour it opened in.
  const elapsed = opened !== undefined && math ? math.clock(now) - math.clock(opened) : 0;
  const realized =
    math && index !== undefined && elapsed > 0 ? math.annualRate(series!.indexOpen, index, BigInt(elapsed)) : undefined;
  const cutoffMinutes = data.cutoff !== undefined ? Math.round(data.cutoff / 60) : 15;
  // Positions are counted once: every one has a counterparty, so the positive side is the whole of it.
  const openInterest = open && index !== undefined && math ? math.notionalOf(series.indexUnitsPos, index) : undefined;

  const { symbol } = useTokenSymbol(data.collateralToken);
  const protocol = profile.protocol;
  const protocolImage = MARKET_IMAGES[protocol];
  const tokenImage = symbol ? TOKEN_IMAGES[symbol.toLowerCase()] : undefined;
  const unit = symbol ?? "USDC";

  return (
    <div
      className={`market-header-widget market-header-widget--${currentThemeName} card`}
      style={{ overflow: "visible" }}
    >
      <div className="card-body">
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-3 min-w-0">
            {protocolImage && (
              <Image src={protocolImage} alt={protocol ?? ""} width={32} height={32} className="rounded shrink-0" />
            )}
            <div className="min-w-0">
              <h2 className="market-header-widget__title break-words lg:truncate">{profile.title}</h2>
              <p className="m-0 text-sm text-base-content/60">Series ending {formatLocal(expiry)}</p>
            </div>
          </div>

          <div className="market-metrics">
            <div className="market-metric market-metric--pay">
              <div className="market-metric__value">{expiry > now ? formatDuration(expiry - now) : "Ended"}</div>
              <div className="market-metric__label">
                Time Remaining
                <InfoTip width="w-64">
                  {opened !== undefined ? `Opened ${formatLocal(opened)}. ` : ""}Every trade settles at{" "}
                  {formatLocalTime(expiry)}; trading closes {cutoffMinutes} minutes before.
                </InfoTip>
              </div>
            </div>
            <div className="market-metric">
              <div className="market-metric__value">
                {data.seriesLength !== undefined ? formatTerm(data.seriesLength) : "—"}
              </div>
              <div className="market-metric__label">
                Term
                <InfoTip width="w-64">
                  How long a series runs from opening to settlement. A trade runs from when it fills until the end of
                  the series.
                </InfoTip>
              </div>
            </div>
            <div className="market-metric">
              <div className="market-metric__value">{realized !== undefined ? formatRate(realized, 2) : "—"}</div>
              <div className="market-metric__label">
                Realized APY
                <InfoTip width="w-64">
                  The average of {profile.rate} since this series opened, annualized. Trades settle on this average at
                  the end, held inside the settlement band.
                  {open ? ` Prior 24h: ${formatRate(series.bandCentre, 2)}.` : ""}
                </InfoTip>
              </div>
            </div>
            <div className="market-metric">
              <div className="market-metric__value">
                {openInterest !== undefined ? formatCompactUsdc(openInterest) : "—"}
              </div>
              <div className="market-metric__label">
                Open Interest
                <InfoTip width="w-64">
                  Notional of open positions in this series, counted once: every position has a counterparty.
                </InfoTip>
              </div>
            </div>
            <div className="market-metric">
              <div className="market-metric__value">{formatCompactUsdc(data.askLiquidity + data.bidLiquidity)}</div>
              <div className="market-metric__label">
                Resting Liquidity
                <InfoTip width="w-64">
                  Notional in live orders on the book, everyone&apos;s included: {formatCompactUsdc(data.askLiquidity)}{" "}
                  in offers (receiving fixed) and {formatCompactUsdc(data.bidLiquidity)} in bids (paying fixed).
                </InfoTip>
              </div>
            </div>
            <div className="market-metric market-metric--token">
              <div className="market-metric__value flex items-center gap-2">
                {tokenImage && <Image src={tokenImage} alt={unit} width={22} height={22} className="rounded-full" />}
                {unit}
              </div>
              <div className="market-metric__label">Collateral</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

/** "7 days" for a term of whole days past one, "24 hours", or "90 minutes" for one under an hour or not in whole hours. */
const formatTerm = (seconds: number) =>
  seconds > DAY && seconds % DAY === 0
    ? `${seconds / DAY} days`
    : seconds % HOUR === 0
      ? `${seconds / HOUR} hour${seconds === HOUR ? "" : "s"}`
      : `${Math.round(seconds / 60)} minutes`;
