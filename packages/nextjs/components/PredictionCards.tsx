import { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import LazyPredictionCard from "./LazyPredictionCard";
import Modal from "./Modal";
import OrderWidget from "./OrderWidget";
import { PredictionDirection, getFirstWord, getFullDescription } from "./PredictionCard";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useIntersectionObserver } from "~~/hooks/useIntersectionObserver";
import { marketLabel, useMarketViewed } from "~~/utils/analytics";
import { MarketPair, buildMarketPairs } from "~~/utils/buildMarketPairs";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { MarketData, useTokenSymbol } from "~~/utils/swapMarkets";

export type { PredictionDirection } from "./PredictionCard";

/** Pairs rendered per scroll page before the next batch mounts. */
const PAGE_SIZE = 6;

/**
 * Trade modal for one pair. The body is the same OrderWidget the market page mounts, so the quote,
 * approval, slippage and success flow are the live ones — this component only picks which side of
 * the pair the widget trades. The widget is keyed on the side so switching Up/Down remounts
 * it with fresh state, exactly as navigating between the two market pages would. `variant="predict"`
 * words that widget's sides Up/Down to match the card; its numbers and transaction flow are unchanged.
 */
const PredictionModal = ({
  marketPair,
  direction,
  onDirectionChange,
  onClose,
  markets,
  marketIds,
}: {
  marketPair: MarketPair;
  direction: PredictionDirection;
  onDirectionChange: (direction: PredictionDirection) => void;
  onClose: () => void;
  markets: MarketData[];
  marketIds: string[];
}) => {
  const side = direction === "up" ? marketPair.longRateMarket : marketPair.shortRateMarket;
  const sideId = direction === "up" ? marketPair.longRateMarketId : marketPair.shortRateMarketId;
  const { oracleDescription, isLoadingDescription } = useOracleDescription(side.referenceRateOracle);
  const { symbol: tokenSymbol } = useTokenSymbol(side.swapToken);

  // `Market Viewed` once per side shown while the window is open (opening, then each Up/Down switch to a
  // side not yet seen), once the token symbol resolves.
  useMarketViewed(marketLabel(tokenSymbol, side.swapTerm, side.rateType));

  const firstWord = getFirstWord(oracleDescription);
  const imagePath = firstWord ? MARKET_IMAGES[firstWord] : null;

  return (
    <Modal isOpen onClose={onClose} size="lg">
      <div className="space-y-4">
        <div className="text-center">
          {imagePath && (
            <div className="flex justify-center mb-3">
              <Image
                src={imagePath}
                alt={firstWord || ""}
                width={48}
                height={48}
                className="rounded"
                onError={e => {
                  e.currentTarget.style.display = "none";
                }}
              />
            </div>
          )}
          <h2 className="text-xl font-bold">
            {isLoadingDescription ? (
              <span className="loading loading-spinner loading-sm" />
            ) : (
              getFullDescription(oracleDescription)
            )}
          </h2>
          {/* The payoff is on the rate's average over the term against each side's break-even, not on
              where the rate ends, so the subtitle says "averages" rather than "going up/down". The
              figure is the quote's Break-even row, priced at the size entered. The arrow and the dot
              are hidden from screen readers, which then read "Up profits if…". */}
          <p className="text-sm text-base-content/70 mt-1">
            {direction === "up" ? "Up" : "Down"} <span aria-hidden="true">{direction === "up" ? "↑ ·" : "↓ ·"}</span>{" "}
            profits if the rate averages {direction === "up" ? "above" : "below"} the quote&apos;s Break-even
          </p>
        </div>

        <OrderWidget
          key={sideId}
          market={side}
          marketId={sideId}
          markets={markets}
          marketIds={marketIds}
          onSelectSide={id => onDirectionChange(id === marketPair.longRateMarketId ? "up" : "down")}
          variant="predict"
        />
      </div>
    </Modal>
  );
};

/**
 * Prediction-card grid: one card per fixed/variable market pair, mounted lazily as it scrolls into
 * view, with an Up/Down pick opening the trade modal above. Markets without a paired twin (see
 * buildMarketPairs) do not get a card.
 */
const PredictionCards = ({ markets, marketIds }: { markets: MarketData[]; marketIds: string[] }) => {
  const [selection, setSelection] = useState<{ pair: MarketPair; direction: PredictionDirection } | null>(null);
  const [visibleCards, setVisibleCards] = useState(PAGE_SIZE);

  const marketPairs = useMemo(() => buildMarketPairs(markets, marketIds), [markets, marketIds]);
  const hasMoreCards = visibleCards < marketPairs.length;

  // Grow the grid by one batch each time the sentinel below it comes into view. Not frozen on first
  // sight (the hook's default): the sentinel moves down with every batch, so it must be able to
  // report "hidden" again and re-fire when the user scrolls back to it.
  const [loadMoreTriggerRef, isLoadMoreTriggerVisible] = useIntersectionObserver({
    threshold: 0.1,
    rootMargin: "100px",
    freezeOnceVisible: false,
  });
  useEffect(() => {
    if (!isLoadMoreTriggerVisible || !hasMoreCards) return;
    setVisibleCards(prev => Math.min(prev + PAGE_SIZE, marketPairs.length));
  }, [isLoadMoreTriggerVisible, hasMoreCards, marketPairs.length]);

  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 max-lg:gap-4">
        {marketPairs.slice(0, visibleCards).map((marketPair, index) => (
          <LazyPredictionCard
            key={`${marketPair.longRateMarketId}-${marketPair.shortRateMarketId}`}
            marketPair={marketPair}
            onButtonClick={(direction, pair) => setSelection({ pair, direction })}
            position={index + 1}
          />
        ))}
      </div>

      {/* Always mounted: useIntersectionObserver attaches to the ref once, on mount, so a sentinel that
          only appears later (a filter change growing the pair list past one page) would never be
          observed. Collapsed to zero height while there is nothing more to load. */}
      <div ref={loadMoreTriggerRef} className={hasMoreCards ? "flex justify-center mt-8 py-4" : "h-0"}>
        {hasMoreCards && (
          <div className="flex items-center gap-2 text-base-content/70">
            <span className="loading loading-spinner loading-sm" />
            <span>Loading more predictions...</span>
          </div>
        )}
      </div>

      {selection && (
        <PredictionModal
          marketPair={selection.pair}
          direction={selection.direction}
          onDirectionChange={direction => setSelection({ pair: selection.pair, direction })}
          onClose={() => setSelection(null)}
          markets={markets}
          marketIds={marketIds}
        />
      )}
    </>
  );
};

export default PredictionCards;
