"use client";

import { useEffect, useMemo, useState } from "react";
import { usePublicClient } from "wagmi";
import { useOracleDescriptionsContext } from "~~/contexts/OracleDescriptionsContext";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { API_BASE } from "~~/utils/apiBase";
import { MarketData, formatValue, useAllMarketIds, useAllMarketsData, useReferenceRate } from "~~/utils/swapMarkets";

export default function MarketPricingPage() {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { descriptions, fetchDescription } = useOracleDescriptionsContext();

  // Market selection state
  const [selectedMarketId, setSelectedMarketId] = useState<string>("");

  // User input states
  const [targetRate, setTargetRate] = useState<string>("5.0");
  const [swapDurationDays, setSwapDurationDays] = useState<string>("7");
  const [riskScalingCoefficient, setRiskScalingCoefficient] = useState<string>("1.5");

  // Fetch all markets
  const { data: allMarketIds } = useAllMarketIds();
  const { marketsData: allMarkets } = useAllMarketsData(allMarketIds || []);

  // Fetch oracle descriptions for all markets
  useEffect(() => {
    if (allMarkets && allMarketIds && allMarketIds.length > 0 && publicClient) {
      allMarkets.forEach((market: MarketData) => {
        if (market.referenceRateOracle) {
          fetchDescription(market.referenceRateOracle, publicClient);
        }
      });
    }
  }, [allMarkets, allMarketIds, publicClient, fetchDescription]);

  // Filter to USDC markets only (not paused)
  const usdcMarketsWithIds = useMemo(() => {
    if (!allMarkets || !allMarketIds) return [];

    const filtered = allMarkets
      .map((market: MarketData, index: number) => ({ market, marketId: allMarketIds[index] }))
      .filter(({ market }: { market: MarketData }) => {
        if (market.terminated) return false;

        // Filter for USDC token address (you may need to adjust this address)
        // Common USDC addresses:
        // Base: 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
        // Mainnet: 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
        const usdcAddresses = [
          "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // Base
          "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // Mainnet
        ];

        return usdcAddresses.some(addr => addr.toLowerCase() === market.swapToken.toLowerCase());
      });

    return filtered;
  }, [allMarkets, allMarketIds]);

  // Set default market on load
  useEffect(() => {
    if (usdcMarketsWithIds && usdcMarketsWithIds.length > 0 && !selectedMarketId) {
      setSelectedMarketId(usdcMarketsWithIds[0].marketId);
    }
  }, [usdcMarketsWithIds, selectedMarketId]);

  // Get selected market data
  const selectedMarket = useMemo(() => {
    if (!selectedMarketId || !usdcMarketsWithIds || usdcMarketsWithIds.length === 0) return null;
    const found = usdcMarketsWithIds.find(({ marketId }) => marketId === selectedMarketId);
    return found?.market || null;
  }, [selectedMarketId, usdcMarketsWithIds]);

  // Fetch current spot rate (r₀)
  const { referenceRateWad: spotRateRaw, isLoading: spotRateLoading } = useReferenceRate(
    selectedMarket?.referenceRateOracle,
    Number(targetNetwork.id),
  );

  const spotRate = useMemo(() => {
    if (!spotRateRaw) return null;
    return Number(spotRateRaw) / 1e18; // Convert from WAD to decimal
  }, [spotRateRaw]);

  const spotRateFormatted = useMemo(() => {
    if (spotRate === null) return null;
    return new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(spotRate);
  }, [spotRate]);

  // Fetch 30-day historical rates (hourly data) for mean reversion and volatility calculations
  const [historicalRates, setHistoricalRates] = useState<number[]>([]);
  const [historicalLoading, setHistoricalLoading] = useState(true);

  useEffect(() => {
    const fetchHistoricalRates = async () => {
      if (!selectedMarketId) return;

      try {
        setHistoricalLoading(true);
        setHistoricalRates([]); // Clear old data when market changes

        // Determine network
        let apiNetwork = "base";
        const networkId = Number(targetNetwork.id);
        if (networkId === 8453 || networkId === 84532) apiNetwork = "base";
        else if (networkId === 1) apiNetwork = "mainnet";
        else if (networkId === 42161) apiNetwork = "arbitrum";
        else if (networkId === 10) apiNetwork = "optimism";

        // Get data from 30 days ago
        const now = new Date();
        const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
        const startTime = new Date(now.getTime() - thirtyDaysMs);
        const beginstamp = startTime.toISOString();

        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", selectedMarketId);
        url.searchParams.append("beginstamp", beginstamp);
        url.searchParams.append("network", apiNetwork);
        url.searchParams.append("timeframe", "1h"); // Hourly intervals

        console.log("Fetching historical rates:", { selectedMarketId, network: apiNetwork, url: url.toString() });

        const response = await fetch(url.toString(), {
          method: "GET",
          headers: { "Content-Type": "application/json" },
        });

        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }

        const apiData = await response.json();

        console.log("API response:", { dataLength: apiData.data?.length || 0, hasData: !!apiData.data });

        if (apiData.data && apiData.data.length >= 1) {
          const rates = apiData.data.map((d: any) => d.reference_rate);
          console.log("Historical rates loaded:", {
            count: rates.length,
            first: rates[0],
            last: rates[rates.length - 1],
          });
          setHistoricalRates(rates);
        } else {
          console.log("No historical data available");
          setHistoricalRates([]);
        }
      } catch (error) {
        console.error("Error fetching 30-day historical rates:", error);
        setHistoricalRates([]);
      } finally {
        setHistoricalLoading(false);
      }
    };

    fetchHistoricalRates();
  }, [selectedMarketId, targetNetwork.id]);

  // Calculate mean reversion speed (κ - kappa)
  const meanReversionSpeed = useMemo(() => {
    console.log("Mean reversion calculation starting:", { historicalRatesCount: historicalRates?.length || 0 });

    if (!historicalRates || historicalRates.length < 2) {
      console.log("Insufficient historical data");
      return null;
    }

    // Convert hourly data to daily averages
    const hoursPerDay = 24;
    const dailyAverages: number[] = [];

    for (let i = 0; i < historicalRates.length; i += hoursPerDay) {
      const dayData = historicalRates.slice(i, i + hoursPerDay);
      if (dayData.length > 0) {
        const dayAverage = dayData.reduce((sum, rate) => sum + rate, 0) / dayData.length;
        dailyAverages.push(dayAverage);
      }
    }

    console.log("Daily averages computed:", { count: dailyAverages.length });

    // Need at least 2 days of data
    if (dailyAverages.length < 2) {
      console.log("Insufficient daily averages");
      return null;
    }

    // Step 1: Estimate the empirical long-run mean from historical data
    // Use the historical average as the implicit target rate for mean reversion estimation
    const empiricalTarget = dailyAverages.reduce((sum, r) => sum + r, 0) / dailyAverages.length;

    // Estimate mean reversion using AR(1) representation of OU process
    // Discrete-time AR(1) model: r_t = θ + φ(r_{t-1} - θ) + ε_t
    // where φ = e^(-κΔt), so κ = -ln(φ)/Δt
    // With Δt = 1 day: κ = -ln(φ)

    const currentDeviations: number[] = [];
    const laggedDeviations: number[] = [];

    for (let i = 1; i < dailyAverages.length; i++) {
      currentDeviations.push(dailyAverages[i] - empiricalTarget); // (r_t - θ_empirical)
      laggedDeviations.push(dailyAverages[i - 1] - empiricalTarget); // (r_{t-1} - θ_empirical)
    }

    if (currentDeviations.length < 2) return null;

    // Regression through origin: (r_t - θ) = φ·(r_{t-1} - θ)
    const n = currentDeviations.length;
    const sumXY = currentDeviations.reduce((sum, y, i) => sum + y * laggedDeviations[i], 0);
    const sumXX = laggedDeviations.reduce((sum, x) => sum + x * x, 0);

    if (Math.abs(sumXX) < 1e-10) {
      return {
        error: true,
        autocorrelation: null,
        errorMessage: "Rates show no deviation from target. Cannot estimate mean reversion.",
      };
    }

    const phi = sumXY / sumXX; // φ = autocorrelation coefficient

    console.log("Phi calculated:", { phi, empiricalTarget: (empiricalTarget * 100).toFixed(4) + "%", sumXY, sumXX });

    // Check if phi is in valid range for mean reversion (0 < φ < 1)
    if (phi <= 0) {
      // Negative autocorrelation - oscillating behavior
      console.log("Negative phi detected:", { phi });
      return {
        error: true,
        autocorrelation: phi,
        empiricalTarget, // Still return empirical target for reference
        errorMessage:
          "Negative autocorrelation detected. Rate oscillates around target rather than smoothly reverting.",
      };
    } else if (phi >= 1) {
      // φ ≥ 1 means deviations persist or amplify - cannot estimate valid mean reversion
      // However, we can still use the empirical target for simple averaging-based pricing
      console.log("Phi >= 1 detected (incomplete reversion cycle):", { phi });
      return {
        error: true,
        autocorrelation: phi,
        empiricalTarget, // Return empirical target so user can price based on historical average
        errorMessage: `Unable to estimate mean reversion (φ = ${phi.toFixed(3)} ≥ 1). This suggests recent market shock hasn't completed reversion cycle. Using historical average rate for pricing instead.`,
        useFallbackPricing: true, // Flag to use simple averaging instead of OU model
      };
    }

    const kappaPerDay = -Math.log(phi); // κ = -ln(φ) (guaranteed positive since 0 < φ < 1)

    // Debug logging
    console.log("Mean Reversion Debug:", {
      empiricalTarget: (empiricalTarget * 100).toFixed(4) + "%",
      phi,
      kappaPerDay,
      sampleSize: n,
      avgDeviation: laggedDeviations.reduce((sum, x) => sum + x, 0) / n,
      avgCurrentDeviation: currentDeviations.reduce((sum, y) => sum + y, 0) / n,
      dailyRates: dailyAverages.map(r => (r * 100).toFixed(4) + "%"),
      firstRate: (dailyAverages[0] * 100).toFixed(4) + "%",
      lastRate: (dailyAverages[dailyAverages.length - 1] * 100).toFixed(4) + "%",
    });

    if (kappaPerDay > 2) {
      return {
        error: true,
        autocorrelation: null,
        errorMessage: "Unrealistically fast mean reversion (κ > 2). Check target rate.",
      };
    }

    const halfLifeDays = Math.log(2) / kappaPerDay;

    // Calculate R² for diagnostic purposes
    const predictedDeviations = laggedDeviations.map(dev => phi * dev);
    const meanDeviation = currentDeviations.reduce((sum, c) => sum + c, 0) / n;
    const ssRes = currentDeviations.reduce((sum, actual, i) => sum + Math.pow(actual - predictedDeviations[i], 2), 0);
    const ssTot = currentDeviations.reduce((sum, actual) => sum + Math.pow(actual - meanDeviation, 2), 0);
    const rSquared = ssTot > 0 ? 1 - ssRes / ssTot : 0;

    return {
      kappaPerDay,
      halfLifeDays,
      rSquared,
      empiricalTarget, // Return the estimated long-run mean
      error: false,
    };
  }, [historicalRates]);

  // Calculate daily volatility from historical data (σ)
  // For mean-reverting processes, σ represents the instantaneous volatility of rate CHANGES
  const { volatility: dailyVolatility, isLoading: volatilityLoading } = useMemo(() => {
    if (!historicalRates || historicalRates.length < 2) {
      return { volatility: null, isLoading: !historicalRates };
    }

    // Convert hourly data to daily averages
    const hoursPerDay = 24;
    const dailyAverages: number[] = [];

    for (let i = 0; i < historicalRates.length; i += hoursPerDay) {
      const dayData = historicalRates.slice(i, i + hoursPerDay);
      if (dayData.length > 0) {
        const dayAverage = dayData.reduce((sum, rate) => sum + rate, 0) / dayData.length;
        dailyAverages.push(dayAverage);
      }
    }

    if (dailyAverages.length < 2) {
      return { volatility: null, isLoading: false };
    }

    // Calculate daily CHANGES in rate (not log returns)
    // For an OU process: dr = κ(θ - r)dt + σdW
    // We estimate σ from the standard deviation of daily changes
    const changes: number[] = [];
    for (let i = 1; i < dailyAverages.length; i++) {
      changes.push(dailyAverages[i] - dailyAverages[i - 1]);
    }

    if (changes.length < 2) {
      return { volatility: null, isLoading: false };
    }

    // Calculate standard deviation of daily changes
    const mean = changes.reduce((sum, c) => sum + c, 0) / changes.length;
    const squaredDiffs = changes.map(c => Math.pow(c - mean, 2));
    const variance = squaredDiffs.reduce((sum, sd) => sum + sd, 0) / changes.length;
    const dailyStdDev = Math.sqrt(variance);

    return { volatility: dailyStdDev, isLoading: false };
  }, [historicalRates]);

  // Calculate Expected Average Rate: E[TWAR] = θ + (r₀ − θ) × (1 − e^(−κT)) / (κT)
  const expectedAverageRate = useMemo(() => {
    if (spotRate === null || !targetRate || !swapDurationDays || !meanReversionSpeed) {
      return null;
    }

    // Use fallback pricing if mean reversion couldn't be estimated
    if (meanReversionSpeed.error) {
      if (meanReversionSpeed.useFallbackPricing && meanReversionSpeed.empiricalTarget) {
        // Simple fallback: use empirical target (historical average) as the expected rate
        return meanReversionSpeed.empiricalTarget;
      }
      return null;
    }

    if (typeof meanReversionSpeed.kappaPerDay !== "number") {
      return null;
    }

    const theta = parseFloat(targetRate) / 100; // θ (target rate)
    const r0 = spotRate; // r₀ (current spot rate)
    const kappa = meanReversionSpeed.kappaPerDay; // κ (mean reversion speed per day)
    const T = parseFloat(swapDurationDays); // T (swap duration in days)

    if (isNaN(theta) || isNaN(T) || T <= 0 || !kappa) return null;

    const exponent = -kappa * T;
    const eTerm = Math.exp(exponent);
    const numerator = 1 - eTerm;
    const denominator = kappa * T;

    const expectedRate = theta + (r0 - theta) * (numerator / denominator);

    return expectedRate;
  }, [spotRate, targetRate, swapDurationDays, meanReversionSpeed]);

  // Calculate Risk Premium: λ × σ × √((1 − e^(−2κT)) / 2κ)
  const riskPremium = useMemo(() => {
    if (dailyVolatility === null || !riskScalingCoefficient || !swapDurationDays || !meanReversionSpeed) {
      return null;
    }

    const lambda = parseFloat(riskScalingCoefficient); // λ (risk scaling coefficient)
    const sigma = dailyVolatility; // σ (daily volatility, not annualized)
    const T = parseFloat(swapDurationDays); // T (swap duration in days)

    if (isNaN(lambda) || isNaN(T) || T <= 0) return null;

    // Use fallback risk premium if mean reversion couldn't be estimated
    if (meanReversionSpeed.error) {
      if (meanReversionSpeed.useFallbackPricing) {
        // Simplified risk premium without mean reversion: λ × σ × √T
        // This assumes random walk (no mean reversion dampening)
        const premium = lambda * sigma * Math.sqrt(T);
        return premium;
      }
      return null;
    }

    if (typeof meanReversionSpeed.kappaPerDay !== "number") {
      return null;
    }

    const kappa = meanReversionSpeed.kappaPerDay; // κ (mean reversion speed per day)

    if (!kappa || kappa === 0) return null;

    const exponent = -2 * kappa * T;
    const eTerm = Math.exp(exponent);
    const numerator = 1 - eTerm;
    const denominator = 2 * kappa;
    const sqrtTerm = Math.sqrt(numerator / denominator);

    const premium = lambda * sigma * sqrtTerm;

    return premium;
  }, [dailyVolatility, riskScalingCoefficient, swapDurationDays, meanReversionSpeed]);

  // Calculate total fixed rate
  const totalFixedRate = useMemo(() => {
    if (expectedAverageRate === null || riskPremium === null) return null;
    return expectedAverageRate + riskPremium;
  }, [expectedAverageRate, riskPremium]);

  // Format helper
  const formatPercent = (value: number | null) => {
    if (value === null) return "--";
    return new Intl.NumberFormat("en-US", {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  };

  return (
    <div className="container mx-auto px-4 py-8">
      {/* Header */}
      <h1 className="text-4xl font-bold mb-8">Market Pricing Tool</h1>

      {/* Main Card */}
      <div className="card bg-base-100 shadow-xl">
        <div className="card-body">
          <h2 className="card-title text-2xl mb-4">Fixed Rate Derivation</h2>

          {/* Market Selection */}
          <div className="form-control w-full mb-6">
            <label className="label">
              <span className="label-text font-semibold">Select Market</span>
            </label>
            <select
              className="select select-bordered w-full"
              value={selectedMarketId}
              onChange={e => setSelectedMarketId(e.target.value)}
            >
              {!selectedMarketId && <option value="">Select a USDC market...</option>}
              {usdcMarketsWithIds && usdcMarketsWithIds.length > 0 ? (
                usdcMarketsWithIds.map(({ market: marketData, marketId }) => {
                  const oracleDescription = descriptions[marketData.referenceRateOracle]?.description || "Loading...";
                  const swapTermFormatted = formatValue("swapTerm", marketData.swapTerm);
                  const swapType = marketData.rateType === 0 ? "FIXED" : "VARIABLE";
                  const displayText = `${swapTermFormatted} ${swapType} - ${oracleDescription}`;
                  return (
                    <option key={marketId} value={marketId}>
                      {displayText}
                    </option>
                  );
                })
              ) : (
                <option disabled>Loading USDC markets...</option>
              )}
            </select>
          </div>

          {/* User Inputs */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
            {/* Target Rate */}
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Target Rate (θ)</span>
              </label>
              <div className="join w-full">
                <input
                  type="number"
                  step="0.01"
                  placeholder="5.0"
                  className="input input-bordered join-item flex-1"
                  value={targetRate}
                  onChange={e => setTargetRate(e.target.value)}
                />
                <span className="btn btn-neutral join-item">%</span>
              </div>
            </div>

            {/* Swap Duration */}
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Swap Duration (T)</span>
              </label>
              <div className="join w-full">
                <input
                  type="number"
                  step="1"
                  placeholder="7"
                  className="input input-bordered join-item flex-1"
                  value={swapDurationDays}
                  onChange={e => setSwapDurationDays(e.target.value)}
                />
                <span className="btn btn-neutral join-item">days</span>
              </div>
            </div>

            {/* Risk Scaling Coefficient */}
            <div className="form-control w-full">
              <label className="label">
                <span className="label-text">Risk Scaling Coefficient (λ)</span>
              </label>
              <input
                type="number"
                step="0.1"
                placeholder="1.5"
                className="input input-bordered w-full"
                value={riskScalingCoefficient}
                onChange={e => setRiskScalingCoefficient(e.target.value)}
              />
            </div>
          </div>

          <div className="divider">Market Data</div>

          {/* Market Data Display */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
            {/* Current Spot Rate */}
            <div className="stat bg-base-200 rounded-lg">
              <div className="stat-title">Current Spot Rate (r₀)</div>
              <div className="stat-value text-primary text-2xl">
                {spotRateLoading ? (
                  <span className="loading loading-spinner loading-md"></span>
                ) : (
                  spotRateFormatted || "--"
                )}
              </div>
              <div className="stat-desc">From reference rate oracle</div>
            </div>

            {/* Mean Reversion Speed */}
            <div className="stat bg-base-200 rounded-lg">
              <div className="stat-title">Mean Reversion Speed (κ)</div>
              <div className="stat-value text-primary text-2xl">
                {historicalLoading ? (
                  <span className="loading loading-spinner loading-md"></span>
                ) : meanReversionSpeed && !meanReversionSpeed.error && meanReversionSpeed.kappaPerDay ? (
                  <>
                    {meanReversionSpeed.kappaPerDay.toFixed(4)}
                    <span className="text-base ml-1">/ day</span>
                  </>
                ) : (
                  "--"
                )}
              </div>
              <div className="stat-desc">
                {meanReversionSpeed && !meanReversionSpeed.error && meanReversionSpeed.halfLifeDays ? (
                  <div
                    className="tooltip tooltip-right"
                    data-tip="Half-life: Time for rate deviation to decay by 50% | R²: How well the AR(1) model fits the data | Target: Historical 30-day average rate used for κ estimation"
                  >
                    <span className="cursor-help border-b border-dotted border-base-content/50">
                      Half-life: {meanReversionSpeed.halfLifeDays.toFixed(2)} days | R²:{" "}
                      {(meanReversionSpeed.rSquared * 100).toFixed(1)}% | Target:{" "}
                      {formatPercent(meanReversionSpeed.empiricalTarget)}
                    </span>
                  </div>
                ) : (
                  "Calculated from 30-day history"
                )}
              </div>
            </div>

            {/* Realized Rate Volatility */}
            <div className="stat bg-base-200 rounded-lg">
              <div className="stat-title">Daily Rate Volatility (σ)</div>
              <div className="stat-value text-primary text-2xl">
                {volatilityLoading ? (
                  <span className="loading loading-spinner loading-md"></span>
                ) : dailyVolatility !== null ? (
                  formatPercent(dailyVolatility)
                ) : (
                  "--"
                )}
              </div>
              <div className="stat-desc">Std dev of daily rate changes (30d)</div>
            </div>
          </div>

          {/* Error Messages and Info */}
          {meanReversionSpeed && meanReversionSpeed.error && (
            <div className={`alert mb-6 ${meanReversionSpeed.useFallbackPricing ? "alert-info" : "alert-warning"}`}>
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
                <div className="font-semibold">{meanReversionSpeed.errorMessage}</div>
                {meanReversionSpeed.useFallbackPricing && meanReversionSpeed.empiricalTarget && (
                  <div className="text-sm mt-2">
                    <strong>Historical Average Rate:</strong> {(meanReversionSpeed.empiricalTarget * 100).toFixed(4)}%
                    <br />
                    Using this as baseline for pricing estimates.
                  </div>
                )}
                {!meanReversionSpeed.useFallbackPricing && (
                  <div className="text-sm mt-1">
                    Try adjusting the target rate or check if historical data shows mean-reverting behavior.
                  </div>
                )}
              </div>
            </div>
          )}

          {!historicalLoading && !meanReversionSpeed && (
            <div className="alert alert-info mb-6">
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
                />
              </svg>
              <span>
                Unable to calculate mean reversion parameters. This may occur if there is insufficient historical data
                or the target rate is far from observed rates.
              </span>
            </div>
          )}

          <div className="divider">Calculated Fixed Rate</div>

          {/* Results Display */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
            {/* Expected Average Rate */}
            <div className="card bg-base-200">
              <div className="card-body">
                <h3 className="card-title text-lg">Expected Average Rate</h3>
                <div className="text-3xl font-bold text-success">
                  {expectedAverageRate !== null ? formatPercent(expectedAverageRate) : "--"}
                </div>
                <p className="text-sm text-gray-500 mt-2">E[TWAR] = θ + (r₀ − θ) × (1 − e^(−κT)) / (κT)</p>
              </div>
            </div>

            {/* Risk Premium */}
            <div className="card bg-base-200">
              <div className="card-body">
                <h3 className="card-title text-lg">Risk Premium</h3>
                <div className="text-3xl font-bold text-warning">
                  {riskPremium !== null ? formatPercent(riskPremium) : "--"}
                </div>
                {meanReversionSpeed?.error && meanReversionSpeed?.useFallbackPricing ? (
                  <p className="text-sm text-gray-500 mt-2">
                    λ × σ × √T <span className="text-xs">(no mean reversion)</span>
                  </p>
                ) : (
                  <p className="text-sm text-gray-500 mt-2">λ × σ × √((1 − e^(−2κT)) / 2κ)</p>
                )}
              </div>
            </div>

            {/* Total Fixed Rate */}
            <div className="card bg-primary text-primary-content">
              <div className="card-body">
                <h3 className="card-title text-lg">Total Fixed Rate</h3>
                <div className="text-3xl font-bold">
                  {totalFixedRate !== null ? formatPercent(totalFixedRate) : "--"}
                </div>
                <p className="text-sm mt-2">Expected Average + Risk Premium</p>
              </div>
            </div>
          </div>

          {/* Info Alert */}
          <div className="alert alert-info">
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
              />
            </svg>
            <div>
              <p className="font-semibold">How this works:</p>
              <p className="text-sm mt-1">
                The tool derives a fixed rate based on mean-reverting rate dynamics. The expected average rate assumes
                rates follow an Ornstein-Uhlenbeck process reverting to the target rate. The risk premium compensates
                for rate volatility over the swap duration, scaled by your chosen risk coefficient.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
