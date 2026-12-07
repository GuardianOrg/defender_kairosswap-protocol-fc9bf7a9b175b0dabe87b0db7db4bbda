import React from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { InfoTip } from "./InfoTip";
import { MarketCardHeader, MarketCardRow } from "~~/components/MarketListCard";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { supplyApyFrom, useAllMarketSupplyApy } from "~~/hooks/useIndexer";
import { usePoolUtilization } from "~~/hooks/usePoolUtilization";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import { buildMarketPairs, sortMarketPairsByTerm } from "~~/utils/buildMarketPairs";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { indexerChainName } from "~~/utils/scaffold-eth";
import {
  MarketData,
  formatValue,
  useAllInFixedRate,
  useAllInFloatingRate,
  useAvailableLiquidity,
  useCurrentReferenceRate,
  useOracleDescription,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

const getFirstWord = (description: string | null | undefined): string | null => {
  if (!description || description === "Loading..." || description === "Oracle") return null;
  return description.split(" ")[0]?.toLowerCase() || null;
};

const getFullDescription = (description: string | null | undefined): string => {
  if (!description || description === "Loading..." || description === "Oracle") return description || "--";
  return description;
};

const formatFee = (wad: bigint) => `~${(Number(wad) / 1e16).toFixed(2)}%`;

type ShowSide = "all" | "fixed" | "variable";

/** One market's spot supply APY, ready to render. */
type ApyCell = { apy: number | null; apyFormatted: string | null; isLoading: boolean };

/**
 * Annualized fee income (from the chain-wide map) over this pool's live collateral.
 * An absent market has no live swaps, so it has no rate to quote — an em dash, not 0%.
 */
const apyCellFor = (
  incomeByMarket: Map<string, bigint>,
  marketId: string,
  totalCollateral: bigint | undefined,
  isLoading: boolean,
): ApyCell => ({
  ...supplyApyFrom(incomeByMarket.get(marketId.toLowerCase()) ?? null, totalCollateral),
  isLoading,
});

const EarnPairRows: React.FC<{
  fixedMarket: MarketData;
  fixedMarketId: string;
  floatingMarket: MarketData;
  floatingMarketId: string;
  showSide: ShowSide;
  incomeByMarket: Map<string, bigint>;
  apyLoading: boolean;
  /** List position (Market Clicked) of the pair's first visible row. */
  firstPosition: number;
}> = React.memo(function EarnPairRows({
  fixedMarket,
  fixedMarketId,
  floatingMarket,
  floatingMarketId,
  showSide,
  incomeByMarket,
  apyLoading,
  firstPosition,
}) {
  const router = useRouter();
  const { targetNetwork } = useTargetNetwork();
  const marketUrl = useMarketHref();

  const shouldFetchSymbol =
    fixedMarket.swapToken && fixedMarket.swapToken !== "0x0000000000000000000000000000000000000000";
  const { symbol: tokenSymbol, isLoading: symbolLoading } = useTokenSymbol(
    shouldFetchSymbol ? fixedMarket.swapToken : undefined,
  );
  const { description: oracleDescription, isLoading: descriptionLoading } = useOracleDescription(
    fixedMarket.referenceRateOracle,
    targetNetwork?.id || 31337,
  );

  const { referenceRateWad, isLoading: rateLoading } = useCurrentReferenceRate(fixedMarketId);

  const { availableLiquidity: fixedLiquidity } = useAvailableLiquidity(
    fixedMarketId,
    rateLoading ? undefined : referenceRateWad,
    fixedMarket.swapTerm,
    fixedMarket.leverageMultiplier,
  );
  const { availableLiquidity: floatingLiquidity } = useAvailableLiquidity(
    floatingMarketId,
    referenceRateWad,
    floatingMarket.swapTerm,
    floatingMarket.leverageMultiplier,
  );

  const fixedSampleSize = fixedLiquidity ? (fixedLiquidity * 2n) / 100n : 0n;
  const floatingSampleSize = floatingLiquidity ? (floatingLiquidity * 2n) / 100n : 0n;

  const allInFixed = useAllInFixedRate(fixedMarket, floatingMarketId, fixedSampleSize);
  const allInFloating = useAllInFloatingRate(floatingMarket, floatingMarketId, floatingSampleSize);

  const fixedFee = formatFee(allInFixed.utilFeeWad + (allInFixed.riskPremiumWad ?? 0n));
  const floatingFee = formatFee(allInFloating.utilFeeWad + (allInFloating.riskPremiumWad ?? 0n));

  const { utilizationFormatted: fixedUtil, totalCollateral: fixedCollateral } = usePoolUtilization(fixedMarketId);
  const { utilizationFormatted: floatingUtil, totalCollateral: floatingCollateral } =
    usePoolUtilization(floatingMarketId);

  const fixedApy = apyCellFor(incomeByMarket, fixedMarketId, fixedCollateral, apyLoading);
  const floatingApy = apyCellFor(incomeByMarket, floatingMarketId, floatingCollateral, apyLoading);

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

  // Collateral cell mirrors MarketsTable: mapped icon to the left of the symbol,
  // and no icon at all when the symbol has no TOKEN_IMAGES entry.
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

  const renderApyCell = (apy: ApyCell) => {
    if (apy.isLoading) {
      return (
        <td className="cell-num text-sm">
          <span className="loading loading-spinner loading-xs"></span>
        </td>
      );
    }
    if (apy.apy === null) {
      return (
        <td className="cell-num text-sm">
          <span className="text-base-content/40" title="No live swaps in this pool — nothing is accruing to LPs.">
            —
          </span>
        </td>
      );
    }
    // cell-num like the loading and dash branches above, and like every other numeric column:
    // without it this cell alone jumped from right- to left-aligned the moment the number landed.
    // It also supplies the table's Space Mono and tabular-nums, so a column of percentages lines up
    // its digits — which is the whole point of a numeric column. Fee yield is never negative, so
    // there is no error tone to pick.
    return (
      <td className="cell-num text-sm text-success">
        <span title="Annualized fee income from this pool's live swaps, over its total collateral.">
          {apy.apyFormatted}
        </span>
      </td>
    );
  };

  const showFixed = showSide === "all" || showSide === "fixed";
  const showVariable = showSide === "all" || showSide === "variable";
  // Pair separator goes on the last visible row of the pair.
  const pairSeparator = "[&_td]:!border-b-2 [&_td]:!border-base-content/50";
  const lightSeparator = "!border-b !border-base-300/30";

  return (
    <>
      {showFixed && (
        // LP receives fixed, pays floating: profits when rates fall (short rates)
        <tr
          className={`row-link cursor-pointer ${showVariable ? lightSeparator : pairSeparator}`}
          onClick={() => router.push(marketUrl(fixedMarketId, "earn"))}
          {...marketClickAttrs(
            marketLabel(tokenSymbol, fixedMarket.swapTerm, fixedMarket.rateType),
            "earn_table",
            firstPosition,
          )}
        >
          {marketCell}
          {tokenCell}
          {termCell}
          <td>
            <span className="dir-badge dir-badge--blue" title="LP profits when rates fall">
              Short ↓
            </span>
          </td>
          <td className="cell-num text-sm">
            {fixedUtil ?? <span className="loading loading-spinner loading-xs"></span>}
          </td>
          {renderApyCell(fixedApy)}
          <td className="cell-num text-sm">
            <span title="LP markup above the underlying (utilization fee + risk premium). Approximate because util fee depends on trade size.">
              {fixedFee}
            </span>
          </td>
        </tr>
      )}

      {showVariable && (
        // LP receives floating, pays fixed: profits when rates rise (long rates)
        <tr
          className={`row-link cursor-pointer ${pairSeparator}`}
          onClick={() => router.push(marketUrl(floatingMarketId, "earn"))}
          {...marketClickAttrs(
            marketLabel(tokenSymbol, floatingMarket.swapTerm, floatingMarket.rateType),
            "earn_table",
            showFixed ? firstPosition + 1 : firstPosition,
          )}
        >
          {marketCell}
          {tokenCell}
          {termCell}
          <td>
            <span className="dir-badge dir-badge--mint" title="LP profits when rates rise">
              Long ↑
            </span>
          </td>
          <td className="cell-num text-sm">
            {floatingUtil ?? <span className="loading loading-spinner loading-xs"></span>}
          </td>
          {renderApyCell(floatingApy)}
          <td className="cell-num text-sm">
            <span title="LP markup above the underlying (utilization fee + risk premium). Approximate because util fee depends on trade size.">
              {floatingFee}
            </span>
          </td>
        </tr>
      )}
    </>
  );
});

const EarnPairCard: React.FC<{
  fixedMarket: MarketData;
  fixedMarketId: string;
  floatingMarket: MarketData;
  floatingMarketId: string;
  showSide: ShowSide;
  incomeByMarket: Map<string, bigint>;
  apyLoading: boolean;
  firstPosition: number;
}> = React.memo(function EarnPairCard({
  fixedMarket,
  fixedMarketId,
  floatingMarket,
  floatingMarketId,
  showSide,
  incomeByMarket,
  apyLoading,
  firstPosition,
}) {
  const { targetNetwork } = useTargetNetwork();
  const marketUrl = useMarketHref();

  const shouldFetchSymbol =
    fixedMarket.swapToken && fixedMarket.swapToken !== "0x0000000000000000000000000000000000000000";
  const { symbol: tokenSymbol } = useTokenSymbol(shouldFetchSymbol ? fixedMarket.swapToken : undefined);
  const { description: oracleDescription, isLoading: descriptionLoading } = useOracleDescription(
    fixedMarket.referenceRateOracle,
    targetNetwork?.id || 31337,
  );

  const { referenceRateWad, isLoading: rateLoading } = useCurrentReferenceRate(fixedMarketId);
  const { availableLiquidity: fixedLiquidity } = useAvailableLiquidity(
    fixedMarketId,
    rateLoading ? undefined : referenceRateWad,
    fixedMarket.swapTerm,
    fixedMarket.leverageMultiplier,
  );
  const { availableLiquidity: floatingLiquidity } = useAvailableLiquidity(
    floatingMarketId,
    referenceRateWad,
    floatingMarket.swapTerm,
    floatingMarket.leverageMultiplier,
  );

  const fixedSampleSize = fixedLiquidity ? (fixedLiquidity * 2n) / 100n : 0n;
  const floatingSampleSize = floatingLiquidity ? (floatingLiquidity * 2n) / 100n : 0n;

  const allInFixed = useAllInFixedRate(fixedMarket, floatingMarketId, fixedSampleSize);
  const allInFloating = useAllInFloatingRate(floatingMarket, floatingMarketId, floatingSampleSize);

  const fixedFee = formatFee(allInFixed.utilFeeWad + (allInFixed.riskPremiumWad ?? 0n));
  const floatingFee = formatFee(allInFloating.utilFeeWad + (allInFloating.riskPremiumWad ?? 0n));

  const { utilizationFormatted: fixedUtil, totalCollateral: fixedCollateral } = usePoolUtilization(fixedMarketId);
  const { utilizationFormatted: floatingUtil, totalCollateral: floatingCollateral } =
    usePoolUtilization(floatingMarketId);

  const fixedApy = apyCellFor(incomeByMarket, fixedMarketId, fixedCollateral, apyLoading);
  const floatingApy = apyCellFor(incomeByMarket, floatingMarketId, floatingCollateral, apyLoading);

  const term = formatValue("swapTerm", fixedMarket.swapTerm);

  const renderApyCellMobile = (apy: ApyCell) => {
    if (apy.isLoading) return <span className="loading loading-spinner loading-xs"></span>;
    if (apy.apy === null) {
      return (
        <span className="text-base-content/40" title="No live swaps in this pool">
          —
        </span>
      );
    }
    return <span className="text-success">{apy.apyFormatted}</span>;
  };

  // One tappable row per side, inset in the pair's card like an iOS grouped list: direction over
  // utilization and pool fee on the left, the side's APY as the headline number on the right.
  const renderSide = (
    direction: "short" | "long",
    util: string | null,
    fee: string,
    marketId: string,
    apy: ApyCell,
    market: MarketData,
    position: number,
  ) => (
    <MarketCardRow
      href={marketUrl(marketId, "earn")}
      marketAttrs={marketClickAttrs(marketLabel(tokenSymbol, market.swapTerm, market.rateType), "earn_cards", position)}
      srContext={`${tokenSymbol ?? "--"} ${term}`}
      badge={
        <span
          className={`dir-badge ${direction === "short" ? "dir-badge--blue" : "dir-badge--mint"}`}
          title={direction === "short" ? "LP profits when rates fall" : "LP profits when rates rise"}
        >
          {direction === "short" ? "Short ↓" : "Long ↑"}
        </span>
      }
      details={[`Util ${util ?? "--"}`, `Fee ${fee}`]}
      metricLabel="APY"
      metricTitle="Annualized fee income from this pool's live swaps, over its total collateral. A forward rate on today's book, not a past return."
      metric={renderApyCellMobile(apy)}
    />
  );

  const showFixed = showSide === "all" || showSide === "fixed";

  return (
    <div className="card overflow-hidden">
      <MarketCardHeader
        oracleDescription={oracleDescription}
        descriptionLoading={descriptionLoading}
        tokenSymbol={tokenSymbol}
        term={term}
      />
      {showFixed && renderSide("short", fixedUtil, fixedFee, fixedMarketId, fixedApy, fixedMarket, firstPosition)}
      {(showSide === "all" || showSide === "variable") &&
        renderSide(
          "long",
          floatingUtil,
          floatingFee,
          floatingMarketId,
          floatingApy,
          floatingMarket,
          showFixed ? firstPosition + 1 : firstPosition,
        )}
    </div>
  );
});

const EarnMarketsTable: React.FC<{
  markets: MarketData[];
  marketIds: string[];
  showSide?: ShowSide;
}> = ({ markets, marketIds, showSide = "all" }) => {
  const [currentPage, setCurrentPage] = React.useState(1);
  const { targetNetwork } = useTargetNetwork();
  // One chain-wide fetch for every market's fee income, rather than a query per row.
  // The denominator stays per-row and on-chain (usePoolUtilization), so the freshest
  // half of the ratio is never traded away for the batching.
  const { incomeByMarket, isLoading: apyLoading } = useAllMarketSupplyApy(indexerChainName(targetNetwork));
  const pairsPerPage = 10;

  if (!markets || markets.length === 0) {
    return (
      <div className="text-center py-12">
        <div className="text-xl font-semibold mb-2">No Markets Available</div>
        <p className="text-base-content/70">No market data is currently available.</p>
      </div>
    );
  }

  // Shortest term first, matching the Buy view this table toggles with.
  const pairs = sortMarketPairsByTerm(buildMarketPairs(markets, marketIds));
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

  const pagination = totalPages > 1 && (
    <div className="flex justify-center items-center mt-6">
      <div className="pager">
        <button
          className="btn btn-ghost btn-sm max-lg:min-h-11!"
          onClick={() => handlePageChange(currentPage - 1)}
          disabled={currentPage === 1}
        >
          Prev
        </button>
        {Array.from({ length: totalPages }, (_, i) => i + 1).map(page => (
          <button
            key={page}
            className={`btn btn-sm max-lg:min-h-11! max-lg:min-w-11 ${page === currentPage ? "btn-primary" : "btn-ghost"}`}
            onClick={() => handlePageChange(page)}
          >
            {page}
          </button>
        ))}
        <button
          className="btn btn-ghost btn-sm max-lg:min-h-11!"
          onClick={() => handlePageChange(currentPage + 1)}
          disabled={currentPage === totalPages}
        >
          Next
        </button>
      </div>
    </div>
  );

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
                    <th>
                      Direction
                      <InfoTip position="below" width="w-64 normal-case font-normal whitespace-normal text-left">
                        LP-perspective rate exposure. Long means LPs benefit when rates go up. Short means LPs benefit
                        when rates go down.
                      </InfoTip>
                    </th>
                    <th className="cell-num">Utilization</th>
                    <th className="cell-num">
                      APY
                      <InfoTip position="below" width="w-64 normal-case font-normal whitespace-normal text-left">
                        Annualized fee income the pool&apos;s live swaps are paying, over its total collateral — the
                        rate on today&apos;s book, not a past return. Excludes rate P&amp;L, which is the LP&apos;s risk
                        rather than their yield. A pool with no live swaps shows a dash.
                      </InfoTip>
                    </th>
                    <th className="cell-num">Pool Fee</th>
                  </tr>
                </thead>
                {currentPairs.map((pair, i) => (
                  <tbody key={`${pair.longRateMarketId}-${pair.shortRateMarketId}`}>
                    <EarnPairRows
                      fixedMarket={pair.longRateMarket}
                      fixedMarketId={pair.longRateMarketId}
                      floatingMarket={pair.shortRateMarket}
                      floatingMarketId={pair.shortRateMarketId}
                      showSide={showSide}
                      incomeByMarket={incomeByMarket}
                      apyLoading={apyLoading}
                      firstPosition={firstPositionOf(i)}
                    />
                  </tbody>
                ))}
              </table>
            </div>
          </div>
        </div>
        {pagination}
      </div>

      {/* Mobile Card View */}
      <div className="lg:hidden space-y-3">
        {/* Tablets: two columns, so a card never stretches the full 700pt+ width. */}
        <div className="flex flex-col gap-3 md:max-lg:grid md:max-lg:grid-cols-2 md:max-lg:gap-4">
          {currentPairs.map((pair, i) => (
            <EarnPairCard
              key={`${pair.longRateMarketId}-${pair.shortRateMarketId}`}
              fixedMarket={pair.longRateMarket}
              fixedMarketId={pair.longRateMarketId}
              floatingMarket={pair.shortRateMarket}
              floatingMarketId={pair.shortRateMarketId}
              showSide={showSide}
              incomeByMarket={incomeByMarket}
              apyLoading={apyLoading}
              firstPosition={firstPositionOf(i)}
            />
          ))}
        </div>
        {pagination}
      </div>
    </>
  );
};

export default EarnMarketsTable;
