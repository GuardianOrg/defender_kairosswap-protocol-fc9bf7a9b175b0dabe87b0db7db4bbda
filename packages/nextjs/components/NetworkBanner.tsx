"use client";

import React from "react";
import Image from "next/image";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { getTargetNetworks } from "~~/utils/scaffold-eth";

interface NetworkBannerProps {
  /**
   * Drops the "Now Trading …" lead-in and its bullet, leaving the coming-soon line
   * on its own at full weight. Used for the repeat strip below the market list,
   * where the network is already stated by the strip above it.
   */
  showNetworkStatus?: boolean;
  /**
   * `strip` (default) is the full-bleed desktop banner and renders nothing below lg.
   * `pill` is its phone/tablet stand-in: one line of network status under the page
   * title, rendered only below lg.
   */
  variant?: "strip" | "pill";
}

/**
 * Names the network the list is showing. Only needed when there is a single network: with several,
 * MarketNetworkFilter renders a network chip in the filter bar right below, which already says it.
 */
const NetworkPill = () => {
  const { targetNetwork } = useTargetNetwork();
  if (getTargetNetworks().length > 1) return null;
  return (
    <div className="lg:hidden inline-flex max-w-full items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-sm font-medium text-base-content/80">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
      <span className="truncate">Now trading on {targetNetwork.name}</span>
    </div>
  );
};

const NetworkBanner: React.FC<NetworkBannerProps> = ({ showNetworkStatus = true, variant = "strip" }) => {
  if (variant === "pill") return <NetworkPill />;

  return (
    <div className="max-lg:hidden w-full bg-primary text-primary-content border-t border-primary/40 text-center text-base py-3">
      <div className="inline-flex items-center">
        {showNetworkStatus && (
          <>
            <span className="font-semibold">Now Trading on Ethereum Mainnet</span>
            <span className="mx-2 opacity-80">•</span>
          </>
        )}
        <span className={showNetworkStatus ? "opacity-90" : "font-semibold"}>More markets and rates coming soon</span>

        {/* Protocol logos — the same marks the market rows use (utils/marketImgs). */}
        <div className="inline-flex items-center ml-4 -space-x-2 align-middle">
          <div className="chain-logo relative z-12 h-7 w-7 rounded-full overflow-hidden bg-base-100 ring-2 ring-primary">
            <Image src="/images/markets/aave.svg" alt="Aave" fill sizes="28px" className="p-1" />
          </div>
          <div className="chain-logo relative z-11 h-7 w-7 rounded-full overflow-hidden bg-base-100 ring-2 ring-primary">
            <Image src="/images/markets/morpho.svg" alt="Morpho" fill sizes="28px" className="p-1" />
          </div>
          <div className="chain-logo relative z-10 h-7 w-7 rounded-full overflow-hidden bg-base-100 ring-2 ring-primary">
            <Image src="/images/markets/hyperliquid.svg" alt="Hyperliquid" fill sizes="28px" className="p-1" />
          </div>
        </div>
      </div>
    </div>
  );
};

export default NetworkBanner;
