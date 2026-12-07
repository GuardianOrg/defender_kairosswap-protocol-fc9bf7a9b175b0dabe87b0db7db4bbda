"use client";

import React from "react";

interface UnknownMarketBannerProps {
  onOpenModal: () => void;
}

const UnknownMarketBanner: React.FC<UnknownMarketBannerProps> = ({ onOpenModal }) => {
  return (
    <div role="alert" className="alert alert-error flex items-center justify-between gap-3 mb-4">
      <span>
        <strong>Unknown Market</strong>: this market is not in the default list shown by this app.
      </span>
      <button type="button" className="btn btn-sm btn-ghost underline" onClick={onOpenModal}>
        Why am I seeing this?
      </button>
    </div>
  );
};

export default UnknownMarketBanner;
