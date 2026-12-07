"use client";

import { useEffect, useState } from "react";
import {
  AaveV3Arbitrum,
  AaveV3Base,
  AaveV3Ethereum,
  AaveV3Optimism,
  AaveV3Polygon,
  AaveV3Sepolia,
} from "@bgd-labs/aave-address-book";
import { ethers } from "ethers";
import type { NextPage } from "next";
import { usePublicClient } from "wagmi";
import * as chains from "wagmi/chains";
import { useScaffoldReadContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription as useOracleDescriptionHook } from "~~/hooks/scaffold-eth/useOracleDescription";
import { API_BASE } from "~~/utils/apiBase";
import { useAllMarketsData, useReferenceRate } from "~~/utils/swapMarkets";

// import { getMetadata } from "~~/utils/scaffold-eth/getMetadata";

const AAVE_PROTOCOL_DATA_PROVIDER_ABI = [
  "function getReserveData(address asset) view returns (uint256 currentLiquidityRate, uint256 currentStableBorrowRate, uint256 currentVariableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex, uint40 lastUpdateTimestamp, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint256 id)",
];

// Note: metadata export is not allowed in client components
// export const metadata = getMetadata({
//   title: "Debug Contracts",
//   description: "Debug your deployed 🏗 Scaffold-ETH 2 contracts in an easy way",
// });

// const rockoAPI = "https://api.kairosswap.com";
const baseRpcUrl = "https://base.llamarpc.com";

const getOracleRate = async (oracleAddress: string, chainId: number): Promise<bigint> => {
  try {
    if (!oracleAddress || !chainId) {
      console.error("oracleAddress and chainId are required for oracle rate fetching");
      return 0n;
    }

    const rpcUrl = baseRpcUrl;
    if (!rpcUrl) {
      console.error(`No RPC URL for chainId: ${chainId}`);
      return 0n;
    }

    console.log(`Fetching oracle rate from: ${oracleAddress} on chainId: ${chainId}`);

    const provider = new ethers.JsonRpcProvider(rpcUrl, chainId);

    // ABI for IKairosRateOracle interface
    const oracleABI = [
      "function getRate() view returns (int256 rate, bool isValid)",
      "function decimals() view returns (uint8)",
    ];

    const contract = new ethers.Contract(oracleAddress, oracleABI, provider);

    // Call getRate - returns (int256 rate, bool isValid)
    const [rate, isValid] = await contract.getRate();

    if (!isValid) {
      console.warn(`Oracle rate is not valid for address: ${oracleAddress}`);
      return 0n;
    }

    const rateBigInt = BigInt(rate.toString());

    // Get decimals to handle scaling
    let decimals = 18; // Default to 18 decimals
    try {
      decimals = await contract.decimals();
    } catch (error) {
      console.warn(`Failed to get decimals for oracle ${oracleAddress}, using default 18: ${error}`);
    }

    // Convert to WAD format (18 decimals) if needed
    let rateInWad: bigint;
    if (decimals > 18) {
      // Scale down from higher precision
      rateInWad = rateBigInt / BigInt(10 ** (decimals - 18));
    } else if (decimals < 18) {
      // Scale up from lower precision
      rateInWad = rateBigInt * BigInt(10 ** (18 - decimals));
    } else {
      // Already 18 decimals
      rateInWad = rateBigInt;
    }

    console.log(`Oracle rate (raw): ${rateBigInt.toString()}`);
    console.log(`Oracle rate (wad): ${rateInWad.toString()}`);
    console.log(`Oracle rate (percentage): ${Number(rateInWad) / 1e16}%`);

    return rateInWad;
  } catch (error: any) {
    console.error(`Failed to fetch oracle rate for ${oracleAddress} on chainId ${chainId}: ${error.message}`);
    return 0n;
  }
};

async function getAaveProtocolRate(chainId?: number): Promise<bigint> {
  try {
    if (!chainId) {
      console.error("chainId is required for Aave rate fetching");
      return 0n;
    }

    // Get Aave contract addresses via a static map
    const aaveByChain: Record<number, { dataProvider: string; usdc: string }> = {
      [chains.mainnet.id]: {
        dataProvider: AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
        usdc: AaveV3Ethereum.ASSETS.USDC.UNDERLYING,
      },
      [chains.sepolia.id]: {
        dataProvider: AaveV3Sepolia.AAVE_PROTOCOL_DATA_PROVIDER,
        usdc: AaveV3Sepolia.ASSETS.USDC.UNDERLYING,
      },
      [chains.base.id]: {
        dataProvider: AaveV3Base.AAVE_PROTOCOL_DATA_PROVIDER,
        usdc: AaveV3Base.ASSETS.USDC.UNDERLYING,
      },
      [chains.arbitrum.id]: {
        dataProvider: AaveV3Arbitrum.AAVE_PROTOCOL_DATA_PROVIDER,
        usdc: AaveV3Arbitrum.ASSETS.USDC.UNDERLYING,
      },
      [chains.optimism.id]: {
        dataProvider: AaveV3Optimism.AAVE_PROTOCOL_DATA_PROVIDER,
        usdc: AaveV3Optimism.ASSETS.USDC.UNDERLYING,
      },
      [chains.polygon.id]: {
        dataProvider: AaveV3Polygon.AAVE_PROTOCOL_DATA_PROVIDER,
        usdc: AaveV3Polygon.ASSETS.USDC.UNDERLYING,
      },
    };

    const aave = aaveByChain[chainId];
    if (!aave) {
      console.error(`Unsupported chainId for Aave: ${chainId}`);
      return 0n;
    }
    const dataProviderAddress = aave.dataProvider;
    const usdcAddress = aave.usdc;

    const rpcUrl = baseRpcUrl;
    if (!rpcUrl) {
      console.error(`No RPC URL for chainId: ${chainId}`);
      return 0n;
    }

    console.log(`Fetching Aave rate from chainId: ${chainId}`);
    console.log(`Data Provider: ${dataProviderAddress}, USDC: ${usdcAddress}`);

    const provider = new ethers.JsonRpcProvider(rpcUrl, chainId);
    const contract = new ethers.Contract(dataProviderAddress, AAVE_PROTOCOL_DATA_PROVIDER_ABI, provider);

    // Call getReserveData - variableBorrowRate is at index 6
    const reserveData = await contract.getReserveData(usdcAddress);
    const variableBorrowRate = BigInt(reserveData[6].toString());

    // Convert from ray (1e27) to percentage wad (1e16)
    // Aave rates are in ray format (1e27) but represent percentage with 25 decimal places
    // We need to convert to percentage wad format (1e16) like other fetchers
    const rateInWad = (variableBorrowRate * BigInt(1e16)) / BigInt(1e25);

    console.log(`Aave variableBorrowRate (ray): ${variableBorrowRate.toString()}`);
    console.log(`Aave rate (wad): ${rateInWad.toString()}`);
    console.log(`Aave rate (percentage): ${Number(rateInWad) / 1e16}%`);

    return rateInWad;
  } catch (error: any) {
    console.error(`Failed to fetch Aave rate for chainId ${chainId}: ${error.message}`);
    return 0n;
  }
}

const getSwapDBvalue = async (): Promise<{ wadValue: bigint; rawValue: string }> => {
  try {
    const network = "base";
    const timeframe = "5m";
    const marketId = "0x03b795af8e4a9d02c65e6d4e371e06047235f8111a415410ac1e213f8b09d674";

    // Use the exact same format as the working query
    // ISO timestamp format that works with the API
    const now = new Date();
    const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const beginstamp = yesterday.toISOString(); // Format: 2025-10-16T16:11:49.473Z

    console.log(`Using ISO timestamp beginstamp: ${beginstamp}`);

    console.log(`Fetching swap DB value for market: ${marketId} on network: ${network}`);

    const url = new URL(`${API_BASE}/historical_swap_rates`);
    url.searchParams.append("market_id", marketId);
    url.searchParams.append("beginstamp", beginstamp);
    url.searchParams.append("network", network);
    url.searchParams.append("timeframe", timeframe);

    console.log(`API URL: ${url.toString()}`);
    console.log(`Beginstamp being sent: ${beginstamp}`);

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
      },
    });

    console.log(`Response status: ${response.status}`);

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`API Error: ${response.status} - ${errorText}`);
      throw new Error(`HTTP error! status: ${response.status} - ${errorText}`);
    }

    const apiData = await response.json();
    console.log(`API Response:`, apiData);

    if (!apiData.data || apiData.data.length === 0) {
      console.warn("No swap rate data found in database");
      return { wadValue: 0n, rawValue: "0" };
    }

    // Get the most recent data (last entry in the array)
    const mostRecentData = apiData.data[apiData.data.length - 1];

    // Use reference_rate since swap_rate is 0 in the data
    const referenceRate = mostRecentData.reference_rate;
    const swapRate = mostRecentData.swap_rate;

    // Use reference_rate since swap_rate is 0 in the data
    const rateToUse = swapRate > 0 ? swapRate : referenceRate; // Use swap_rate if available, otherwise reference_rate
    const swapRateBigInt = BigInt(Math.floor(Number(rateToUse) * 1e16)); // Convert to WAD format

    console.log(`Most recent reference rate from DB: ${referenceRate}`);
    console.log(`Most recent swap rate from DB: ${swapRate}`);
    console.log(`Using rate: ${rateToUse} (${swapRate > 0 ? "swap_rate" : "reference_rate"})`);
    console.log(`Rate (WAD): ${swapRateBigInt.toString()}`);
    console.log(`Rate (percentage): ${Number(rateToUse) * 100}%`);

    return { wadValue: swapRateBigInt, rawValue: rateToUse.toString() };
  } catch (error: any) {
    console.error(`Failed to fetch swap DB value: ${error.message}`);
    return { wadValue: 0n, rawValue: "0" };
  }
};

const getAssetDBvalue = async (): Promise<{ wadValue: bigint; rawValue: string }> => {
  try {
    const network = "base";
    const protocol = "aave";
    const loanAsset = "USDC";

    console.log(`Fetching asset DB value for network: ${network}, protocol: ${protocol}, asset: ${loanAsset}`);

    // NOTE: /current_apr is a legacy Rocko endpoint not served by the current Kairos API.
    const url = new URL(`${API_BASE}/current_apr`);
    url.searchParams.append("network", network);
    url.searchParams.append("protocol", protocol);
    url.searchParams.append("borrowAsset", loanAsset);

    const response = await fetch(url.toString(), {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const apiData = await response.json();

    if (!apiData.borrow_apr) {
      console.warn("No asset APR data found in database");
      return { wadValue: 0n, rawValue: "0" };
    }

    const borrowApr = apiData.borrow_apr;

    // The borrow_apr is a decimal like 0.06988280993933962 = 6.988280993933962%
    // Just multiply by 100 to get the percentage, and convert to WAD format
    const percentage = Number(borrowApr) * 100; // Convert to percentage
    const borrowAprBigInt = BigInt(Math.floor(Number(borrowApr) * 1e16)); // Convert to WAD format

    console.log(`Latest Aave borrow APR from DB: ${borrowApr}`);
    console.log(`Borrow APR (percentage): ${percentage}%`);
    console.log(`Borrow APR (WAD): ${borrowAprBigInt.toString()}`);
    console.log(`Fetch time: ${apiData.fetch_time}`);

    return { wadValue: borrowAprBigInt, rawValue: borrowApr.toString() };
  } catch (error: any) {
    console.error(`Failed to fetch asset DB value: ${error.message}`);
    return { wadValue: 0n, rawValue: "0" };
  }
};

const ORACLES = [
  {
    name: "Aave",
    kairosOracle: () => getOracleRate("0x6da16D5A9A1d5Cc52bBAA583bE0b02871a391d39", chains.base.id),
    protocolRate: () => getAaveProtocolRate(chains.base.id),
    swapDBvalue: () => getSwapDBvalue(),
    assetDBvalue: () => getAssetDBvalue(),
  },
];

const OracleHealthCard = ({ address, marketId }: { address: string; marketId: string }) => {
  const { targetNetwork } = useTargetNetwork();
  const publicClient = usePublicClient();

  const [maxAgeSec, setMaxAgeSec] = useState<bigint | undefined>(undefined);
  const [updatedAt, setUpdatedAt] = useState<bigint | undefined>(undefined);
  const [isLoadingOracleData, setIsLoadingOracleData] = useState(true);

  // Use the proper hook for description
  const { oracleDescription, isLoadingDescription } = useOracleDescriptionHook(address);

  // Use the existing useReferenceRate hook for getRate()
  const { referenceRateWad, isLoading: rateLoading } = useReferenceRate(address, targetNetwork.id);

  // Fetch maxAgeSec and _updatedAt using publicClient
  useEffect(() => {
    const fetchOracleData = async () => {
      if (!publicClient || !address) {
        setIsLoadingOracleData(false);
        return;
      }

      try {
        setIsLoadingOracleData(true);

        const genericOracleAbi = [
          {
            inputs: [],
            name: "maxAgeSec",
            outputs: [{ internalType: "uint256", name: "", type: "uint256" }],
            stateMutability: "view",
            type: "function",
          },
          {
            inputs: [],
            name: "_updatedAt",
            outputs: [{ internalType: "uint256", name: "", type: "uint256" }],
            stateMutability: "view",
            type: "function",
          },
        ];

        const [maxAgeResult, updatedAtResult] = await Promise.all([
          publicClient.readContract({
            address: address as `0x${string}`,
            abi: genericOracleAbi,
            functionName: "maxAgeSec",
            args: [],
          }),
          publicClient.readContract({
            address: address as `0x${string}`,
            abi: genericOracleAbi,
            functionName: "_updatedAt",
            args: [],
          }),
        ]);

        setMaxAgeSec(maxAgeResult as bigint);
        setUpdatedAt(updatedAtResult as bigint);
      } catch (error) {
        console.error(`Failed to fetch oracle data for ${address}:`, error);
        setMaxAgeSec(undefined);
        setUpdatedAt(undefined);
      } finally {
        setIsLoadingOracleData(false);
      }
    };

    fetchOracleData();
  }, [address, publicClient]);

  // Format the rate as a percentage (same as PredictionCard)
  const rateFormatted = referenceRateWad
    ? new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Number(referenceRateWad) / 10 ** 18)
    : null;

  // Calculate if the oracle is stale
  const isStale =
    updatedAt !== undefined && maxAgeSec !== undefined && updatedAt > 0n
      ? BigInt(Math.floor(Date.now() / 1000)) - updatedAt > maxAgeSec
      : false;

  // Format timestamps
  const updatedAtDate = updatedAt && updatedAt > 0n ? new Date(Number(updatedAt) * 1000) : null;
  const timeSinceUpdate = updatedAt && updatedAt > 0n ? Math.floor(Date.now() / 1000) - Number(updatedAt) : null;

  return (
    <div className="card bg-base-100 shadow-xl border border-base-300">
      <div className="card-body">
        <h2 className="card-title text-sm mb-2">
          {isLoadingDescription ? "Loading..." : oracleDescription || "Unknown Oracle"}
        </h2>
        <div className="text-xs text-base-content/70 font-mono mb-2 break-all">
          <strong>Oracle:</strong> {address}
        </div>
        <div className="text-xs text-base-content/50 font-mono mb-4 break-all">
          <strong>Market ID:</strong> {marketId}
        </div>

        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm text-base-content/70">Status</span>
            {rateLoading || isLoadingDescription || isLoadingOracleData ? (
              <div className="badge badge-ghost">Loading...</div>
            ) : isStale ? (
              <div className="badge badge-warning">Stale</div>
            ) : referenceRateWad && referenceRateWad > 0n ? (
              <div className="badge badge-success">Valid</div>
            ) : (
              <div className="badge badge-error">Invalid</div>
            )}
          </div>

          <div className="divider my-1"></div>

          <div>
            <div className="text-xs text-base-content/70 mb-1">Current Rate (getRate())</div>
            {rateLoading ? (
              <div className="text-sm font-semibold text-base-content/50">Loading...</div>
            ) : rateFormatted ? (
              <div>
                <div className="text-lg font-bold">{rateFormatted}</div>
                <div className="text-xs text-base-content/50 font-mono">{referenceRateWad?.toString()}</div>
              </div>
            ) : (
              <div className="text-sm font-semibold text-base-content/50">No data</div>
            )}
          </div>

          <div className="divider my-1"></div>

          <div>
            <div className="text-xs text-base-content/70 mb-1">Max Age</div>
            {isLoadingOracleData ? (
              <div className="text-sm font-semibold text-base-content/50">Loading...</div>
            ) : maxAgeSec !== undefined ? (
              <div>
                <div className="text-sm font-semibold">{Number(maxAgeSec)} seconds</div>
                <div className="text-xs text-base-content/50">({Math.floor(Number(maxAgeSec) / 3600)} hours)</div>
              </div>
            ) : (
              <div className="text-sm font-semibold text-base-content/50">No data</div>
            )}
          </div>

          <div className="divider my-1"></div>

          <div>
            <div className="text-xs text-base-content/70 mb-1">Last Updated</div>
            {isLoadingOracleData ? (
              <div className="text-sm font-semibold text-base-content/50">Loading...</div>
            ) : updatedAtDate ? (
              <div>
                <div className="text-sm font-semibold">{updatedAtDate.toLocaleString()}</div>
                <div className="text-xs text-base-content/50">
                  {timeSinceUpdate !== null && timeSinceUpdate < 3600
                    ? `${Math.floor(timeSinceUpdate / 60)} minutes ago`
                    : timeSinceUpdate !== null
                      ? `${Math.floor(timeSinceUpdate / 3600)} hours ago`
                      : ""}
                </div>
              </div>
            ) : (
              <div className="text-sm font-semibold text-base-content/50">Never updated</div>
            )}
          </div>

          <div className="divider my-1"></div>

          <div>
            <div className="text-xs text-base-content/70 mb-1">Decimals</div>
            <div className="text-sm font-semibold">18 (WAD)</div>
          </div>
        </div>
      </div>
    </div>
  );
};

const AaveOracleCard = ({
  name,
  oracleRate,
  protocolRate,
  swapDBvalue,
  assetDBvalue,
}: {
  name: string;
  oracleRate?: bigint;
  protocolRate?: bigint;
  swapDBvalue?: { wadValue: bigint; rawValue: string };
  assetDBvalue?: { wadValue: bigint; rawValue: string };
}) => {
  return (
    <div className="card bg-base-100 shadow-xl border border-base-300">
      <div className="card-body">
        <h2 className="card-title text-primary mb-4">{name}</h2>

        <div className="space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-base-content/70 mb-1">Kairos Oracle</h3>
            {oracleRate ? (
              <div>
                <div className="text-2xl font-bold">{(Number(oracleRate) / 1e16).toFixed(2)}%</div>
                <div className="text-xs text-base-content/50 font-mono">{oracleRate.toString()}</div>
              </div>
            ) : (
              <div className="text-base-content/50">Loading...</div>
            )}
          </div>

          <div className="divider my-2"></div>

          <div>
            <h3 className="text-sm font-semibold text-base-content/70 mb-1">Protocol Rate</h3>
            {protocolRate ? (
              <div>
                <div className="text-2xl font-bold">{(Number(protocolRate) / 1e16).toFixed(2)}%</div>
                <div className="text-xs text-base-content/50 font-mono">{protocolRate.toString()}</div>
              </div>
            ) : (
              <div className="text-base-content/50">Loading...</div>
            )}
          </div>

          <div className="divider my-2"></div>

          <div>
            <h3 className="text-sm font-semibold text-base-content/70 mb-1">Swap DB Value</h3>
            {swapDBvalue ? (
              <div>
                <div className="text-2xl font-bold">{(Number(swapDBvalue.rawValue) * 100).toFixed(2)}%</div>
                <div className="text-xs text-base-content/50 font-mono">{swapDBvalue.rawValue}</div>
              </div>
            ) : (
              <div className="text-base-content/50">Loading...</div>
            )}
          </div>

          <div className="divider my-2"></div>

          <div>
            <h3 className="text-sm font-semibold text-base-content/70 mb-1">Asset DB Value</h3>
            {assetDBvalue ? (
              <div>
                <div className="text-2xl font-bold">{(Number(assetDBvalue.rawValue) * 100).toFixed(2)}%</div>
                <div className="text-xs text-base-content/50 font-mono">{assetDBvalue.rawValue}</div>
              </div>
            ) : (
              <div className="text-base-content/50">Loading...</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const Debug: NextPage = () => {
  const [oracleRates, setOracleRates] = useState<{ [key: string]: bigint }>({});
  const [swapDBvalues, setSwapDBvalues] = useState<{ [key: string]: { wadValue: bigint; rawValue: string } }>({});
  const [assetDBvalues, setAssetDBvalues] = useState<{ [key: string]: { wadValue: bigint; rawValue: string } }>({});
  const [protocolRates, setProtocolRates] = useState<{ [key: string]: bigint }>({});
  const [swapCoreOracles, setSwapCoreOracles] = useState<string[]>([]);
  // const [oracleData, setOracleData] = useState<{ [address: string]: { rate: bigint; isValid: boolean } }>({});
  const [marketDataList, setMarketDataList] = useState<
    { marketId: string; referenceRateOracle: string; isPaused: boolean }[]
  >([]);

  // Get the public client for RPC calls
  // const publicClient = usePublicClient();

  // Fetch all market IDs from SwapCore
  const {
    data: allMarketIds,
    isLoading: marketIdsLoading,
    error: marketIdsError,
  } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getAllMarketIds",
    query: { staleTime: 30_000 },
  });

  console.log("Market IDs loading:", marketIdsLoading);
  console.log("Market IDs error:", marketIdsError);
  console.log("Market IDs data:", allMarketIds);
  // Use scaffold-eth's useAllMarketsData to get real market data
  const { marketsData, isLoading: marketsLoading } = useAllMarketsData(allMarketIds || []);

  useEffect(() => {
    if (marketsData && marketsData.length > 0 && allMarketIds) {
      console.log(`Found ${marketsData.length} markets, extracting reference rate oracles...`);

      const marketDataList: any = marketsData
        .map((market, index) => ({
          marketId: allMarketIds[index] || `Unknown-${index}`,
          referenceRateOracle: market.referenceRateOracle || "0x0000000000000000000000000000000000000000",
          terminated: market.terminated || false,
        }))
        .filter(market => !market.terminated) // Only show non-paused markets
        .reduce(
          (acc, market) => {
            // Only add if we haven't seen this oracle address before
            if (!acc.some((existing: any) => existing.referenceRateOracle === market.referenceRateOracle)) {
              acc.push(market);
            }
            return acc;
          },
          [] as typeof marketDataList,
        ); // Deduplicate by oracle address

      console.log("Market data list:", marketDataList);
      setSwapCoreOracles(marketDataList.map((m: any) => m.marketId));
      setMarketDataList(marketDataList);
    }
  }, [marketsData, allMarketIds]);

  // No need for dummy data - the OracleHealthCard will fetch real data using hooks

  useEffect(() => {
    getOracleRates();
    getSwapDBvalues();
    getAssetDBvalues();
    getProtocolRates();
  }, []);

  const getOracleRates = async () => {
    const oracleRatesArray = await Promise.all(
      ORACLES.map(async oracle => ({ [oracle.name]: await oracle.kairosOracle() })),
    );
    setOracleRates(Object.assign({}, ...oracleRatesArray));
  };

  const getSwapDBvalues = async () => {
    const swapDBvaluesArray = await Promise.all(
      ORACLES.map(async oracle => ({ [oracle.name]: await oracle.swapDBvalue() })),
    );
    setSwapDBvalues(Object.assign({}, ...swapDBvaluesArray));
  };

  const getAssetDBvalues = async () => {
    const assetDBvaluesArray = await Promise.all(
      ORACLES.map(async oracle => ({ [oracle.name]: await oracle.assetDBvalue() })),
    );
    setAssetDBvalues(Object.assign({}, ...assetDBvaluesArray));
  };

  const getProtocolRates = async () => {
    const protocolRatesArray = await Promise.all(
      ORACLES.map(async oracle => ({ [oracle.name]: await oracle.protocolRate() })),
    );
    setProtocolRates(Object.assign({}, ...protocolRatesArray));
  };

  console.log("Oracle Rates:", oracleRates);
  console.log("Swap DB Values:", swapDBvalues);
  console.log("Asset DB Values:", assetDBvalues);
  console.log("Protocol Rates:", protocolRates);

  return (
    <div className="container mx-auto px-4 py-8 max-w-7xl">
      {/* Oracle Health Check Section */}
      <div className="mb-12">
        <div className="mb-6">
          <h1 className="text-4xl font-bold mb-2">Oracle Health Check</h1>
          <p className="text-base-content/70">Monitor SwapCore oracle status and health</p>
        </div>

        {marketsLoading ? (
          <div className="text-center py-12 text-base-content/50">
            <div className="loading loading-spinner loading-lg mb-4"></div>
            <p>Loading markets from SwapCore...</p>
          </div>
        ) : marketDataList.length === 0 ? (
          <div className="text-center py-12 text-base-content/50">
            <div className="text-warning mb-4">No markets found</div>
            <p>No markets found in SwapCore contract</p>
          </div>
        ) : (
          <div className="space-y-2">
            <h3 className="text-lg font-semibold mb-4">
              Market IDs with Reference Rate Oracles ({swapCoreOracles.length}):
            </h3>
            {marketDataList.map(market => (
              <OracleHealthCard key={market.marketId} address={market.referenceRateOracle} marketId={market.marketId} />
            ))}
          </div>
        )}
      </div>

      {/* Aave Debug Section */}
      <div className="mb-8">
        <div className="mb-6">
          <h2 className="text-3xl font-bold mb-2">Debug Aave Oracle</h2>
          <p className="text-base-content/70">Detailed Aave oracle rates and database values</p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {ORACLES.map(oracle => (
            <AaveOracleCard
              key={oracle.name}
              name={oracle.name}
              oracleRate={oracleRates[oracle.name]}
              protocolRate={protocolRates[oracle.name]}
              swapDBvalue={swapDBvalues[oracle.name]}
              assetDBvalue={assetDBvalues[oracle.name]}
            />
          ))}
        </div>
      </div>
    </div>
  );
};

export default Debug;
