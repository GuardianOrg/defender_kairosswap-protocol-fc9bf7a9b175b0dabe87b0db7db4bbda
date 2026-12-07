import React from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { MarketCardHeader, MarketCardRow } from "~~/components/MarketListCard";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import { buildMarketPairs, sortMarketPairsByTerm } from "~~/utils/buildMarketPairs";
import MARKET_IMAGES from "~~/utils/marketImgs";
import {
  MarketData,
  formatValue,
  useAllInFixedRate,
  useAllInFloatingRate,
  useAvailableLiquidity,
  useCurrentReferenceRate,
  useLeverageCalculation,
  useMaxReturn,
  useOracleDescription,
  usePayReceiveRates,
  useSwapRate,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

// Utility function to extract first word from oracle description (lowercase)
const getFirstWord = (description: string | null | undefined): string | null => {
  if (!description || description === "Loading..." || description === "Oracle") {
    return null;
  }
  return description.split(" ")[0]?.toLowerCase() || null;
};

// Utility function to get the full description text
const getFullDescription = (description: string | null | undefined): string => {
  if (!description || description === "Loading..." || description === "Oracle") {
    return description || "--";
  }
  return description;
};

// Note: usePayReceiveRates is now imported from utils/swapMarkets

// Shared hook to fetch all market data
const useMarketData = (market: MarketData, marketId: string) => {
  const { targetNetwork } = useTargetNetwork();

  const correspondingMarketId = market.correspondingMarketId;

  // Only fetch token symbol if we have a valid swap token address
  const shouldFetchSymbol = market.swapToken && market.swapToken !== "0x0000000000000000000000000000000000000000";
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(
    shouldFetchSymbol ? market.swapToken : undefined,
  );

  // Get oracle description
  const { description: oracleDescription, isLoading: descriptionLoading } = useOracleDescription(
    market.referenceRateOracle,
    targetNetwork?.id || 31337,
  );

  // Get Pay/Receive rates based on market type
  const {
    payRate,
    receiveRate,
    spreadRate,
    spreadValue,
    payLoading,
    receiveLoading,
    spreadLoading,
    shouldCalculateFixedRate,
  } = usePayReceiveRates(market, marketId);

  // Convention-agnostic current rate via Views (15min window for cumulative oracles).
  const { referenceRateWad, isLoading: rateLoading } = useCurrentReferenceRate(marketId);

  // Only calculate current swap rate after reference rate is loaded. Terminated markets can't be
  // quoted (Views.calculateSwapRate reverts once their oracles go stale) — skip the reads.
  const shouldCalculateSwapRateLegacy = !market.terminated && !rateLoading && referenceRateWad && correspondingMarketId;
  const {
    formattedRate: currentSwapRate,
    swapRate: currentSwapRateRaw,
    isLoading: swapRateLoading,
  } = useSwapRate(
    shouldCalculateSwapRateLegacy ? marketId : undefined,
    shouldCalculateSwapRateLegacy ? BigInt("1000000000000") : undefined, // 1,000,000.000,000 as notional amount
  );

  const { availableLiquidity } = useAvailableLiquidity(
    marketId,
    rateLoading ? undefined : referenceRateWad,
    market.swapTerm,
    market.leverageMultiplier,
  );

  const dynamicTradeSize = availableLiquidity ? (availableLiquidity * 2n) / 100n : 0n; // 1% in USDC decimals

  const shouldCalculateLeverage = !market.terminated && dynamicTradeSize && dynamicTradeSize > 0n;

  // Calculate leverage independently (only needs marketId)
  const {
    leverage,
    isLoading: leverageLoading,
    error: leverageError,
  } = useLeverageCalculation(
    marketId,
    shouldCalculateLeverage ? dynamicTradeSize : undefined,
    targetNetwork?.id || 31337,
    correspondingMarketId, // Only pass when loaded
  );

  // Only calculate max return after current swap rate is loaded
  const shouldCalculateMaxReturn = !swapRateLoading && currentSwapRateRaw;
  const {
    maxReturnValue,
    isLoading: maxReturnLoading,
    error: maxReturnError,
  } = useMaxReturn(shouldCalculateMaxReturn ? marketId : undefined, market, currentSwapRateRaw as bigint | undefined);

  // Get corresponding market liquidity to calculate ratio
  const { availableLiquidity: correspondingLiquidity } = useAvailableLiquidity(
    correspondingMarketId,
    referenceRateWad,
    market.swapTerm,
    market.leverageMultiplier,
  );

  // Calculate liquidity ratio (this market / total)
  const liquidityRatio =
    availableLiquidity && correspondingLiquidity
      ? (Number(availableLiquidity) / (Number(availableLiquidity) + Number(correspondingLiquidity))) * 100
      : null;
  const liquidityRatioFormatted = liquidityRatio !== null ? `${liquidityRatio.toFixed(1)}%` : null;

  // Removed APR (sec-compounded) to restore original table layout

  return {
    // Token data
    tokenSymbol,
    symbolLoading,

    // Oracle data
    oracleDescription,
    descriptionLoading,

    // Rate data
    referenceRateWad,
    rateLoading,
    currentSwapRate,
    swapRateLoading,

    // Pay/Receive rates
    payRate,
    receiveRate,
    spreadRate,
    spreadValue,
    payLoading,
    receiveLoading,
    spreadLoading,

    // Calculated data
    leverage,
    leverageLoading,
    leverageError,
    liquidityRatio,
    liquidityRatioFormatted,
    maxReturnValue,
    maxReturnLoading,
    maxReturnError,
    availableLiquidity,

    // Control flags
    shouldCalculateFixedRate,
    shouldCalculateMaxReturn,
  };
};

type ShowSide = "all" | "fixed" | "variable";

// Paired Rows Component — TWO rows per (BUY_FIXED, BUY_FLOATING) market pair.
// Market / Token / Term span both rows via rowSpan so the pair reads as one unit,
// while each side's pay/receive sit on its own row for clarity. The parent wraps
// each pair in its own <tbody> so we can apply a thicker border between pairs.
// `showSide` controls which sides render — used by the Rate Direction filter.
// `firstPosition` is the list position (Market Clicked) of the pair's first visible row.
const MarketPairRows: React.FC<{
  fixedMarket: MarketData;
  fixedMarketId: string;
  floatingMarket: MarketData;
  floatingMarketId: string;
  showSide: ShowSide;
  firstPosition: number;
}> = React.memo(function MarketPairRows({
  fixedMarket,
  fixedMarketId,
  floatingMarket,
  floatingMarketId,
  showSide,
  firstPosition,
}) {
  const router = useRouter();
  const marketUrl = useMarketHref();
  // Long-side (BUY_FIXED) data drives the shared columns (oracle, token, term).
  const data = useMarketData(fixedMarket, fixedMarketId);
  const {
    tokenSymbol,
    symbolLoading,
    oracleDescription,
    descriptionLoading,
    availableLiquidity: fixedLiquidity,
  } = data;

  // Liquidity on the floating side — only used to size the util-fee sample
  // notional below; not rendered as its own column.
  const { availableLiquidity: floatingLiquidity } = useAvailableLiquidity(
    floatingMarketId,
    data.referenceRateWad,
    floatingMarket.swapTerm,
    floatingMarket.leverageMultiplier,
  );

  // 2% sample notional on each side for util-fee curve evaluation.
  const fixedSampleSize = fixedLiquidity ? (fixedLiquidity * 2n) / 100n : 0n;
  const floatingSampleSize = floatingLiquidity ? (floatingLiquidity * 2n) / 100n : 0n;
  const allInFixed = useAllInFixedRate(fixedMarket, floatingMarketId, fixedSampleSize);
  const allInFloating = useAllInFloatingRate(floatingMarket, floatingMarketId, floatingSampleSize);

  // Per-row pool fee = utilFee + riskPremium (the LP markup above the underlying).
  // Approximate (~) because utilFee depends on trade size; we sample at 2% of liquidity.
  const formatFee = (wad: bigint) => {
    const pct = Number(wad) / 1e16;
    return `~${pct.toFixed(2)}%`;
  };
  const fixedFee = formatFee(allInFixed.utilFeeWad + (allInFixed.riskPremiumWad ?? 0n));
  const floatingFee = formatFee(allInFloating.utilFeeWad + (allInFloating.riskPremiumWad ?? 0n));

  // Each market gets its own row with full Market/Token/Term cells. Pairs are
  // grouped via the parent's per-pair <tbody> with a thicker bottom border.
  const marketCell = (
    <td className="align-middle">
      {descriptionLoading ? (
        <span className="loading loading-spinner loading-xs"></span>
      ) : oracleDescription ? (
        <div className="flex items-center gap-2">
          {(() => {
            const firstWord = getFirstWord(oracleDescription);
            const fullDescription = getFullDescription(oracleDescription);
            const imagePath = firstWord ? MARKET_IMAGES[firstWord] : null;
            return (
              <>
                {imagePath && (
                  <Image
                    src={imagePath}
                    alt={firstWord || ""}
                    width={24}
                    height={24}
                    className="rounded"
                    onError={e => {
                      e.currentTarget.style.display = "none";
                    }}
                  />
                )}
                <span className="text-sm font-bold">{fullDescription}</span>
              </>
            );
          })()}
        </div>
      ) : (
        <span className="text-sm font-bold">--</span>
      )}
    </td>
  );

  // Collateral cell mirrors the Market cell above: mapped icon to the left of the
  // label, and no icon at all when the symbol has no TOKEN_IMAGES entry (the
  // monogram fallback used on the market detail page is only styled under the
  // aurora theme, so it would render as a bare letter on blueprint).
  const tokenIconPath = tokenSymbol ? TOKEN_IMAGES[tokenSymbol.toLowerCase()] : null;

  const tokenCell = (
    <td className="align-middle">
      {symbolLoading ? (
        <span className="loading loading-spinner loading-xs"></span>
      ) : (
        <div className="flex items-center gap-2">
          {tokenIconPath && (
            <Image
              src={tokenIconPath}
              alt={tokenSymbol || ""}
              width={24}
              height={24}
              className="rounded-full"
              onError={e => {
                e.currentTarget.style.display = "none";
              }}
            />
          )}
          <span className="text-sm">{tokenSymbol ?? "--"}</span>
        </div>
      )}
    </td>
  );

  const termCell = <td className="align-middle text-sm">{formatValue("swapTerm", fixedMarket.swapTerm)}</td>;

  const showFixed = showSide === "all" || showSide === "fixed";
  const showVariable = showSide === "all" || showSide === "variable";
  // Pair separator (thick bottom border) goes on the last visible row of the pair.
  const pairSeparator = "[&_td]:!border-b-2 [&_td]:!border-base-content/50";
  const lightSeparator = "!border-b !border-base-300/30";

  return (
    <>
      {showFixed && (
        // Row 1 — BUY_FIXED side
        <tr
          className={`row-link cursor-pointer ${showVariable ? lightSeparator : pairSeparator}`}
          onClick={() => router.push(marketUrl(fixedMarketId))}
          {...marketClickAttrs(
            marketLabel(tokenSymbol, fixedMarket.swapTerm, fixedMarket.rateType),
            "markets_table",
            firstPosition,
          )}
        >
          {marketCell}
          {tokenCell}
          {termCell}
          <td>
            <span className="dir-badge dir-badge--mint">Fixed</span>
          </td>
          <td className="cell-num">
            <span className="font-bold">{allInFixed.isLoading ? "..." : (allInFixed.allInFormatted ?? "--")}</span>
          </td>
          <td className="cell-num text-sm">
            {allInFloating.isLoading ? (
              <span className="loading loading-spinner loading-xs"></span>
            ) : allInFloating.referenceRateFormatted ? (
              <span title="Realized floating rate over the term. This number moves with the underlying.">
                {allInFloating.referenceRateFormatted}
                <sup className="text-base-content/50">*</sup>
              </span>
            ) : (
              "--"
            )}
          </td>
          <td className="cell-num text-sm">
            <span title="LP markup above the underlying (utilization fee + risk premium). Locked at entry. Approximate because util fee depends on trade size.">
              {fixedFee}
            </span>
          </td>
        </tr>
      )}

      {showVariable && (
        // Row 2 — BUY_FLOATING side. Always carries the pair separator since it's
        // the last visible row when both sides render.
        <tr
          className={`row-link cursor-pointer ${pairSeparator}`}
          onClick={() => router.push(marketUrl(floatingMarketId))}
          {...marketClickAttrs(
            marketLabel(tokenSymbol, floatingMarket.swapTerm, floatingMarket.rateType),
            "markets_table",
            showFixed ? firstPosition + 1 : firstPosition,
          )}
        >
          {marketCell}
          {tokenCell}
          {termCell}
          <td>
            <span className="dir-badge dir-badge--blue">Variable</span>
          </td>
          <td className="cell-num">
            <span className="font-bold">
              {allInFloating.isLoading ? (
                "..."
              ) : allInFloating.referenceRateFormatted ? (
                <>
                  {allInFloating.referenceRateFormatted}
                  <sup className="text-base-content/50">*</sup>
                </>
              ) : (
                "--"
              )}
            </span>
          </td>
          <td className="cell-num text-sm">
            {allInFloating.netFixedLoading ? (
              <span className="loading loading-spinner loading-xs"></span>
            ) : allInFloating.netFixedFormatted ? (
              <span title="Locked at entry, net of the pool fee. You profit while the variable rate averages below this over the term.">
                {allInFloating.netFixedFormatted}
              </span>
            ) : (
              "--"
            )}
          </td>
          <td className="cell-num text-sm">
            <span title="LP markup above the underlying (utilization fee + risk premium). Locked at entry. Approximate because util fee depends on trade size.">
              {floatingFee}
            </span>
          </td>
        </tr>
      )}
    </>
  );
});

// Markets Table Component
const MarketsTable: React.FC<{
  markets: MarketData[];
  marketIds: string[];
  showSide?: ShowSide;
}> = ({ markets, marketIds, showSide = "all" }) => {
  const [currentPage, setCurrentPage] = React.useState(1);
  const pairsPerPage = 10;

  // Guard against empty markets
  if (!markets || markets.length === 0) {
    return (
      <div className="text-center py-12">
        <div className="text-xl font-semibold mb-2">No Markets Available</div>
        <p className="text-base-content/70">No market data is currently available.</p>
      </div>
    );
  }

  // Pair markets so each row is a (BUY_FIXED, BUY_FLOATING) unit, shortest term first.
  const pairs = sortMarketPairsByTerm(buildMarketPairs(markets, marketIds));

  // Calculate pagination over pairs (was previously over markets).
  const totalPages = Math.ceil(pairs.length / pairsPerPage);
  const startIndex = (currentPage - 1) * pairsPerPage;
  const endIndex = startIndex + pairsPerPage;
  const currentPairs = pairs.slice(startIndex, endIndex);
  // Market Clicked positions count every visible row (each side of a pair is its own slot).
  const rowsPerPair = showSide === "all" ? 2 : 1;
  const firstPositionOf = (pairIndex: number) => (startIndex + pairIndex) * rowsPerPair + 1;

  const handlePageChange = (page: number) => {
    setCurrentPage(page);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  return (
    <>
      {/* Desktop Table View */}
      <div className="hidden lg:block">
        <div className="card table-card">
          <div className="card-body p-0">
            <div className="overflow-x-auto">
              <table className="table table-readable w-full">
                <thead>
                  <tr>
                    <th>Market</th>
                    <th>Collateral</th>
                    <th>Term</th>
                    <th>Position</th>
                    <th className="cell-num">Pay</th>
                    <th className="cell-num">Receive</th>
                    <th className="cell-num">Pool Fee</th>
                  </tr>
                </thead>
                {/* One <tbody> per pair so we can put a thicker bottom border between pairs.
              The two rows inside (FIXED + VARIABLE) read as a single pair-unit visually
              thanks to shared Market/Token/Term cells via rowSpan. */}
                {currentPairs.map((pair, i) => (
                  <tbody key={`${pair.longRateMarketId}-${pair.shortRateMarketId}`}>
                    <MarketPairRows
                      fixedMarket={pair.longRateMarket}
                      fixedMarketId={pair.longRateMarketId}
                      floatingMarket={pair.shortRateMarket}
                      floatingMarketId={pair.shortRateMarketId}
                      showSide={showSide}
                      firstPosition={firstPositionOf(i)}
                    />
                  </tbody>
                ))}
              </table>
            </div>
          </div>
        </div>
        <p className="text-xs text-base-content/50 mt-2">
          <sup className="text-base-content/50">*</sup> Current floating rate. The rate used for settlement is an
          approximation of the time-weighted average rate during the swap term.
        </p>

        {/* Pagination Controls - Desktop */}
        {totalPages > 1 && (
          <div className="flex justify-center items-center mt-6">
            <div className="pager">
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => handlePageChange(currentPage - 1)}
                disabled={currentPage === 1}
              >
                Prev
              </button>
              {Array.from({ length: totalPages }, (_, i) => i + 1).map(page => (
                <button
                  key={page}
                  className={`btn btn-sm ${page === currentPage ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => handlePageChange(page)}
                >
                  {page}
                </button>
              ))}
              <button
                className="btn btn-ghost btn-sm"
                onClick={() => handlePageChange(currentPage + 1)}
                disabled={currentPage === totalPages}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Mobile Card View — one card per market pair */}
      <div className="lg:hidden">
        {/* Tablets: two columns, so a card never stretches the full 700pt+ width. */}
        <div className="flex flex-col gap-3 md:max-lg:grid md:max-lg:grid-cols-2 md:max-lg:gap-4">
          {currentPairs.map((pair, i) => (
            <MarketPairCard
              key={`${pair.longRateMarketId}-${pair.shortRateMarketId}`}
              fixedMarket={pair.longRateMarket}
              fixedMarketId={pair.longRateMarketId}
              floatingMarket={pair.shortRateMarket}
              floatingMarketId={pair.shortRateMarketId}
              showSide={showSide}
              firstPosition={firstPositionOf(i)}
            />
          ))}
        </div>
        {currentPairs.length > 0 && (
          <p className="text-xs text-base-content/50 mt-2">
            <sup className="text-base-content/50">*</sup> Current floating rate. The rate used for settlement is an
            approximation of the time-weighted average rate during the swap term.
          </p>
        )}

        {/* Pagination Controls - Mobile */}
        {totalPages > 1 && (
          <div className="flex justify-center items-center mt-6">
            <div className="pager">
              <button
                className="btn btn-ghost btn-sm min-h-11!"
                onClick={() => handlePageChange(currentPage - 1)}
                disabled={currentPage === 1}
              >
                Prev
              </button>
              {Array.from({ length: totalPages }, (_, i) => i + 1).map(page => (
                <button
                  key={page}
                  className={`btn btn-sm min-h-11! min-w-11 ${page === currentPage ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => handlePageChange(page)}
                >
                  {page}
                </button>
              ))}
              <button
                className="btn btn-ghost btn-sm min-h-11!"
                onClick={() => handlePageChange(currentPage + 1)}
                disabled={currentPage === totalPages}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
};

// Mobile Card — one card per (BUY_FIXED, BUY_FLOATING) pair. Header leads with collateral and term
// (what tells markets apart) over the oracle as a one-line subtitle; each side is a tappable row whose
// headline is the rate it locks in (Fixed pays fixed, Variable receives fixed), with the other leg and
// the pool fee on the detail line.
const MarketPairCard: React.FC<{
  fixedMarket: MarketData;
  fixedMarketId: string;
  floatingMarket: MarketData;
  floatingMarketId: string;
  showSide: ShowSide;
  firstPosition: number;
}> = React.memo(function MarketPairCard({
  fixedMarket,
  fixedMarketId,
  floatingMarket,
  floatingMarketId,
  showSide,
  firstPosition,
}) {
  const marketUrl = useMarketHref();
  const data = useMarketData(fixedMarket, fixedMarketId);
  const { tokenSymbol, oracleDescription, descriptionLoading, availableLiquidity: fixedLiquidity } = data;

  const { availableLiquidity: floatingLiquidity } = useAvailableLiquidity(
    floatingMarketId,
    data.referenceRateWad,
    floatingMarket.swapTerm,
    floatingMarket.leverageMultiplier,
  );

  const fixedSampleSize = fixedLiquidity ? (fixedLiquidity * 2n) / 100n : 0n;
  const floatingSampleSize = floatingLiquidity ? (floatingLiquidity * 2n) / 100n : 0n;
  const allInFixed = useAllInFixedRate(fixedMarket, floatingMarketId, fixedSampleSize);
  const allInFloating = useAllInFloatingRate(floatingMarket, floatingMarketId, floatingSampleSize);

  const formatFee = (wad: bigint) => `~${(Number(wad) / 1e16).toFixed(2)}%`;
  const fixedFee = formatFee(allInFixed.utilFeeWad + (allInFixed.riskPremiumWad ?? 0n));
  const floatingFee = formatFee(allInFloating.utilFeeWad + (allInFloating.riskPremiumWad ?? 0n));

  const term = formatValue("swapTerm", fixedMarket.swapTerm);
  const srContext = `${tokenSymbol ?? "--"} ${term}`;
  const showFixed = showSide === "all" || showSide === "fixed";
  const floatingRate = allInFloating.referenceRateFormatted ? (
    <>
      {allInFloating.referenceRateFormatted}
      <sup className="text-base-content/50">*</sup>
    </>
  ) : (
    "--"
  );

  return (
    <div className="card overflow-hidden">
      <MarketCardHeader
        oracleDescription={oracleDescription}
        descriptionLoading={descriptionLoading}
        tokenSymbol={tokenSymbol}
        term={term}
      />

      {showFixed && (
        <MarketCardRow
          href={marketUrl(fixedMarketId)}
          marketAttrs={marketClickAttrs(
            marketLabel(tokenSymbol, fixedMarket.swapTerm, fixedMarket.rateType),
            "markets_cards",
            firstPosition,
          )}
          srContext={srContext}
          badge={<span className="dir-badge dir-badge--mint">Fixed</span>}
          details={[<React.Fragment key="receive">Receive {floatingRate}</React.Fragment>, `Fee ${fixedFee}`]}
          metricLabel="Pay"
          metric={allInFixed.isLoading ? "..." : (allInFixed.allInFormatted ?? "--")}
        />
      )}

      {(showSide === "all" || showSide === "variable") && (
        <MarketCardRow
          href={marketUrl(floatingMarketId)}
          marketAttrs={marketClickAttrs(
            marketLabel(tokenSymbol, floatingMarket.swapTerm, floatingMarket.rateType),
            "markets_cards",
            showFixed ? firstPosition + 1 : firstPosition,
          )}
          srContext={srContext}
          badge={<span className="dir-badge dir-badge--blue">Variable</span>}
          details={[
            <React.Fragment key="pay">Pay {allInFloating.isLoading ? "..." : floatingRate}</React.Fragment>,
            `Fee ${floatingFee}`,
          ]}
          metricLabel="Receive"
          metricTitle="Locked at entry, net of the pool fee. You profit while the variable rate averages below this over the term."
          metric={allInFloating.netFixedLoading ? "..." : (allInFloating.netFixedFormatted ?? "--")}
        />
      )}
    </div>
  );
});

export default MarketsTable;
