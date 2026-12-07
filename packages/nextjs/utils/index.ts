import { API_BASE } from "./apiBase";

// Export Krystals utilities
export { useKrystalsBalance, getKrystalsBalance } from "./getKrystalsBalance";

// Enums for API parameters
export enum Timeframe {
  FIVE_MIN = "5m",
  ONE_HOUR = "1H",
  ONE_DAY = "1D",
  ONE_WEEK = "1W",
  ONE_MONTH = "1M",
}

export enum Network {
  BASE = "base",
  MAINNET = "mainnet",
  ARBITRUM = "arbitrum",
  OPTIMISM = "optimism",
  SEPOLIA = "sepolia",
}

export enum LendingProtocol {
  AAVE = "aave",
  COMPOUND = "compound",
  MORPHO = "morpho",
  ETHENA = "ethena",
  HYPER = "hyper",
}

export enum LoanAsset {
  USDC = "USDC",
  USDT = "USDT",
}

export enum CollateralAsset {
  ETH = "ETH",
  CBBTC = "CBBTC",
}

// Reference Rate types for different protocols
export enum ReferenceRate {
  AAVE = "AAVE",
  MORPHO = "MORPHO",
  COMPOUND = "COMPOUND",
  SOFR = "SOFR",
  ETHENA = "ETHENA",
  HYPER = "HYPER",
}

// Interface for the API response
export interface HistoricalRateData {
  timestamp: number;
  referenceRate: number;
  currentRate: number;
  date: string;
}

// Interface for the actual API response format
export interface ApiHistoricalRatesResponse {
  data: [number, string][]; // [rate, date] tuples
  network: string;
  lending_protocol: string;
  loan_asset: string;
  timeframe: string;
  count: number;
}

// Interface for API parameters
export interface HistoricalRatesParams {
  timeframe: Timeframe;
  network: Network;
  lendingProtocol: LendingProtocol;
  loanAsset: LoanAsset;
  collateralAsset?: CollateralAsset;
}

// Interface for API response
export interface HistoricalRatesResponse {
  success: boolean;
  data: HistoricalRateData[];
  error?: string;
}

/**
 * Fetches historical rates data from the Rocko API
 * @param params - Object containing timeframe, network, lending protocol, and loan asset
 * @returns Promise with historical rates data
 */
export async function fetchHistoricalRates(params: HistoricalRatesParams): Promise<HistoricalRatesResponse> {
  try {
    const { timeframe, network, lendingProtocol, loanAsset, collateralAsset } = params;

    const queryParams = new URLSearchParams({
      timeframe: timeframe.toString(),
      network: network.toString(),
      lending_protocol: lendingProtocol.toString(),
      loan_asset: loanAsset.toString(),
      collateral_asset: collateralAsset ? collateralAsset.toString() : "",
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15_000);

    // NOTE: /historical_rates is a legacy Rocko endpoint not served by the current
    // Kairos API — this function appears to be dead code (its only same-named
    // callers define their own local copies). Candidate for deletion.
    const response = await fetch(`${API_BASE}/historical_rates?${queryParams.toString()}`, {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }

    const data: ApiHistoricalRatesResponse = await response.json();

    // Transform the API response to match our expected format
    // API returns: [[rate, date], [rate, date], ...]
    const transformedData: HistoricalRateData[] =
      data.data?.map(([rate, dateStr]) => {
        const timestamp = new Date(dateStr).getTime();
        const ratePercent = rate * 100; // Convert decimal to percentage (0.066 -> 6.6)

        // For single protocol data, both rates are the same
        // The component will handle merging and assigning reference vs current
        return {
          timestamp,
          referenceRate: ratePercent,
          currentRate: ratePercent,
          date: dateStr,
        };
      }) || [];

    return {
      success: true,
      data: transformedData,
    };
  } catch (error) {
    console.error("Error fetching historical rates:", error);

    return {
      success: false,
      data: [],
      error: error instanceof Error ? error.message : "Unknown error occurred",
    };
  }
}

/**
 * Helper function to get the default parameters for a specific market
 * This can be customized based on your market data structure
 */
export function getDefaultHistoricalRatesParams(
  timeframe: Timeframe = Timeframe.ONE_DAY,
  network: Network = Network.BASE,
  lendingProtocol: LendingProtocol = LendingProtocol.AAVE,
  loanAsset: LoanAsset = LoanAsset.USDC,
): HistoricalRatesParams {
  return {
    timeframe,
    network,
    lendingProtocol,
    loanAsset,
  };
}

/**
 * Gets the current reference rate from the specified protocol
 * @param referenceRateType - The type of reference rate to fetch
 * @param chainId - The chain ID to fetch from
 * @returns Promise with the current reference rate as a percentage
 */
export async function getReferenceRate(
  referenceRateType: ReferenceRate,
  chainId: number,
): Promise<{ success: boolean; rate: number; error?: string }> {
  try {
    switch (referenceRateType) {
      case ReferenceRate.COMPOUND:
        return await getCompoundReferenceRate(chainId);
      case ReferenceRate.AAVE:
        // TODO: Implement AAVE reference rate
        return { success: false, rate: 0, error: "AAVE reference rate not yet implemented" };
      case ReferenceRate.MORPHO:
        // TODO: Implement MORPHO reference rate
        return { success: false, rate: 0, error: "MORPHO reference rate not yet implemented" };
      case ReferenceRate.SOFR:
        // TODO: Implement SOFR reference rate
        return { success: false, rate: 0, error: "SOFR reference rate not yet implemented" };
      default:
        return { success: false, rate: 0, error: "Unknown reference rate type" };
    }
  } catch (error) {
    console.error("Error getting reference rate:", error);
    return {
      success: false,
      rate: 0,
      error: error instanceof Error ? error.message : "Unknown error occurred",
    };
  }
}

/**
 * Gets the current COMPOUND borrow rate for USDC
 * @param chainId - The chain ID to fetch from
 * @returns Promise with the current COMPOUND borrow rate as a percentage
 */
async function getCompoundReferenceRate(chainId: number): Promise<{ success: boolean; rate: number; error?: string }> {
  try {
    // COMPOUND v3 Comet contract addresses for different chains
    const CometContract: { [key: number]: `0x${string}` } = {
      1: "0xc3d688B66703497DAA19211EEdff47f25384cdc3", // Mainnet
      8453: "0xb125E6687d4313864e53df431d5425969c15Eb2F", // Base
      42161: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf", // Arbitrum
      11155111: "0xAec1F48e02Cfb822Be958B68C7957156EB3F0b6e", // Sepolia
      10: "0x2e44e174f7D53F0212823acC11C01A11d58c5bCB", // Optimism
      137: "0xF25212E676D1F7F89Cd72fFEe66158f541246445", // Polygon
      31337: "0xb125E6687d4313864e53df431d5425969c15Eb2F", // Hardhat (using Base address)
    };

    const cometAddress = CometContract[chainId];
    if (!cometAddress) {
      return { success: false, rate: 0, error: `COMPOUND not supported on chain ${chainId}` };
    }

    // COMPOUND v3 Comet contract ABI for required functions
    const COMET_ABI = [
      {
        inputs: [],
        name: "getUtilization",
        outputs: [{ internalType: "uint256", name: "", type: "uint256" }],
        stateMutability: "view",
        type: "function",
      },
      {
        inputs: [{ internalType: "uint256", name: "utilization", type: "uint256" }],
        name: "getBorrowRate",
        outputs: [{ internalType: "uint64", name: "", type: "uint64" }],
        stateMutability: "view",
        type: "function",
      },
    ];

    // Import the necessary functions from viem
    const { createPublicClient, http } = await import("viem");
    const { base, mainnet, arbitrum, sepolia, optimism, polygon } = await import("viem/chains");

    // Map chain IDs to viem chain objects
    const chainMap: { [key: number]: any } = {
      1: mainnet,
      8453: base,
      42161: arbitrum,
      11155111: sepolia,
      10: optimism,
      137: polygon,
      31337: base, // Hardhat uses Base for testing
    };

    const chainObj = chainMap[chainId];
    if (!chainObj) {
      return { success: false, rate: 0, error: `Chain ${chainId} not supported` };
    }

    // Create public client
    const publicClient = createPublicClient({
      chain: chainObj,
      transport: http(),
    });

    try {
      // Call getUtilization() on the Comet contract
      const utilization = await publicClient.readContract({
        address: cometAddress,
        abi: COMET_ABI,
        functionName: "getUtilization",
        args: [],
      });

      // Call getBorrowRate(utilization) to get the rate
      const borrowRate = await publicClient.readContract({
        address: cometAddress,
        abi: COMET_ABI,
        functionName: "getBorrowRate",
        args: [utilization],
      });

      // Convert to APR: rate * secondsPerYear / 1e18
      const secondsPerYear = 60n * 60n * 24n * 365n;
      const rateBN = (borrowRate as bigint) * secondsPerYear;

      // Use Number arithmetic to preserve precision instead of bigint division
      const rateBNNumber = Number(rateBN);
      const rateInWei = rateBNNumber / 10 ** 18;

      // Debug logging to check the values
      console.log("COMPOUND Debug:", {
        borrowRate: (borrowRate as bigint).toString(),
        secondsPerYear: secondsPerYear.toString(),
        rateBN: rateBN.toString(),
        rateBNNumber: rateBNNumber,
        rateInWei: rateInWei,
      });

      // Return the raw rateInWei value for UI conversion
      return {
        success: true,
        rate: rateInWei,
      };
    } catch (contractError) {
      console.error("Error calling COMPOUND contract:", contractError);
      return {
        success: false,
        rate: 0,
        error: `Failed to call COMPOUND contract: ${contractError instanceof Error ? contractError.message : "Unknown error"}`,
      };
    }
  } catch (error) {
    console.error("Error getting COMPOUND reference rate:", error);
    return {
      success: false,
      rate: 0,
      error: error instanceof Error ? error.message : "Unknown error occurred",
    };
  }
}
