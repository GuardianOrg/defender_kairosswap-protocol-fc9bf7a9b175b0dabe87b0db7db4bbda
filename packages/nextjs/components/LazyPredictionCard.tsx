import React from "react";
import PredictionCard, { PredictionDirection } from "./PredictionCard";
import PredictionCardSkeleton from "./PredictionCardSkeleton";
import { useIntersectionObserver } from "~~/hooks/useIntersectionObserver";
import { MarketPair } from "~~/utils/buildMarketPairs";

interface LazyPredictionCardProps {
  marketPair: MarketPair;
  onButtonClick: (direction: PredictionDirection, marketPair: MarketPair) => void;
  position: number;
}

/**
 * Renders a skeleton until the card scrolls near the viewport, then mounts the real card (and its
 * contract reads) for good — a card that has loaded once stays loaded while it is scrolled past.
 */
const LazyPredictionCard: React.FC<LazyPredictionCardProps> = ({ marketPair, onButtonClick, position }) => {
  const [ref, isVisible] = useIntersectionObserver({
    threshold: 0.1,
    rootMargin: "100px",
    freezeOnceVisible: true,
  });

  return (
    <div ref={ref}>
      {isVisible ? (
        <PredictionCard marketPair={marketPair} onButtonClick={onButtonClick} position={position} />
      ) : (
        <PredictionCardSkeleton />
      )}
    </div>
  );
};

export default LazyPredictionCard;
