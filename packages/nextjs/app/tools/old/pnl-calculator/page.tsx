"use client";

import React, { useEffect, useMemo, useState } from "react";
import type { NextPage } from "next";
import { formatUnits } from "viem";
import { usePublicClient } from "wagmi";
import { useOracleDescriptionsContext } from "~~/contexts/OracleDescriptionsContext";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import {
  MarketData,
  formatValue,
  useAllMarketIds,
  useAllMarketsData,
  useHistoricalRates,
  useOneDayAverageRate,
  useReferenceRate,
  useRequiredBuyerCollateral,
  useSwapTermRealizedVolatility,
  useTokenDecimals,
} from "~~/utils/swapMarkets";

const PnLCalculatorPage: NextPage = () => {
  const [notionalAmount, setNotionalAmount] = useState<string>("100000");
  const [notionalAmountDisplay, setNotionalAmountDisplay] = useState<string>("100,000");
  const [marketLiquidity, setMarketLiquidity] = useState<string>("5000000");
  const [marketLiquidityDisplay, setMarketLiquidityDisplay] = useState<string>("5,000,000");
  const [swapDurationDays, setSwapDurationDays] = useState<number>(3);

  // Utilization fee parameters (matching SwapFormulas contract)
  const [utilization, setUtilization] = useState<string>("50"); // 0-100%
  const [utilFeeSlope, setUtilFeeSlope] = useState<string>("2.0"); // linear slope in percentage (utilFeeSlopeWad)
  const [kinkUtilization, setKinkUtilization] = useState<string>("90"); // kink point in percentage
  const [maxKinkFee, setMaxKinkFee] = useState<string>("10.0"); // max fee above kink in percentage (maxKinkFeeWad)

  // Risk premium (added to swap rate)
  const [riskPremium, setRiskPremium] = useState<string>("0.5"); // in percentage

  // LP Liquidity Calculator states
  const [lpCollateralAmount, setLpCollateralAmount] = useState<string>("100");
  const [calculatedLiquidity, setCalculatedLiquidity] = useState<bigint | null>(null);
  const [isCalculatingLiquidity, setIsCalculatingLiquidity] = useState(false);

  // Fee Calculator states
  const [feeCalcMinFee, setFeeCalcMinFee] = useState<string>("0.05"); // in percentage
  const [feeCalcRiskPremium, setFeeCalcRiskPremium] = useState<string>("1.5"); // multiplier

  // Mean Reversion Speed Calculator states
  const [targetRate, setTargetRate] = useState<string>(""); // in percentage

  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { descriptions, fetchDescription } = useOracleDescriptionsContext();

  // Helper function to format number with commas
  const formatNumberWithCommas = (value: string): string => {
    const num = parseFloat(value.replace(/,/g, ""));
    if (isNaN(num)) return value;
    return num.toLocaleString("en-US", { maximumFractionDigits: 2 });
  };

  // Helper function to remove commas for calculations
  const removeCommas = (value: string): string => {
    return value.replace(/,/g, "");
  };

  // Handle notional amount change
  const handleNotionalAmountChange = (value: string) => {
    const cleanValue = removeCommas(value);
    setNotionalAmount(cleanValue);
    setNotionalAmountDisplay(value);
  };

  // Handle notional amount blur (format with commas)
  const handleNotionalAmountBlur = () => {
    const formatted = formatNumberWithCommas(notionalAmount);
    setNotionalAmountDisplay(formatted);
  };

  // Handle notional amount focus (remove commas for editing)
  const handleNotionalAmountFocus = () => {
    setNotionalAmountDisplay(notionalAmount);
  };

  // Handle market liquidity change
  const handleMarketLiquidityChange = (value: string) => {
    const cleanValue = removeCommas(value);
    setMarketLiquidity(cleanValue);
    setMarketLiquidityDisplay(value);
  };

  // Handle market liquidity blur (format with commas)
  const handleMarketLiquidityBlur = () => {
    const formatted = formatNumberWithCommas(marketLiquidity);
    setMarketLiquidityDisplay(formatted);
  };

  // Handle market liquidity focus (remove commas for editing)
  const handleMarketLiquidityFocus = () => {
    setMarketLiquidityDisplay(marketLiquidity);
  };

  // Fetch all markets
  const { data: allMarketIds } = useAllMarketIds();
  const { marketsData: allMarkets } = useAllMarketsData(allMarketIds || []);

  // Select first market by default
  const [selectedMarketId, setSelectedMarketId] = useState<string>("");

  // Set default market once markets are loaded
  useEffect(() => {
    if (allMarketIds && allMarketIds.length > 0 && !selectedMarketId) {
      setSelectedMarketId(allMarketIds[0]);
    }
  }, [allMarketIds, selectedMarketId]);

  // Fetch oracle descriptions for all markets
  useEffect(() => {
    if (allMarkets && allMarketIds && publicClient) {
      allMarkets.forEach((market: MarketData) => {
        if (market.referenceRateOracle) {
          fetchDescription(market.referenceRateOracle, publicClient);
        }
      });
    }
  }, [allMarkets, allMarketIds, publicClient, fetchDescription]);

  // Filter active markets
  const activeMarketsWithIds = useMemo(() => {
    if (!allMarkets || !allMarketIds) {
      return [];
    }
    const filtered = allMarkets
      .map((market: MarketData, index: number) => ({ market, marketId: allMarketIds[index] }))
      .filter(({ market }: { market: MarketData }) => !market.terminated);
    return filtered;
  }, [allMarkets, allMarketIds]);

  // Get selected market data
  const selectedMarket = useMemo(() => {
    if (!selectedMarketId || !activeMarketsWithIds || activeMarketsWithIds.length === 0) return null;
    const found = activeMarketsWithIds.find(({ marketId }) => marketId === selectedMarketId);
    return found?.market || null;
  }, [selectedMarketId, activeMarketsWithIds]);

  // Fetch spot rate for floating rate from oracle
  const { referenceRateWad: floatingRateRaw, isLoading: floatingLoading } = useReferenceRate(
    selectedMarket?.referenceRateOracle,
    Number(targetNetwork.id),
  );

  // Format floating rate for display
  const floatingRateFormatted = useMemo(() => {
    if (!floatingRateRaw) return null;
    try {
      return new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Number(floatingRateRaw) / 10 ** 18);
    } catch {
      return null;
    }
  }, [floatingRateRaw]);

  // Fetch 1-day average for fixed rate
  const {
    averageRate: fixedRate,
    averageRateFormatted: fixedRateFormatted,
    isLoading: fixedLoading,
  } = useOneDayAverageRate(selectedMarketId, Number(targetNetwork.id));

  // Fetch historical rates for statistical analysis
  const { rates: sevenDayRates, isLoading: historicalLoading } = useHistoricalRates(
    selectedMarketId,
    Number(targetNetwork.id),
    7,
  );

  const { rates: oneDayRates, isLoading: oneDayHistoricalLoading } = useHistoricalRates(
    selectedMarketId,
    Number(targetNetwork.id),
    1,
  );

  const { rates: thirtyDayRates, isLoading: thirtyDayHistoricalLoading } = useHistoricalRates(
    selectedMarketId,
    Number(targetNetwork.id),
    30,
  );

  // Fetch 7-day realized volatility for fee calculator
  const { volatilityPercent: sevenDayVolatility } = useSwapTermRealizedVolatility(
    selectedMarketId,
    Number(targetNetwork.id),
    selectedMarket?.swapTerm ?? null,
  );

  // Calculate utilization fee (matching SwapFormulas.calculateUtilizationFee)
  // Linear below kink, quadratic above kink
  const utilizationFee = useMemo(() => {
    const utilizationParsed = parseFloat(utilization);
    const utilizationFraction = utilizationParsed / 100; // Convert percentage to decimal
    const slope = parseFloat(utilFeeSlope) / 100; // Convert percentage to decimal
    const kink = parseFloat(kinkUtilization) / 100; // Convert percentage to decimal
    const maxFeeAboveKink = parseFloat(maxKinkFee) / 100; // Convert percentage to decimal

    if (isNaN(utilizationParsed) || isNaN(slope) || isNaN(kink) || isNaN(maxFeeAboveKink)) return null;
    if (utilizationParsed < 0 || slope < 0 || kink <= 0 || maxFeeAboveKink < 0) return null;

    let fee: number;
    if (utilizationFraction <= kink || kink >= 1) {
      // Linear region: fee = utilization * slope
      // Also use linear if kink is at or above 100% (no quadratic region)
      fee = utilizationFraction * slope;
    } else {
      // Fee at kink point (linear portion)
      const feeAtKink = kink * slope;

      // Excess utilization beyond kink, normalized to [0, 1]
      // excess = (utilization - kink) / (1 - kink)
      const excessUtilization = utilizationFraction - kink;
      const maxExcess = 1 - kink;

      // Guard against division by zero (shouldn't happen given kink < 1 check above)
      if (maxExcess <= 0) {
        fee = feeAtKink;
      } else {
        // Quadratic component: (excess / maxExcess)^2 * maxKinkFee
        const normalizedExcess = excessUtilization / maxExcess;
        const quadraticFee = normalizedExcess * normalizedExcess * maxFeeAboveKink;
        fee = feeAtKink + quadraticFee;
      }
    }

    return fee;
  }, [utilization, utilFeeSlope, kinkUtilization, maxKinkFee]);

  // Parse risk premium for calculations
  const riskPremiumDecimal = useMemo(() => {
    const premium = parseFloat(riskPremium) / 100; // Convert percentage to decimal
    return isNaN(premium) ? 0 : premium;
  }, [riskPremium]);

  // Calculate LP Liquidity from collateral amount
  useEffect(() => {
    const calculateLPLiquidity = async () => {
      if (!lpCollateralAmount || !selectedMarketId || !selectedMarket || !floatingRateRaw || !publicClient) {
        setCalculatedLiquidity(null);
        return;
      }

      const collateralNum = parseFloat(lpCollateralAmount);
      if (isNaN(collateralNum) || collateralNum <= 0) {
        setCalculatedLiquidity(null);
        return;
      }

      setIsCalculatingLiquidity(true);

      try {
        const deployedContracts = await import("~~/contracts/deployedContracts");
        const chainId = targetNetwork.id;
        const deployedContractsData = (deployedContracts.default as any)[chainId];

        if (!deployedContractsData?.SwapFormulas?.address) {
          throw new Error("SwapFormulas contract not found");
        }

        // Convert collateral to token decimals (assuming 6 decimals for USDC)
        const collateralInTokenDecimals = BigInt(Math.floor(collateralNum * 1e6));

        // Convert swap duration days to seconds
        const swapTermSeconds = BigInt(swapDurationDays * 24 * 60 * 60);

        // Call calculateAvailableLiquidity with the user's collateral amount and custom swap term
        const result = await publicClient.readContract({
          address: deployedContractsData.SwapFormulas.address,
          abi: deployedContractsData.SwapFormulas.abi,
          functionName: "calculateAvailableLiquidity",
          args: [collateralInTokenDecimals, floatingRateRaw, swapTermSeconds, selectedMarket.leverageMultiplier],
        });

        setCalculatedLiquidity(result as bigint);
      } catch (err) {
        console.error("Error calculating LP liquidity:", err);
        setCalculatedLiquidity(null);
      } finally {
        setIsCalculatingLiquidity(false);
      }
    };

    calculateLPLiquidity();
  }, [
    lpCollateralAmount,
    selectedMarketId,
    selectedMarket,
    floatingRateRaw,
    publicClient,
    targetNetwork.id,
    swapDurationDays,
  ]);

  // Calculate P&L with utilization fee and risk premium
  // Swap rate = base rate + utilization fee + fee spread + risk premium
  const { payFloatingPnL, payFixedPnL } = useMemo(() => {
    if (!floatingRateRaw || !fixedRate || !notionalAmount || utilizationFee === null) {
      return { payFloatingPnL: null, payFixedPnL: null };
    }

    const notional = parseFloat(notionalAmount);
    if (isNaN(notional) || notional <= 0) {
      return { payFloatingPnL: null, payFixedPnL: null };
    }

    // Convert spot floating rate from WAD format to decimal
    const floatingRate = Number(floatingRateRaw) / 1e18;

    // Calculate for the selected number of days
    const daysInYear = 365.25;
    const swapDuration = swapDurationDays / daysInYear;

    // Total fees = utilization fee + risk premium
    const totalFees = utilizationFee + riskPremiumDecimal;

    // Pay Floating: You pay floating (spot) + fees, receive fixed (1d avg)
    // Fees are added to the rate cost for the buyer
    const floatingRateWithFee = floatingRate + totalFees;
    // P&L = (fixed rate - floating rate with fee) * notional * time
    const payFloatingPnLValue = (fixedRate - floatingRateWithFee) * notional * swapDuration;

    // Pay Fixed: You pay fixed (1d avg) + fees, receive floating (spot)
    // Fees are added to the rate cost for the buyer
    const fixedRateWithFee = fixedRate + totalFees;
    // P&L = (floating rate - fixed rate with fee) * notional * time
    const payFixedPnLValue = (floatingRate - fixedRateWithFee) * notional * swapDuration;

    return {
      payFloatingPnL: payFloatingPnLValue,
      payFixedPnL: payFixedPnLValue,
    };
  }, [floatingRateRaw, fixedRate, notionalAmount, swapDurationDays, utilizationFee, riskPremiumDecimal]);

  const formatPnL = (pnl: number | null) => {
    if (pnl === null) return "$0.00";
    const prefix = pnl >= 0 ? "+" : "";
    return `${prefix}$${pnl.toFixed(2)}`;
  };

  const formatUtilizationFee = () => {
    if (utilizationFee === null) return "N/A";
    return new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(utilizationFee);
  };

  const formatPercentageReturn = (pnl: number | null) => {
    if (pnl === null || !requiredCollateral || swapTokenDecimals === undefined) return "N/A";
    try {
      const collateralValue = Number(formatUnits(requiredCollateral, swapTokenDecimals));
      if (collateralValue === 0) return "N/A";
      const percentReturn = (pnl / collateralValue) * 100;
      const prefix = percentReturn >= 0 ? "+" : "";
      return `${prefix}${percentReturn.toFixed(2)}%`;
    } catch {
      return "N/A";
    }
  };

  // Get token decimals for the selected market
  const swapTokenDecimalsResult = useTokenDecimals(
    selectedMarket?.swapToken || "0x0000000000000000000000000000000000000000",
    Number(targetNetwork.id),
  );
  const swapTokenDecimals = swapTokenDecimalsResult?.data as number | undefined;

  // Calculate required collateral using the user's selected swap duration
  const swapTermSeconds = useMemo(() => {
    return BigInt(swapDurationDays * 24 * 60 * 60);
  }, [swapDurationDays]);

  const leverageMultiplier: bigint | undefined = selectedMarket?.leverageMultiplier;

  // Convert utilization fee and risk premium to BigInt WAD for collateral calculation
  const utilFeeWad = utilizationFee !== null ? BigInt(Math.floor(utilizationFee * 1e18)) : BigInt(0);
  const riskPremiumWad = BigInt(Math.floor(riskPremiumDecimal * 1e18));

  const { requiredCollateral, isLoading: isLoadingCollateral } = useRequiredBuyerCollateral(
    selectedMarketId,
    notionalAmount,
    (floatingRateRaw as bigint | undefined) || undefined, // baseRate
    utilFeeWad, // utilization fee
    riskPremiumWad, // risk premium
    swapTermSeconds,
    leverageMultiplier,
    swapTokenDecimals,
  );

  // Format required collateral for display
  const formatRequiredCollateral = () => {
    if (!requiredCollateral || swapTokenDecimals === undefined) return "...";
    try {
      const formattedValue = Number(formatUnits(requiredCollateral, swapTokenDecimals));
      return formattedValue.toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    } catch {
      return requiredCollateral.toString();
    }
  };

  // Calculate statistical scenarios based on historical data
  const statisticalScenarios = useMemo(() => {
    if (
      !sevenDayRates ||
      sevenDayRates.length === 0 ||
      !fixedRate ||
      !notionalAmount ||
      utilizationFee === null ||
      !requiredCollateral ||
      swapTokenDecimals === undefined
    ) {
      return null;
    }

    const notional = parseFloat(notionalAmount);
    if (isNaN(notional) || notional <= 0) return null;

    // Calculate collateral value for ROE calculation
    const collateralValue = Number(formatUnits(requiredCollateral, swapTokenDecimals));
    if (collateralValue === 0) return null;

    // Calculate returns-based volatility (log returns)
    const returns: number[] = [];
    for (let i = 1; i < sevenDayRates.length; i++) {
      if (sevenDayRates[i] > 0 && sevenDayRates[i - 1] > 0) {
        returns.push(Math.log(sevenDayRates[i] / sevenDayRates[i - 1]));
      }
    }

    if (returns.length < 2) return null;

    // Calculate standard deviation of returns
    const returnsMean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    const returnsVariance = returns.reduce((sum, r) => sum + Math.pow(r - returnsMean, 2), 0) / returns.length;
    const returnsStdDev = Math.sqrt(returnsVariance);

    // Scale volatility from per-period to swap duration using square root of time
    // sevenDayRates has data points every 5 minutes over 7 days (2016 five-minute periods)
    // Scale per-5-minute volatility to number of 5-minute periods in swap duration
    const fiveMinPeriodsInSwapDuration = swapDurationDays * 24 * 12; // 12 five-minute periods per hour
    const scaledVolatility = returnsStdDev * Math.sqrt(fiveMinPeriodsInSwapDuration);

    // Get mean rate as the baseline (expected reversion point)
    const meanRate = sevenDayRates.reduce((sum, r) => sum + r, 0) / sevenDayRates.length;
    // Get current rate for comparison (last rate in the series)
    const currentRate = sevenDayRates[sevenDayRates.length - 1];

    // Calculate for the selected number of days
    const daysInYear = 365.25;
    const swapDuration = swapDurationDays / daysInYear;

    // Create scenarios: mean rate ±1σ, ±2σ, ±3σ (in returns space), plus current rate
    // Convert volatility movements back to rate levels
    const scenarios = [
      { label: "Mean - 3σ", floatingRate: meanRate * Math.exp(-3 * scaledVolatility) },
      { label: "Mean - 2σ", floatingRate: meanRate * Math.exp(-2 * scaledVolatility) },
      { label: "Mean - 1σ", floatingRate: meanRate * Math.exp(-1 * scaledVolatility) },
      { label: "Mean", floatingRate: meanRate },
      { label: "Mean + 1σ", floatingRate: meanRate * Math.exp(1 * scaledVolatility) },
      { label: "Mean + 2σ", floatingRate: meanRate * Math.exp(2 * scaledVolatility) },
      { label: "Mean + 3σ", floatingRate: meanRate * Math.exp(3 * scaledVolatility) },
      { label: "Current Rate", floatingRate: currentRate },
    ];

    return scenarios.map(scenario => {
      // Pay Floating P&L: pay floating + util fee, receive fixed
      const floatingRateWithFee = scenario.floatingRate + utilizationFee;
      const payFloatingPnL = (fixedRate - floatingRateWithFee) * notional * swapDuration;
      // Spread: receive fixed - pay floating (with fee)
      const payFloatingSpread = fixedRate - floatingRateWithFee;

      // Pay Fixed P&L: pay fixed + util fee, receive floating
      const fixedRateWithFee = fixedRate + utilizationFee;
      const payFixedPnL = (scenario.floatingRate - fixedRateWithFee) * notional * swapDuration;
      // Spread: receive floating - pay fixed (with fee)
      const payFixedSpread = scenario.floatingRate - fixedRateWithFee;

      // Calculate yield for the swap duration (ROE)
      const payFloatingYield = payFloatingPnL / collateralValue;
      const payFixedYield = payFixedPnL / collateralValue;

      return {
        label: scenario.label,
        floatingRate: scenario.floatingRate,
        payFloatingSpread,
        payFixedSpread,
        payFloatingPnL,
        payFixedPnL,
        payFloatingYield,
        payFixedYield,
      };
    });
  }, [
    sevenDayRates,
    fixedRate,
    notionalAmount,
    swapDurationDays,
    utilizationFee,
    requiredCollateral,
    swapTokenDecimals,
  ]);

  // Calculate statistical scenarios based on 1-day historical data
  const oneDayStatisticalScenarios = useMemo(() => {
    if (
      !oneDayRates ||
      oneDayRates.length === 0 ||
      !fixedRate ||
      !notionalAmount ||
      utilizationFee === null ||
      !requiredCollateral ||
      swapTokenDecimals === undefined
    ) {
      return null;
    }

    const notional = parseFloat(notionalAmount);
    if (isNaN(notional) || notional <= 0) return null;

    // Calculate collateral value for ROE calculation
    const collateralValue = Number(formatUnits(requiredCollateral, swapTokenDecimals));
    if (collateralValue === 0) return null;

    // Calculate returns-based volatility (log returns)
    const returns: number[] = [];
    for (let i = 1; i < oneDayRates.length; i++) {
      if (oneDayRates[i] > 0 && oneDayRates[i - 1] > 0) {
        returns.push(Math.log(oneDayRates[i] / oneDayRates[i - 1]));
      }
    }

    if (returns.length < 2) return null;

    // Calculate standard deviation of returns
    const returnsMean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    const returnsVariance = returns.reduce((sum, r) => sum + Math.pow(r - returnsMean, 2), 0) / returns.length;
    const returnsStdDev = Math.sqrt(returnsVariance);

    // Scale volatility from per-period to swap duration using square root of time
    // oneDayRates has data points every 5 minutes over 1 day (288 five-minute periods)
    // Scale per-5-minute volatility to number of 5-minute periods in swap duration
    const fiveMinPeriodsInSwapDuration = swapDurationDays * 24 * 12; // 12 five-minute periods per hour
    const scaledVolatility = returnsStdDev * Math.sqrt(fiveMinPeriodsInSwapDuration);

    // Get mean rate as the baseline (expected reversion point)
    const meanRate = oneDayRates.reduce((sum, r) => sum + r, 0) / oneDayRates.length;
    // Get current rate for comparison (last rate in the series)
    const currentRate = oneDayRates[oneDayRates.length - 1];

    // Calculate for the selected number of days
    const daysInYear = 365.25;
    const swapDuration = swapDurationDays / daysInYear;

    // Create scenarios: mean rate ±1σ, ±2σ, ±3σ (in returns space), plus current rate
    // Convert volatility movements back to rate levels
    const scenarios = [
      { label: "Mean - 3σ", floatingRate: meanRate * Math.exp(-3 * scaledVolatility) },
      { label: "Mean - 2σ", floatingRate: meanRate * Math.exp(-2 * scaledVolatility) },
      { label: "Mean - 1σ", floatingRate: meanRate * Math.exp(-1 * scaledVolatility) },
      { label: "Mean", floatingRate: meanRate },
      { label: "Mean + 1σ", floatingRate: meanRate * Math.exp(1 * scaledVolatility) },
      { label: "Mean + 2σ", floatingRate: meanRate * Math.exp(2 * scaledVolatility) },
      { label: "Mean + 3σ", floatingRate: meanRate * Math.exp(3 * scaledVolatility) },
      { label: "Current Rate", floatingRate: currentRate },
    ];

    return scenarios.map(scenario => {
      // Pay Floating P&L: pay floating + util fee, receive fixed
      const floatingRateWithFee = scenario.floatingRate + utilizationFee;
      const payFloatingPnL = (fixedRate - floatingRateWithFee) * notional * swapDuration;
      // Spread: receive fixed - pay floating (with fee)
      const payFloatingSpread = fixedRate - floatingRateWithFee;

      // Pay Fixed P&L: pay fixed + util fee, receive floating
      const fixedRateWithFee = fixedRate + utilizationFee;
      const payFixedPnL = (scenario.floatingRate - fixedRateWithFee) * notional * swapDuration;
      // Spread: receive floating - pay fixed (with fee)
      const payFixedSpread = scenario.floatingRate - fixedRateWithFee;

      // Calculate yield for the swap duration (ROE)
      const payFloatingYield = payFloatingPnL / collateralValue;
      const payFixedYield = payFixedPnL / collateralValue;

      return {
        label: scenario.label,
        floatingRate: scenario.floatingRate,
        payFloatingSpread,
        payFixedSpread,
        payFloatingPnL,
        payFixedPnL,
        payFloatingYield,
        payFixedYield,
      };
    });
  }, [oneDayRates, fixedRate, notionalAmount, swapDurationDays, utilizationFee, requiredCollateral, swapTokenDecimals]);

  // Calculate statistical scenarios based on 30-day historical data
  const thirtyDayStatisticalScenarios = useMemo(() => {
    if (
      !thirtyDayRates ||
      thirtyDayRates.length === 0 ||
      !fixedRate ||
      !notionalAmount ||
      utilizationFee === null ||
      !requiredCollateral ||
      swapTokenDecimals === undefined
    ) {
      return null;
    }

    const notional = parseFloat(notionalAmount);
    if (isNaN(notional) || notional <= 0) return null;

    // Calculate collateral value for ROE calculation
    const collateralValue = Number(formatUnits(requiredCollateral, swapTokenDecimals));
    if (collateralValue === 0) return null;

    // Calculate returns-based volatility (log returns)
    const returns: number[] = [];
    for (let i = 1; i < thirtyDayRates.length; i++) {
      if (thirtyDayRates[i] > 0 && thirtyDayRates[i - 1] > 0) {
        returns.push(Math.log(thirtyDayRates[i] / thirtyDayRates[i - 1]));
      }
    }

    if (returns.length < 2) return null;

    // Calculate standard deviation of returns
    const returnsMean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
    const returnsVariance = returns.reduce((sum, r) => sum + Math.pow(r - returnsMean, 2), 0) / returns.length;
    const returnsStdDev = Math.sqrt(returnsVariance);

    // Scale volatility from per-period to swap duration using square root of time
    // thirtyDayRates has data points every 1 hour over 30 days (720 hours)
    // Scale per-hour volatility to number of hours in swap duration
    const hoursInSwapDuration = swapDurationDays * 24;
    const scaledVolatility = returnsStdDev * Math.sqrt(hoursInSwapDuration);

    // Get mean rate as the baseline (expected reversion point)
    const meanRate = thirtyDayRates.reduce((sum, r) => sum + r, 0) / thirtyDayRates.length;
    // Get current rate for comparison (last rate in the series)
    const currentRate = thirtyDayRates[thirtyDayRates.length - 1];

    // Calculate for the selected number of days
    const daysInYear = 365.25;
    const swapDuration = swapDurationDays / daysInYear;

    // Create scenarios: mean rate ±1σ, ±2σ, ±3σ (in returns space), plus current rate
    // Convert volatility movements back to rate levels
    const scenarios = [
      { label: "Mean - 3σ", floatingRate: meanRate * Math.exp(-3 * scaledVolatility) },
      { label: "Mean - 2σ", floatingRate: meanRate * Math.exp(-2 * scaledVolatility) },
      { label: "Mean - 1σ", floatingRate: meanRate * Math.exp(-1 * scaledVolatility) },
      { label: "Mean", floatingRate: meanRate },
      { label: "Mean + 1σ", floatingRate: meanRate * Math.exp(1 * scaledVolatility) },
      { label: "Mean + 2σ", floatingRate: meanRate * Math.exp(2 * scaledVolatility) },
      { label: "Mean + 3σ", floatingRate: meanRate * Math.exp(3 * scaledVolatility) },
      { label: "Current Rate", floatingRate: currentRate },
    ];

    return scenarios.map(scenario => {
      // Pay Floating P&L: pay floating + util fee, receive fixed
      const floatingRateWithFee = scenario.floatingRate + utilizationFee;
      const payFloatingPnL = (fixedRate - floatingRateWithFee) * notional * swapDuration;
      // Spread: receive fixed - pay floating (with fee)
      const payFloatingSpread = fixedRate - floatingRateWithFee;

      // Pay Fixed P&L: pay fixed + util fee, receive floating
      const fixedRateWithFee = fixedRate + utilizationFee;
      const payFixedPnL = (scenario.floatingRate - fixedRateWithFee) * notional * swapDuration;
      // Spread: receive floating - pay fixed (with fee)
      const payFixedSpread = scenario.floatingRate - fixedRateWithFee;

      // Calculate yield for the swap duration (ROE)
      const payFloatingYield = payFloatingPnL / collateralValue;
      const payFixedYield = payFixedPnL / collateralValue;

      return {
        label: scenario.label,
        floatingRate: scenario.floatingRate,
        payFloatingSpread,
        payFixedSpread,
        payFloatingPnL,
        payFixedPnL,
        payFloatingYield,
        payFixedYield,
      };
    });
  }, [
    thirtyDayRates,
    fixedRate,
    notionalAmount,
    swapDurationDays,
    utilizationFee,
    requiredCollateral,
    swapTokenDecimals,
  ]);

  // Calculate mean reversion speed (OU process parameter kappa)
  const meanReversionSpeed = useMemo(() => {
    if (!thirtyDayRates || thirtyDayRates.length < 2 || !targetRate) {
      return null;
    }

    const targetRateDecimal = parseFloat(targetRate) / 100; // Convert percentage to decimal
    if (isNaN(targetRateDecimal)) return null;

    // Convert hourly data to daily averages
    // thirtyDayRates contains ~720 1-hour intervals over 30 days (24 per day)
    const periodsPerDay = 24; // 24 hours per day
    const dailyAverages: number[] = [];

    for (let i = 0; i < thirtyDayRates.length; i += periodsPerDay) {
      const dayData = thirtyDayRates.slice(i, i + periodsPerDay);
      if (dayData.length > 0) {
        const dayAverage = dayData.reduce((sum, rate) => sum + rate, 0) / dayData.length;
        dailyAverages.push(dayAverage);
      }
    }

    // Need at least 2 days of data
    if (dailyAverages.length < 2) return null;

    // Calculate deviations from target rate using daily averages
    const deviations = dailyAverages.map(rate => rate - targetRateDecimal);

    // Calculate autocorrelation at lag 1 (adjacent days)
    // This measures how much the deviation persists from one day to the next
    let sumProduct = 0;
    let sumSquared = 0;

    for (let i = 0; i < deviations.length - 1; i++) {
      sumProduct += deviations[i] * deviations[i + 1];
      sumSquared += deviations[i] * deviations[i];
    }

    if (sumSquared === 0) return null;

    const autocorrelation = sumProduct / sumSquared;

    // Prevent invalid log calculations
    // Note: autocorrelation can be >= 1 or <= 0 if there's no mean reversion or explosive behavior
    if (autocorrelation <= 0 || autocorrelation >= 1) {
      // Return error info instead of null for better debugging
      return {
        error: true,
        autocorrelation,
        errorMessage:
          autocorrelation >= 1
            ? "No mean reversion detected (ρ ≥ 1). Rates are not reverting to target."
            : "Negative autocorrelation detected (ρ ≤ 0). Rates show oscillating behavior.",
      };
    }

    // Calculate kappa (mean reversion speed)
    // Δt = 1 day (since we're using daily averages)
    const deltaT = 1; // 1 day
    const kappaPerDay = -Math.log(autocorrelation) / deltaT;

    // Calculate half-life (time for deviation to reduce by 50%)
    const halfLifeDays = Math.log(2) / kappaPerDay;

    // Also calculate per-year for reference
    const kappaPerYear = kappaPerDay * 365.25;

    // Calculate actual average rate over the period
    const actualAverageRate = dailyAverages.reduce((sum, rate) => sum + rate, 0) / dailyAverages.length;

    return {
      kappaPerDay,
      kappaPerYear,
      halfLifeDays,
      autocorrelation,
      targetRateDecimal,
      dailyAverages, // Include for display
      numDays: dailyAverages.length,
      actualAverageRate,
    };
  }, [thirtyDayRates, targetRate]);

  // Calculate recommended max util fee based on volatility
  const recommendedMaxUtilFee = useMemo(() => {
    // Use 7-day realized volatility from the hook (returns-based calculation)
    if (sevenDayVolatility === null || !feeCalcMinFee || !feeCalcRiskPremium) {
      return null;
    }

    const minFee = parseFloat(feeCalcMinFee) / 100; // Convert percentage to decimal
    const riskPremium = parseFloat(feeCalcRiskPremium);

    if (isNaN(minFee) || isNaN(riskPremium)) return null;

    // Convert volatility from percentage to decimal (sevenDayVolatility is already scaled to 7 days)
    const volatilityDecimal = sevenDayVolatility / 100;

    // Duration scaling factor (square root of time rule)
    // The volatility is already for 7 days, so we need to scale it to the swap duration
    const sevenDays = 7;
    const durationScaling = Math.sqrt(swapDurationDays / sevenDays);

    // Calculate max fee: minFee + (7-day volatility × durationScaling × riskPremium)
    const maxFee = minFee + volatilityDecimal * durationScaling * riskPremium;

    return {
      maxFee,
      volatility: volatilityDecimal,
      sevenDayVolatility, // Keep original for display
      durationScaling,
      minFee,
      riskPremium,
    };
  }, [sevenDayVolatility, swapDurationDays, feeCalcMinFee, feeCalcRiskPremium]);

  return (
    <div className="container mx-auto px-4 py-8">
      <h1 className="text-4xl font-bold mb-8">Swap P&L Calculator</h1>

      {/* LP Liquidity Calculator */}
      <div className="card bg-base-100 shadow-xl mb-6">
        <div className="card-body">
          <h2 className="card-title text-xl mb-4">LP Liquidity Calculator</h2>
          <p className="text-sm text-gray-600 mb-4">
            Calculate how much available liquidity a given LP collateral amount would provide for the selected market.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-end">
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">LP Collateral (USDC)</span>
              </label>
              <input
                type="number"
                placeholder="100"
                className="input input-bordered w-full"
                value={lpCollateralAmount}
                onChange={e => setLpCollateralAmount(e.target.value)}
              />
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Available Liquidity</span>
              </label>
              <div className="input input-bordered w-full flex items-center bg-base-200">
                {isCalculatingLiquidity ? (
                  <span className="loading loading-spinner loading-sm"></span>
                ) : calculatedLiquidity !== null ? (
                  <span className="font-semibold">
                    {new Intl.NumberFormat("en-US", {
                      style: "currency",
                      currency: "USD",
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    }).format(Number(calculatedLiquidity) / 1e6)}
                  </span>
                ) : (
                  <span className="text-gray-400">--</span>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="card bg-base-100 shadow-xl">
        <div className="card-body">
          <h2 className="card-title text-2xl mb-4">Swap P&L Model</h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Market</span>
              </label>
              <select
                className="select select-bordered w-full"
                value={selectedMarketId}
                onChange={e => setSelectedMarketId(e.target.value)}
              >
                {!selectedMarketId && <option value="">Select a market...</option>}
                {activeMarketsWithIds && activeMarketsWithIds.length > 0 ? (
                  activeMarketsWithIds.map(
                    ({ market: marketData, marketId }: { market: MarketData; marketId: string }) => {
                      const oracleDescription =
                        descriptions[marketData.referenceRateOracle]?.description || "Loading...";
                      const swapTermFormatted = formatValue("swapTerm", marketData.swapTerm);
                      const swapType = marketData.rateType === 0 ? "FIXED" : "VARIABLE";
                      const displayText = `${swapTermFormatted} ${swapType} - ${oracleDescription}`;

                      return (
                        <option key={marketId} value={marketId}>
                          {displayText}
                        </option>
                      );
                    },
                  )
                ) : (
                  <option disabled>Loading markets...</option>
                )}
              </select>
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Swap Duration (Days)</span>
              </label>
              <select
                className="select select-bordered w-full"
                value={swapDurationDays}
                onChange={e => setSwapDurationDays(Number(e.target.value))}
              >
                {[1, 2, 3, 4, 5, 6, 7].map(days => (
                  <option key={days} value={days}>
                    {days} {days === 1 ? "day" : "days"}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Notional Amount (USDC)</span>
              </label>
              <input
                type="text"
                placeholder="100,000"
                className="input input-bordered w-full"
                value={notionalAmountDisplay}
                onChange={e => handleNotionalAmountChange(e.target.value)}
                onBlur={handleNotionalAmountBlur}
                onFocus={handleNotionalAmountFocus}
              />
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Market Liquidity (USDC)</span>
              </label>
              <input
                type="text"
                placeholder="5,000,000"
                className="input input-bordered w-full"
                value={marketLiquidityDisplay}
                onChange={e => handleMarketLiquidityChange(e.target.value)}
                onBlur={handleMarketLiquidityBlur}
                onFocus={handleMarketLiquidityFocus}
              />
            </div>
          </div>

          {/* Utilization Fee Parameters */}
          <div className="divider">Utilization Fee Parameters</div>
          <p className="text-sm text-gray-600 mb-4">
            Fee calculation: Linear below kink point, quadratic growth above kink (matching on-chain SwapFormulas).
          </p>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Utilization (%)</span>
                <span className="label-text-alt">
                  {parseFloat(utilization) <= parseFloat(kinkUtilization) ? "Linear region" : "Quadratic region"}
                </span>
              </label>
              <input
                type="number"
                step="1"
                min="0"
                max="100"
                placeholder="50"
                className="input input-bordered w-full"
                value={utilization}
                onChange={e => setUtilization(e.target.value)}
              />
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Fee Slope (%)</span>
                <span className="label-text-alt">Linear fee rate per unit utilization</span>
              </label>
              <input
                type="number"
                step="0.1"
                placeholder="2.0"
                className="input input-bordered w-full"
                value={utilFeeSlope}
                onChange={e => setUtilFeeSlope(e.target.value)}
              />
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Kink Utilization (%)</span>
                <span className="label-text-alt">Point where quadratic growth begins</span>
              </label>
              <input
                type="number"
                step="1"
                min="1"
                max="99"
                placeholder="90"
                className="input input-bordered w-full"
                value={kinkUtilization}
                onChange={e => setKinkUtilization(e.target.value)}
              />
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Max Kink Fee (%)</span>
                <span className="label-text-alt">Max additional fee above kink</span>
              </label>
              <input
                type="number"
                step="0.5"
                placeholder="10.0"
                className="input input-bordered w-full"
                value={maxKinkFee}
                onChange={e => setMaxKinkFee(e.target.value)}
              />
            </div>

            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Risk Premium (%)</span>
                <span className="label-text-alt">Added to swap rate</span>
              </label>
              <input
                type="number"
                step="0.1"
                placeholder="0.5"
                className="input input-bordered w-full"
                value={riskPremium}
                onChange={e => setRiskPremium(e.target.value)}
              />
            </div>
          </div>

          <div className="divider">P&L Analysis</div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* Floating Rate Position */}
            <div className="card bg-base-200">
              <div className="card-body">
                <h3 className="card-title text-lg">Pay Floating Rate</h3>
                <div className="space-y-2">
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Floating Rate (spot):</span>
                    <span className="font-semibold">
                      {floatingLoading ? "Loading..." : floatingRateFormatted || "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Fixed Rate (1d avg):</span>
                    <span className="font-semibold">{fixedLoading ? "Loading..." : fixedRateFormatted || "N/A"}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Utilization Fee:</span>
                    <span className="font-semibold">{formatUtilizationFee()}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Risk Premium:</span>
                    <span className="font-semibold">{riskPremium}%</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600 font-semibold">Total Fees:</span>
                    <span className="font-semibold">
                      {utilizationFee !== null ? ((utilizationFee + riskPremiumDecimal) * 100).toFixed(2) + "%" : "N/A"}
                    </span>
                  </div>
                  <div className="divider my-2"></div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Required Collateral:</span>
                    <span className="font-semibold">
                      {isLoadingCollateral ? "..." : `$${formatRequiredCollateral()}`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm font-semibold">Expected P&L:</span>
                    <span
                      className={`text-lg font-bold ${payFloatingPnL && payFloatingPnL >= 0 ? "text-success" : "text-error"}`}
                    >
                      {formatPnL(payFloatingPnL)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Return on Collateral:</span>
                    <span
                      className={`font-semibold ${payFloatingPnL && payFloatingPnL >= 0 ? "text-success" : "text-error"}`}
                    >
                      {formatPercentageReturn(payFloatingPnL)}
                    </span>
                  </div>
                </div>
              </div>
            </div>

            {/* Fixed Rate Position */}
            <div className="card bg-base-200">
              <div className="card-body">
                <h3 className="card-title text-lg">Pay Fixed Rate</h3>
                <div className="space-y-2">
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Floating Rate (spot):</span>
                    <span className="font-semibold">
                      {floatingLoading ? "Loading..." : floatingRateFormatted || "N/A"}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Fixed Rate (1d avg):</span>
                    <span className="font-semibold">{fixedLoading ? "Loading..." : fixedRateFormatted || "N/A"}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Utilization Fee:</span>
                    <span className="font-semibold">{formatUtilizationFee()}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Risk Premium:</span>
                    <span className="font-semibold">{riskPremium}%</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600 font-semibold">Total Fees:</span>
                    <span className="font-semibold">
                      {utilizationFee !== null ? ((utilizationFee + riskPremiumDecimal) * 100).toFixed(2) + "%" : "N/A"}
                    </span>
                  </div>
                  <div className="divider my-2"></div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Required Collateral:</span>
                    <span className="font-semibold">
                      {isLoadingCollateral ? "..." : `$${formatRequiredCollateral()}`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm font-semibold">Expected P&L:</span>
                    <span
                      className={`text-lg font-bold ${payFixedPnL && payFixedPnL >= 0 ? "text-success" : "text-error"}`}
                    >
                      {formatPnL(payFixedPnL)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-sm text-gray-600">Return on Collateral:</span>
                    <span
                      className={`font-semibold ${payFixedPnL && payFixedPnL >= 0 ? "text-success" : "text-error"}`}
                    >
                      {formatPercentageReturn(payFixedPnL)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="alert alert-info mt-6">
            <svg
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              className="stroke-current shrink-0 w-6 h-6"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth="2"
                d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              ></path>
            </svg>
            <span>
              The P&L Analysis above uses current spot rates to estimate expected returns. The Statistical Analysis
              below shows potential outcomes based on 7-day historical rate volatility.
            </span>
          </div>

          {/* Statistical Analysis Tables */}
          {statisticalScenarios && (
            <>
              <div className="divider mt-8">Statistical P&L Analysis (7-Day Historical Data)</div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Pay Floating Scenarios */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-4">Pay Floating Rate Scenarios</h3>
                    <div className="overflow-x-auto">
                      <table className="table table-sm">
                        <thead>
                          <tr>
                            <th>Scenario</th>
                            <th className="text-right">Floating Rate</th>
                            <th className="text-right">Spread</th>
                            <th className="text-right">P&L</th>
                            <th className="text-right">Yield</th>
                          </tr>
                        </thead>
                        <tbody>
                          {statisticalScenarios.map((scenario, index) => (
                            <tr key={index} className={scenario.label === "Mean" ? "font-bold" : ""}>
                              <td>{scenario.label}</td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }).format(scenario.floatingRate)}
                              </td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFloatingSpread)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFloatingPnL >= 0 ? "text-success" : "text-error"}`}
                              >
                                {formatPnL(scenario.payFloatingPnL)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFloatingYield >= 0 ? "text-success" : "text-error"}`}
                              >
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFloatingYield)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                {/* Pay Fixed Scenarios */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-4">Pay Fixed Rate Scenarios</h3>
                    <div className="overflow-x-auto">
                      <table className="table table-sm">
                        <thead>
                          <tr>
                            <th>Scenario</th>
                            <th className="text-right">Floating Rate</th>
                            <th className="text-right">Spread</th>
                            <th className="text-right">P&L</th>
                            <th className="text-right">Yield</th>
                          </tr>
                        </thead>
                        <tbody>
                          {statisticalScenarios.map((scenario, index) => (
                            <tr key={index} className={scenario.label === "Mean" ? "font-bold" : ""}>
                              <td>{scenario.label}</td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }).format(scenario.floatingRate)}
                              </td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFixedSpread)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFixedPnL >= 0 ? "text-success" : "text-error"}`}
                              >
                                {formatPnL(scenario.payFixedPnL)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFixedYield >= 0 ? "text-success" : "text-error"}`}
                              >
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFixedYield)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>

              <div className="alert alert-warning mt-4">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="stroke-current shrink-0 h-6 w-6"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                <span>
                  Statistical scenarios are based on 7-day historical floating rate data (5-minute intervals) using
                  returns-based volatility (log returns). Scenarios are centered on the 7-day mean rate (assuming mean
                  reversion). Standard deviations (σ) represent potential rate movements scaled to your swap duration.
                  Approximately 68% of outcomes fall within ±1σ, 95% within ±2σ, and 99.7% within ±3σ. Current rate is
                  shown for comparison.
                </span>
              </div>
            </>
          )}

          {historicalLoading && (
            <div className="alert alert-info mt-8">
              <span>Loading 7-day historical data for statistical analysis...</span>
            </div>
          )}

          {/* 1-Day Statistical Analysis Tables */}
          {oneDayStatisticalScenarios && (
            <>
              <div className="divider mt-8">Statistical P&L Analysis (1-Day Historical Data)</div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Pay Floating Scenarios */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-4">Pay Floating Rate Scenarios</h3>
                    <div className="overflow-x-auto">
                      <table className="table table-sm">
                        <thead>
                          <tr>
                            <th>Scenario</th>
                            <th className="text-right">Floating Rate</th>
                            <th className="text-right">Spread</th>
                            <th className="text-right">P&L</th>
                            <th className="text-right">Yield</th>
                          </tr>
                        </thead>
                        <tbody>
                          {oneDayStatisticalScenarios.map((scenario, index) => (
                            <tr key={index} className={scenario.label === "Mean" ? "font-bold" : ""}>
                              <td>{scenario.label}</td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }).format(scenario.floatingRate)}
                              </td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFloatingSpread)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFloatingPnL >= 0 ? "text-success" : "text-error"}`}
                              >
                                {formatPnL(scenario.payFloatingPnL)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFloatingYield >= 0 ? "text-success" : "text-error"}`}
                              >
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFloatingYield)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                {/* Pay Fixed Scenarios */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-4">Pay Fixed Rate Scenarios</h3>
                    <div className="overflow-x-auto">
                      <table className="table table-sm">
                        <thead>
                          <tr>
                            <th>Scenario</th>
                            <th className="text-right">Floating Rate</th>
                            <th className="text-right">Spread</th>
                            <th className="text-right">P&L</th>
                            <th className="text-right">Yield</th>
                          </tr>
                        </thead>
                        <tbody>
                          {oneDayStatisticalScenarios.map((scenario, index) => (
                            <tr key={index} className={scenario.label === "Mean" ? "font-bold" : ""}>
                              <td>{scenario.label}</td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }).format(scenario.floatingRate)}
                              </td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFixedSpread)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFixedPnL >= 0 ? "text-success" : "text-error"}`}
                              >
                                {formatPnL(scenario.payFixedPnL)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFixedYield >= 0 ? "text-success" : "text-error"}`}
                              >
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFixedYield)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>

              <div className="alert alert-warning mt-4">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="stroke-current shrink-0 h-6 w-6"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                <span>
                  Statistical scenarios are based on 1-day historical floating rate data (5-minute intervals) using
                  returns-based volatility (log returns). Scenarios are centered on the 1-day mean rate (assuming mean
                  reversion). Standard deviations (σ) represent potential rate movements scaled to your swap duration.
                  Approximately 68% of outcomes fall within ±1σ, 95% within ±2σ, and 99.7% within ±3σ. Current rate is
                  shown for comparison.
                </span>
              </div>
            </>
          )}

          {oneDayHistoricalLoading && (
            <div className="alert alert-info mt-8">
              <span>Loading 1-day historical data for statistical analysis...</span>
            </div>
          )}

          {/* 30-Day Statistical Analysis Tables */}
          {thirtyDayStatisticalScenarios && (
            <>
              <div className="divider mt-8">Statistical P&L Analysis (30-Day Historical Data)</div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Pay Floating Scenarios */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-4">Pay Floating Rate Scenarios</h3>
                    <div className="overflow-x-auto">
                      <table className="table table-sm">
                        <thead>
                          <tr>
                            <th>Scenario</th>
                            <th className="text-right">Floating Rate</th>
                            <th className="text-right">Spread</th>
                            <th className="text-right">P&L</th>
                            <th className="text-right">Yield</th>
                          </tr>
                        </thead>
                        <tbody>
                          {thirtyDayStatisticalScenarios.map((scenario, index) => (
                            <tr key={index} className={scenario.label === "Mean" ? "font-bold" : ""}>
                              <td>{scenario.label}</td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }).format(scenario.floatingRate)}
                              </td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFloatingSpread)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFloatingPnL >= 0 ? "text-success" : "text-error"}`}
                              >
                                {formatPnL(scenario.payFloatingPnL)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFloatingYield >= 0 ? "text-success" : "text-error"}`}
                              >
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFloatingYield)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>

                {/* Pay Fixed Scenarios */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-4">Pay Fixed Rate Scenarios</h3>
                    <div className="overflow-x-auto">
                      <table className="table table-sm">
                        <thead>
                          <tr>
                            <th>Scenario</th>
                            <th className="text-right">Floating Rate</th>
                            <th className="text-right">Spread</th>
                            <th className="text-right">P&L</th>
                            <th className="text-right">Yield</th>
                          </tr>
                        </thead>
                        <tbody>
                          {thirtyDayStatisticalScenarios.map((scenario, index) => (
                            <tr key={index} className={scenario.label === "Mean" ? "font-bold" : ""}>
                              <td>{scenario.label}</td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }).format(scenario.floatingRate)}
                              </td>
                              <td className="text-right">
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFixedSpread)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFixedPnL >= 0 ? "text-success" : "text-error"}`}
                              >
                                {formatPnL(scenario.payFixedPnL)}
                              </td>
                              <td
                                className={`text-right font-semibold ${scenario.payFixedYield >= 0 ? "text-success" : "text-error"}`}
                              >
                                {new Intl.NumberFormat("en-US", {
                                  style: "percent",
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                  signDisplay: "always",
                                }).format(scenario.payFixedYield)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              </div>

              <div className="alert alert-warning mt-4">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  className="stroke-current shrink-0 h-6 w-6"
                  fill="none"
                  viewBox="0 0 24 24"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                  />
                </svg>
                <span>
                  Statistical scenarios are based on 30-day historical floating rate data (1-hour intervals) using
                  returns-based volatility (log returns). Scenarios are centered on the 30-day mean rate (assuming mean
                  reversion). Standard deviations (σ) represent potential rate movements scaled to your swap duration.
                  Approximately 68% of outcomes fall within ±1σ, 95% within ±2σ, and 99.7% within ±3σ. Current rate is
                  shown for comparison.
                </span>
              </div>
            </>
          )}

          {thirtyDayHistoricalLoading && (
            <div className="alert alert-info mt-8">
              <span>Loading 30-day historical data for statistical analysis...</span>
            </div>
          )}

          {/* Volatility-Based Fee Calculator */}
          <div className="divider mt-8">Volatility-Based Fee Calculator</div>

          <div className="card bg-base-200 mt-6">
            <div className="card-body">
              <h3 className="card-title text-lg mb-4">Recommended Max Utilization Fee</h3>
              <p className="text-sm text-base-content/70 mb-4">
                Calculate the optimal maximum utilization fee based on 7-day realized volatility (5-minute intervals,
                returns-based calculation). Uses the hybrid model:{" "}
                <code className="text-xs">maxFee = minFee + (volatility₇ × √(term/7days) × riskPremium)</code>
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
                <div className="form-control w-full">
                  <label className="label">
                    <span className="label-text">Minimum Fee (%)</span>
                  </label>
                  <input
                    type="number"
                    placeholder="0.05"
                    step="0.01"
                    className="input input-bordered w-full"
                    value={feeCalcMinFee}
                    onChange={e => setFeeCalcMinFee(e.target.value)}
                  />
                  <label className="label">
                    <span className="label-text-alt">Base minimum fee (e.g., 0.05% = 5 bps)</span>
                  </label>
                </div>

                <div className="form-control w-full">
                  <label className="label">
                    <span className="label-text">Risk Premium Multiplier</span>
                  </label>
                  <input
                    type="number"
                    placeholder="1.5"
                    step="0.1"
                    className="input input-bordered w-full"
                    value={feeCalcRiskPremium}
                    onChange={e => setFeeCalcRiskPremium(e.target.value)}
                  />
                  <label className="label">
                    <span className="label-text-alt">Calibration parameter (typical: 1.0-2.0)</span>
                  </label>
                </div>
              </div>

              {recommendedMaxUtilFee && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {/* Results */}
                  <div className="card bg-base-300">
                    <div className="card-body">
                      <h4 className="font-semibold mb-3">Calculated Fee</h4>
                      <div className="stat">
                        <div className="stat-title">Recommended Max Util Fee</div>
                        <div className="stat-value text-primary text-3xl">
                          {new Intl.NumberFormat("en-US", {
                            style: "percent",
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          }).format(recommendedMaxUtilFee.maxFee)}
                        </div>
                        <div className="stat-desc mt-2">
                          {(recommendedMaxUtilFee.maxFee * 10000).toFixed(0)} basis points
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Breakdown */}
                  <div className="card bg-base-300">
                    <div className="card-body">
                      <h4 className="font-semibold mb-3">Calculation Breakdown</h4>
                      <div className="space-y-2 text-sm">
                        <div className="flex justify-between">
                          <span className="text-base-content/70">7-Day Volatility (σ₇):</span>
                          <span className="font-mono">
                            {new Intl.NumberFormat("en-US", {
                              style: "percent",
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            }).format(recommendedMaxUtilFee.volatility)}
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-base-content/70">Duration Scaling:</span>
                          <span className="font-mono">{recommendedMaxUtilFee.durationScaling.toFixed(4)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-base-content/70">Risk Premium:</span>
                          <span className="font-mono">{recommendedMaxUtilFee.riskPremium.toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-base-content/70">Min Fee:</span>
                          <span className="font-mono">
                            {new Intl.NumberFormat("en-US", {
                              style: "percent",
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2,
                            }).format(recommendedMaxUtilFee.minFee)}
                          </span>
                        </div>
                        <div className="divider my-1"></div>
                        <div className="flex justify-between font-semibold">
                          <span>Volatility Component:</span>
                          <span className="font-mono">
                            {new Intl.NumberFormat("en-US", {
                              style: "percent",
                              minimumFractionDigits: 4,
                              maximumFractionDigits: 4,
                            }).format(
                              recommendedMaxUtilFee.volatility *
                                recommendedMaxUtilFee.durationScaling *
                                recommendedMaxUtilFee.riskPremium,
                            )}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              <div className="alert alert-info mt-4">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  className="stroke-current shrink-0 w-6 h-6"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  ></path>
                </svg>
                <span className="text-sm">
                  <strong>Model:</strong> This uses a returns-based realized volatility calculation (log returns from
                  5-minute data over 7 days) scaled to your swap duration. Higher volatility = higher risk to LPs =
                  higher justified fees. Adjust the risk premium to calibrate for market competitiveness vs LP
                  profitability.
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Mean Reversion Speed Calculator */}
      <div className="card bg-base-100 shadow-xl mt-6">
        <div className="card-body">
          <h2 className="card-title text-2xl mb-4">Mean Reversion Speed Calculator</h2>
          <p className="text-sm text-gray-600 mb-4">
            Calculate the mean reversion speed (OU process parameter κ) based on 7-day historical data. This measures
            how quickly the floating rate tends to revert back to your target rate.
          </p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Target Rate (%)</span>
              </label>
              <input
                type="number"
                placeholder="4.5"
                step="0.01"
                className="input input-bordered w-full"
                value={targetRate}
                onChange={e => setTargetRate(e.target.value)}
              />
              <label className="label">
                <span className="label-text-alt">Expected mean reversion level (e.g., 4.5%)</span>
              </label>
            </div>
          </div>

          {meanReversionSpeed && !meanReversionSpeed.error && (
            <>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                {/* Kappa Per Day */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-2">Mean Reversion Speed (κ)</h3>
                    <div className="stat">
                      <div className="stat-title">Per Day</div>
                      <div className="stat-value text-primary text-2xl">
                        {meanReversionSpeed.kappaPerDay?.toFixed(4)}
                      </div>
                      <div className="stat-desc mt-2">day⁻¹</div>
                    </div>
                    <div className="stat mt-2">
                      <div className="stat-title">Per Year</div>
                      <div className="stat-value text-secondary text-xl">
                        {meanReversionSpeed.kappaPerYear?.toFixed(2)}
                      </div>
                      <div className="stat-desc">year⁻¹</div>
                    </div>
                  </div>
                </div>

                {/* Half-Life */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-2">Half-Life</h3>
                    <div className="stat">
                      <div className="stat-title">Time to 50% Reversion</div>
                      <div className="stat-value text-accent text-2xl">
                        {meanReversionSpeed.halfLifeDays?.toFixed(2)}
                      </div>
                      <div className="stat-desc mt-2">days</div>
                    </div>
                    <p className="text-xs text-base-content/70 mt-4">
                      Time for the rate deviation from target to reduce by half
                    </p>
                  </div>
                </div>

                {/* Details */}
                <div className="card bg-base-200">
                  <div className="card-body">
                    <h3 className="card-title text-lg mb-2">Calculation Details</h3>
                    <div className="space-y-2 text-sm">
                      <div className="flex justify-between">
                        <span className="text-base-content/70">Target Rate:</span>
                        <span className="font-mono">
                          {new Intl.NumberFormat("en-US", {
                            style: "percent",
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          }).format(meanReversionSpeed.targetRateDecimal || 0)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-base-content/70">Actual Avg Rate:</span>
                        <span className="font-mono">
                          {new Intl.NumberFormat("en-US", {
                            style: "percent",
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          }).format(meanReversionSpeed.actualAverageRate || 0)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-base-content/70">Autocorrelation (ρ₁):</span>
                        <span className="font-mono">{meanReversionSpeed.autocorrelation?.toFixed(4)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-base-content/70">Daily Averages:</span>
                        <span className="font-mono">{meanReversionSpeed.numDays} days</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-base-content/70">Source Data:</span>
                        <span className="font-mono">{thirtyDayRates?.length || 0} (1-hr)</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="alert alert-info mt-6">
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  className="stroke-current shrink-0 w-6 h-6"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth="2"
                    d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
                  ></path>
                </svg>
                <div className="text-sm">
                  <p className="font-semibold mb-1">Interpretation:</p>
                  <ul className="list-disc list-inside space-y-1">
                    <li>
                      <strong>Higher κ</strong> (faster reversion) = rates quickly return to target = lower uncertainty
                      = lower risk premium needed
                    </li>
                    <li>
                      <strong>Lower κ</strong> (slower reversion) = rates can drift from target = higher uncertainty =
                      higher risk premium needed
                    </li>
                    <li>
                      The mean reversion speed is calculated using the Ornstein-Uhlenbeck process: κ = -ln(ρ₁)/Δt, where
                      ρ₁ is the lag-1 autocorrelation of daily average rate deviations from the target rate
                    </li>
                  </ul>
                </div>
              </div>
            </>
          )}

          {meanReversionSpeed?.error && (
            <div className="alert alert-warning mt-4">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="stroke-current shrink-0 h-6 w-6"
                fill="none"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                />
              </svg>
              <div>
                <p className="font-semibold">{meanReversionSpeed.errorMessage}</p>
                <p className="text-sm mt-2">Autocorrelation (ρ₁) = {meanReversionSpeed.autocorrelation.toFixed(4)}</p>
                <p className="text-sm mt-1">
                  Try adjusting your target rate. The target should be close to where rates naturally tend to settle.
                </p>
              </div>
            </div>
          )}

          {!meanReversionSpeed && targetRate && !historicalLoading && (
            <div className="alert alert-warning mt-4">
              <svg
                xmlns="http://www.w3.org/2000/svg"
                className="stroke-current shrink-0 h-6 w-6"
                fill="none"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth="2"
                  d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"
                />
              </svg>
              <span>
                Unable to calculate mean reversion speed. Ensure there is sufficient historical data and the target rate
                is valid.
              </span>
            </div>
          )}

          {historicalLoading && (
            <div className="alert alert-info mt-4">
              <span>Loading historical data...</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default PnLCalculatorPage;
