"use client";

import React from "react";
import KairosV1Hero from "./heroes/KairosV1Hero";
import { MarketData } from "~~/utils/swapMarkets";

export type HeroVariant = "buy" | "earn";

interface HeroProps {
  markets?: MarketData[];
  marketIds?: string[];
  variant?: HeroVariant;
  /** True once the market list has settled (loaded, errored, or empty) — false/omitted while loading. */
  ready?: boolean;
}

const Hero: React.FC<HeroProps> = ({ markets, marketIds, variant = "buy", ready = false }) => {
  return <KairosV1Hero markets={markets} marketIds={marketIds} variant={variant} ready={ready} />;
};

export default Hero;
