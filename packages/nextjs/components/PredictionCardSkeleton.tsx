import React from "react";

const PredictionCardSkeleton: React.FC = () => {
  return (
    <div className="prediction-card card bg-base-100 shadow-lg border border-base-300 animate-pulse">
      <div className="card-body p-5 sm:p-6">
        {/* Header with image and title */}
        <div className="prediction-card__header mb-4 text-center">
          <div className="flex justify-center mb-2">
            <div className="w-8 h-8 bg-base-300 rounded"></div>
          </div>
          <div className="h-6 bg-base-300 rounded w-3/4 mx-auto mb-6"></div>
          <div className="prediction-card__rate">
            <div className="h-12 bg-base-300 rounded w-1/2 mx-auto"></div>
          </div>
        </div>

        {/* Duration and Expiration */}
        <div className="prediction-card__meta flex justify-between items-center text-sm mb-4">
          <div className="text-center">
            <div className="h-3 bg-base-300 rounded w-16 mb-1"></div>
            <div className="h-4 bg-base-300 rounded w-20"></div>
          </div>
          <div className="text-center">
            <div className="h-3 bg-base-300 rounded w-20 mb-1"></div>
            <div className="h-4 bg-base-300 rounded w-24"></div>
          </div>
        </div>

        {/* Rate change */}
        <div className="prediction-card__change flex justify-between items-center mb-2">
          <div className="h-3 bg-base-300 rounded w-28"></div>
          <div className="h-5 bg-base-300 rounded w-14"></div>
        </div>

        {/* Yield title */}
        <div className="prediction-card__yield">
          <div className="text-center mb-2">
            <div className="h-3 bg-base-300 rounded w-24 mx-auto"></div>
          </div>

          {/* Yield rates */}
          <div className="flex justify-center items-center gap-12 sm:gap-24">
            <div className="h-7 bg-base-300 rounded w-20"></div>
            <div className="h-7 bg-base-300 rounded w-20"></div>
          </div>
        </div>

        {/* Buttons */}
        <div className="prediction-card__actions flex gap-2 mt-2">
          <div className="btn btn-success flex-1 flex-col h-auto py-3 opacity-50">
            <div className="h-4 bg-base-300 rounded w-8"></div>
          </div>
          <div className="btn btn-primary flex-1 flex-col h-auto py-3 opacity-50">
            <div className="h-4 bg-base-300 rounded w-12"></div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default PredictionCardSkeleton;
