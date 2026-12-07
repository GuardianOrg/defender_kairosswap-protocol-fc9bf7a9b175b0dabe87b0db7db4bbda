"use client";

import React from "react";
import { useOracleDescriptionsContext } from "~~/contexts/OracleDescriptionsContext";
import { MarketData, formatValue, useTokenSymbol } from "~~/utils/swapMarkets";

/**
 * Single `<option>` row for a market `<select>`. Shared between the market
 * detail page's selector and the LP portfolio's "Select Market to Adjust LP
 * Collateral" widget so both dropdowns format markets identically:
 *
 *   `30 DAY FIXED - USDC - Aave USDC`
 *   (`<swapTerm> <DIRECTION> - <swapTokenSymbol> - <oracleDescription>`)
 *
 * Each row resolves the token symbol and oracle description via hooks, so
 * callers can't fold this into a plain label builder inside a `.map`.
 */
export const MarketDropdownOption: React.FC<{
  marketId: string;
  marketData: MarketData;
}> = ({ marketId, marketData }) => {
  const { descriptions } = useOracleDescriptionsContext();
  const oracleDescription = descriptions[marketData.referenceRateOracle]?.description || "Loading...";
  const isLoadingDescription = descriptions[marketData.referenceRateOracle]?.isLoading || false;
  const { symbol: swapTokenSymbol } = useTokenSymbol(marketData.swapToken);

  const swapTermFormatted = formatValue("swapTerm", marketData.swapTerm);
  const swapType = marketData.rateType === 0 ? "FIXED" : "VARIABLE";
  const tokenPart = swapTokenSymbol ? ` - ${swapTokenSymbol}` : "";
  const displayText = isLoadingDescription
    ? "Loading..."
    : `${swapTermFormatted} ${swapType}${tokenPart} - ${oracleDescription}`;

  return <option value={marketId}>{displayText}</option>;
};

export default MarketDropdownOption;
