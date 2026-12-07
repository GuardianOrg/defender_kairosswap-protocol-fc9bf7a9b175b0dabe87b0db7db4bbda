import * as dotenv from "dotenv";
// import { inspect } from "util";
import { ethers } from "ethers";
import axios from "axios";
import PythAbi from "@pythnetwork/pyth-sdk-solidity/abis/IPyth.json";
import {
  createLogger,
  flushSlack,
  NonceManager,
  deriveWallet,
  sendTransaction as sharedSendTransaction,
  NETWORK_CONFIGS,
  initializeSecrets as sharedInitializeSecrets,
  pickHealthyRpcUrl,
  redactUrl,
  resolveWritesEnabled,
  setWritesEnabled,
  writesEnabled,
} from "../shared";
import * as chains from "viem/chains";
import { MorphoBlueContract, MorphoDefaultCbbtcMarketIdByChain } from "./morpho_constants";
import { createPublicClient, http, parseAbi } from "viem";
import { Market } from "@morpho-org/blue-sdk-viem/lib/augment/Market";
import {
  ORACLE_CONTRACTS,
  PYTH_FEED_10YR_TREASURY,
  PYTH_FEED_SOFR,
  SWAP_CORE_ABI,
  SWAP_CORE_CONTRACTS,
} from "./constants";
import {
  AaveV3Base,
  AaveV3Sepolia,
  AaveV3Ethereum,
  AaveV3Arbitrum,
  AaveV3Optimism,
  AaveV3Polygon,
} from "@bgd-labs/aave-address-book";

// ethers batches concurrent calls into one JSON-RPC array (default up to 100). QuikNode counts
// every element of a batch against the per-second cap, so a 100-call array is a 100-request burst
// in one instant. 20 keeps a tick's reads spread over a few round-trips instead of one spike
// (2026-09-17 shared-endpoint 429 storm).
const RPC_BATCH_MAX_COUNT = 20;

dotenv.config();

const SECRET_NAME = process.env.SECRET_NAME || "kairos/lambda/crank-oracles/dev";
process.env.SECRET_NAME = SECRET_NAME;
process.env.SERVICE_NAME = "crank-oracles";
const logger = createLogger("crank-oracles", process.env.ENVIRONMENT || "dev", SECRET_NAME);

// ABI for setReferenceRate function
const REFERENCE_RATE_ABI = [
  "function setReferenceRate(int256 newValue) external",
  "function getRate() view returns (int256 rate, bool isValid)",
  "function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)",
  "function _updatedAt() view returns (uint256)",
];

// ABI for Aave Protocol Data Provider
const AAVE_PROTOCOL_DATA_PROVIDER_ABI = [
  "function getReserveData(address asset) view returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint40)",
];

const PYTH_LATEST_API_URL = "https://hermes.pyth.network/v2/updates/price/latest?ids%5B%5D=";

// Helper function to convert Pyth price to wad format (16 decimals for percentages)
function pythPriceToWad(price: bigint, expo: number): bigint {
  const scaleFactor = 16 + expo; // 16 decimals for percentage wad format
  return price * BigInt(10 ** scaleFactor);
}

function percentToWad(percent: string): bigint {
  const m = percent.trim().match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!m) throw new Error(`Non-numeric percent: "${percent}"`);
  const [, sign, ip, fpRaw = ""] = m;
  const digits = (ip || "0") + fpRaw; // "7.12" -> "712"
  const fracLen = fpRaw.length; // 2
  const pow = 16 - fracLen; // 14
  let scaled = BigInt(digits || "0");
  scaled = pow >= 0 ? scaled * 10n ** BigInt(pow) : scaled / 10n ** BigInt(-pow);
  return sign === "-" ? -scaled : scaled; // exact; no float drift
}

/**
 * Fetch US 30Y Mortgage (Freddie Mac PMMS) via FRED and return WAD (1e18).
 * - Grabs up to 10 latest obs to survive "."/NaN on weekends/holidays
 * - Picks the most recent valid numeric
 * - Converts percent -> WAD exactly (percent * 1e16)
 */
export async function fetchUS30yrMortgage(): Promise<bigint> {
  try {
    const url =
      `https://api.stlouisfed.org/fred/series/observations` +
      `?series_id=MORTGAGE30US&api_key=${process.env.ST_LOUIS_FED_API_KEY}` +
      `&file_type=json&limit=10&sort_order=desc`;

    const res = await axios.get(url, { timeout: 15_000 });
    const observations: Array<{ date: string; value: string }> = res.data?.observations;

    if (!Array.isArray(observations) || observations.length === 0) {
      throw new Error("No observations returned by FRED");
    }

    // Find most recent valid numeric value (skip "." / "NaN")
    const latestValid = observations.find(
      o => typeof o?.value === "string" && o.value !== "." && o.value.toUpperCase() !== "NAN",
    );

    if (!latestValid) {
      throw new Error("No valid numeric observation in recent results");
    }

    const wad = percentToWad(latestValid.value);
    console.log(`FRED MORTGAGE30US ${latestValid.date}: ${latestValid.value}% -> ${wad.toString()} (wad)`);
    return wad;
  } catch (err: any) {
    logger(`Failed to fetch MORTGAGE30US: ${err?.message ?? err}`);
    throw err;
  }
}

// Fetch SOFR rate from NY Fed API and return in wad format (1e16)
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function fetchNYFedSOFR(): Promise<bigint> {
  try {
    const response = await axios.get("https://markets.newyorkfed.org/api/rates/all/latest.json");

    // The API returns { refRates: [...] }
    const refRates = response.data.refRates;
    const sofr = refRates?.find((r: any) => r.type.toUpperCase() === "SOFR")?.percentRate ?? 0;
    const sofrWad = percentToWad(sofr);
    console.log(`NY Fed SOFR: ${sofr}% -> ${sofrWad.toString()} wad`);
    return sofrWad;
  } catch (error: any) {
    logger(`Failed to fetch NY Fed SOFR: ${error.message}`);
    throw error;
  }
}

async function fetchPythFeed(
  pythFeedId: string,
  description: string = "Pyth Feed",
): Promise<{ rate: bigint; publishTime: number }> {
  try {
    const updateHermes = await axios.get(`${PYTH_LATEST_API_URL}${pythFeedId}`);
    const hermesRate = updateHermes.data.parsed[0].price.price || 0;
    const hermesExp = updateHermes.data.parsed[0].price.expo || 0;
    const hermesPublishTime: number = updateHermes.data.parsed[0].price.publish_time || 0;
    const hermesWad = pythPriceToWad(BigInt(hermesRate), hermesExp);
    console.log(`Hermes ${description} offchain: ${hermesRate} -> ${hermesWad.toString()} wad (publish_time=${hermesPublishTime})`);
    console.log(`Hermes update: ${JSON.stringify(updateHermes.data)}`);
    return { rate: hermesWad, publishTime: hermesPublishTime };
  } catch (error: any) {
    logger(`Failed to fetch ${description} Pyth ${pythFeedId}: ${error.message}`);
    throw error;
  }
}

// Rate fetchers by oracle type
async function getSOFR(chainId?: number): Promise<{ rate: bigint; publishTime: number }> {
  // return fetchNYFedSOFR();
  return fetchPythFeed(PYTH_FEED_SOFR, "SOFR");
}

async function getUS10YRTreasury(chainId?: number): Promise<{ rate: bigint; publishTime: number }> {
  console.log(`Fetching US 10YR Treasury rate from Pyth feed ${PYTH_FEED_10YR_TREASURY}`);
  return fetchPythFeed(PYTH_FEED_10YR_TREASURY, "US10YRTreasury");
}

async function getUS30yr(chainId?: number): Promise<bigint> {
  return fetchUS30yrMortgage();
}

async function getAave(chainId?: number): Promise<bigint> {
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

    // Get RPC URL for the chain
    const networkName = Object.keys(NETWORK_CONFIGS).find(key => NETWORK_CONFIGS[key].chainId === chainId);

    if (!networkName) {
      console.error(`No network configuration found for chainId: ${chainId}`);
      return 0n;
    }

    const rpcUrl =
      (process.env as any)[`ETH_NODE_URL_${networkName.toUpperCase()}`] || NETWORK_CONFIGS[networkName]?.rpcUrl;

    if (!rpcUrl) {
      console.error(`No RPC URL for chainId: ${chainId}`);
      return 0n;
    }

    console.log(`Fetching Aave rate from chainId: ${chainId} (${networkName})`);
    console.log(`Data Provider: ${dataProviderAddress}, USDC: ${usdcAddress}`);

    const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, batchMaxCount: RPC_BATCH_MAX_COUNT });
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
    logger(`Failed to fetch Aave rate for chainId ${chainId}: ${error.message}`);
    return 0n;
  }
}

function averageFirstValues(arr: any[], { ignoreZeros = true } = {}): number {
  if (!Array.isArray(arr) || arr.length === 0) return 0;

  const vals = arr.map(i => Number(i?.[0])).filter(v => Number.isFinite(v) && (!ignoreZeros || v !== 0));

  if (vals.length === 0) return 0;

  const total = vals.reduce((sum, v) => sum + v, 0);
  return total / vals.length; // decimal APR, e.g. 0.038 = 3.8%
}

async function getCompoundAvg(chainId?: number): Promise<bigint> {
  const chainIdToName: { [key: number]: string } = {
    [chains.mainnet.id]: "mainnet",
    [chains.sepolia.id]: "sepolia",
    [chains.base.id]: "base",
    [chains.arbitrum.id]: "arbitrum",
    [chains.optimism.id]: "optimism",
    [chains.polygon.id]: "polygon",
  };

  console.log("%%%%%%%%%%%%%%%%%%%%%% COMP AVG FROM DB %%%%%%%%%%%%%%%%%%%%%%");
  try {
    const networkName = chainId ? chainIdToName[chainId] : "mainnet";
    console.log(`Fetching Compound historical rates from Rocko API for network: ${networkName}`);

    const response = await axios.get("https://api.rocko.co/historical_rates", {
      params: {
        network: networkName,
        lending_protocol: "compound",
        loan_asset: "USDC",
        timeframe: "5m", // last 24h at 5m granularity (per your endpoint logic)
      },
    });

    console.log("✅ Historical rates (last 24h):");
    console.log("Metadata:", {
      network: response.data.network,
      protocol: response.data.lending_protocol,
      loan_asset: response.data.loan_asset,
      timeframe: response.data.timeframe,
      count: response.data.count,
    });

    const raw24hData: any[] = response.data.data; // [[borrow_apr_decimal, isoTime], ...]
    // console.log(
    //   inspect(raw24hData, {
    //     maxArrayLength: null, // Show all array elements
    //     depth: null, // Show all nested levels
    //     colors: true, // Optional: colorize output
    //   }),
    // );
    // Average APR (decimal). Zeros filtered by default.
    const avgBorrowAprDecimal = averageFirstValues(raw24hData, { ignoreZeros: true });
    console.log(`Computed average borrow APR (decimal) over last 24h: ${avgBorrowAprDecimal}`);

    // Convert decimal APR to wad (no percent conversion!)
    const avgBorrowAprWad = BigInt(Math.round(avgBorrowAprDecimal * 1e18));

    console.log(`Average borrow APR (decimal): ${avgBorrowAprDecimal}`);
    console.log(`Average borrow APR (%): ${(avgBorrowAprDecimal * 100).toFixed(4)}%`);
    console.log(`Average borrow APR (wad): ${avgBorrowAprWad.toString()}`);

    return avgBorrowAprWad;
  } catch (err: any) {
    logger(`❌ Failed to fetch Compound historical rates: ${err.response?.data ? JSON.stringify(err.response.data) : err.message}`, "error");
    throw err;
  }
}

async function getCompoundSpot(chainId?: number): Promise<bigint> {
  try {
    if (!chainId) {
      console.error("chainId is required for Compound rate fetching");
      return 0n;
    }

    // COMPOUND v3 Comet contract addresses for different chains (USDC markets)
    const CometContract: { [key: number]: `0x${string}` } = {
      [chains.mainnet.id]: "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
      [chains.base.id]: "0xb125E6687d4313864e53df431d5425969c15Eb2F",
      [chains.arbitrum.id]: "0x9c4ec768c28520B50860ea7a15bd7213a9fF58bf",
      [chains.sepolia.id]: "0xAec1F48e02Cfb822Be958B68C7957156EB3F0b6e",
      [chains.optimism.id]: "0x2e44e174f7D53F0212823acC11C01A11d58c5bCB",
      [chains.polygon.id]: "0xF25212E676D1F7F89Cd72fFEe66158f541246445",
    };

    const cometAddress = CometContract[chainId];
    if (!cometAddress) {
      console.error(`Compound not supported on chainId ${chainId}`);
      return 0n;
    }

    // Minimal ABI for the needed Comet functions
    const COMET_ABI = [
      "function getUtilization() view returns (uint256)",
      "function getBorrowRate(uint256 utilization) view returns (uint64)",
    ];

    // Get RPC URL for the chain
    const networkName = Object.keys(NETWORK_CONFIGS).find(key => NETWORK_CONFIGS[key].chainId === chainId);
    if (!networkName) {
      console.error(`No network configuration found for chainId: ${chainId}`);
      return 0n;
    }
    const rpcUrl =
      (process.env as any)[`ETH_NODE_URL_${networkName.toUpperCase()}`] || NETWORK_CONFIGS[networkName]?.rpcUrl;
    if (!rpcUrl) {
      console.error(`No RPC URL for chainId: ${chainId}`);
      return 0n;
    }

    const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, batchMaxCount: RPC_BATCH_MAX_COUNT });
    const comet = new ethers.Contract(cometAddress, COMET_ABI, provider);

    // Read utilization then derive per-second borrow rate
    const utilization: bigint = await comet.getUtilization();
    const borrowRatePerSecond: bigint = await comet.getBorrowRate(utilization);

    // Convert to percentage wad (1e16):
    // If borrowRatePerSecond is 1e18-scaled per-second rate, then
    // percentage_wad = (borrowRate * secondsPerYear / 1e18) * 1e16 * 100 = borrowRate * secondsPerYear
    const secondsPerYear = 60n * 60n * 24n * 365n; // 31,536,000
    const rateInWad = borrowRatePerSecond * secondsPerYear;

    console.log(
      `Compound chainId=${chainId} comet=${cometAddress} utilization=${utilization.toString()} borrowRatePerSec=${borrowRatePerSecond.toString()} wad=${rateInWad.toString()} percent=${Number(rateInWad) / 1e16}%`,
    );

    return rateInWad;
  } catch (error: any) {
    logger(`Failed to fetch Compound rate for chainId ${chainId}: ${error.message}`);
    return 0n;
  }
}

async function getMorpho(chainId?: number): Promise<bigint> {
  try {
    if (!chainId) {
      console.error("chainId is required for Morpho rate fetching");
      return 0n;
    }

    // Resolve network from chainId; transport handles fallback across providers.
    const networkName = Object.keys(NETWORK_CONFIGS).find(key => NETWORK_CONFIGS[key].chainId === chainId);
    if (!networkName) {
      console.error(`No network configuration found for chainId: ${chainId}`);
      return 0n;
    }

    const morphoAddress = MorphoBlueContract[chainId];
    const marketId = MorphoDefaultCbbtcMarketIdByChain[chainId];
    if (!morphoAddress || !marketId) {
      console.error(`Morpho not supported or marketId missing on chainId ${chainId}`);
      return 0n;
    }

    const { url: morphoRpcUrl } = await pickHealthyRpcUrl(networkName);
    const publicClient = createPublicClient({ transport: http(morphoRpcUrl, { timeout: 4000 }) });

    // Fetch market by id
    const market = await Market.fetch(marketId as any, publicClient as any);
    const borrowApy: bigint = market.borrowApy as any; // 1e18-scaled APY

    // Convert APY -> APR via ln(1+APY)
    const apyDecimal = Number(borrowApy) / 1e18;
    const aprDecimal = Math.log(1 + apyDecimal);
    const aprWad = BigInt(Math.floor(aprDecimal * 1e18)); // 1e18-scaled APR

    // Return percentage-wad using 1e18 scaling directly (percentToWad convention):
    // percent display = Number(aprWad) / 1e16
    console.log(
      `Morpho chainId=${chainId} morpho=${morphoAddress} marketId=${marketId} borrowAPY=${borrowApy.toString()} aprWad=${aprWad.toString()} percent=${Number(aprWad) / 1e16}%`,
    );

    return aprWad;
  } catch (error: any) {
    logger(`Failed to fetch Morpho rate for chainId ${chainId}: ${error.message}`);
    return 0n;
  }
}

async function getSUSDe(chainId?: number): Promise<bigint> {
  try {
    const ETHENA_SUSDE_POOL_ID = "66985a81-9c51-46ca-9977-42b4fe7bc6df";

    console.log("Fetching sUSDe yield from DeFiLlama API...");

    // Get historical data for this specific pool
    const response = await fetch(`https://yields.llama.fi/chart/${ETHENA_SUSDE_POOL_ID}`);

    if (!response.ok) {
      throw new Error(`DeFiLlama API returned status ${response.status}`);
    }

    const json = await response.json();

    if (json.status !== "success" || !json.data || json.data.length === 0) {
      throw new Error("No data available for sUSDe pool");
    }

    // Get the most recent data point (last item in array)
    const latestData = json.data[json.data.length - 1];

    console.log(`✓ Latest sUSDe data from ${latestData.timestamp}`);
    console.log(`  TVL: $${latestData.tvlUsd.toLocaleString()}`);

    // Use the combined APY (includes base + rewards)
    const totalApy = latestData.apy || latestData.apyBase || 0;

    if (!totalApy || totalApy === 0) {
      console.warn("APY is 0 or not available");
      return 0n;
    }

    if (latestData.apyBase !== undefined) {
      console.log(`  APY Base: ${latestData.apyBase.toFixed(2)}%`);
    }
    if (latestData.apyReward !== undefined && latestData.apyReward > 0) {
      console.log(`  APY Reward: ${latestData.apyReward.toFixed(2)}%`);
    }
    console.log(`  Total APY: ${totalApy.toFixed(2)}%`);

    // For non-autocompounding pools (like sUSDe), APY = APR
    // Return the annual rate in WAD format (percentage * 1e16)
    // e.g., 2.56% = 256000000000000000 wad
    const aprWad = percentToWad(totalApy.toFixed(6));
    console.log(`  APR (wad): ${aprWad.toString()}`);
    console.log(`  APR verification: ${Number(aprWad) / 1e16}%`);

    return aprWad;
  } catch (error: any) {
    logger(`Failed to fetch sUSDe yield from DeFiLlama: ${error.message} ${error}`);
    return 0n;
  }
}

type Token = "BTC" | "ETH";

async function getHyperFundingRate(token: Token, hoursLookback: number = 1): Promise<bigint> {
  try {
    // Get funding history from last specified hours
    const startTime = Date.now() - 60 * 60 * 1000 * hoursLookback; // hours ago in milliseconds

    const response = await axios.post(
      "https://api.hyperliquid.xyz/info",
      {
        type: "fundingHistory",
        coin: token,
        startTime: startTime,
      },
      {
        headers: {
          "Content-Type": "application/json",
        },
      },
    );

    // Get the latest (last) funding rate
    // const latestFunding = response.data[response.data.length - 1];
    // const hourlyRate = latestFunding.fundingRate;
    const hourlyRateAverage = (() => {
      if (!Array.isArray(response.data) || response.data.length === 0) {
        return 0; // or throw an error, depends on your preference
      }

      const total = response.data.reduce((sum, item) => {
        return sum + Number(item.fundingRate || 0);
      }, 0);

      return total / response.data.length;
    })();

    const dailyRate = hourlyRateAverage * 24;
    const yearlyRate = dailyRate * 365;
    const yearlyRateWad = Math.floor(yearlyRate * 1e18);

    // TODO hack for negative rates
    // remove once we support negative rates
    const yearlyRateWadUint = BigInt(yearlyRateWad > 0 ? yearlyRateWad : 0.000001 * 1e18); // min 0.000001% to avoid zero

    return yearlyRateWadUint;
  } catch (error) {
    console.error("Error fetching Hyperliquid funding rate:", error);
    throw error;
  }
}

type RateResult = bigint | { rate: bigint; publishTime: number };

const getRate: Record<string, (chainId?: number) => Promise<RateResult>> = {
  SOFR: getSOFR,
  US30yrMortgage: getUS30yr,
  AAVE: getAave,
  US10YRTreasury: getUS10YRTreasury,
  COMPOUND: (chainId?: number) => getCompoundAvg(chainId),
  MORPHO: getMorpho,
  ETHENA: getSUSDe,
  HYPERBTC: (chainId?: number) => getHyperFundingRate("BTC", 24), // todo, move back to 1 hour lookback once new market launches
  HYPERBTCTWAR: (chainId?: number) => getHyperFundingRate("BTC", 24),
};

// Nonce manager to track nonces per wallet address across a single execution
const nonceManager = new NonceManager();

// Derive owner wallet from INSECURE_TEST_SEED (account index 0) and connect to the given provider
function getOwnerWallet(provider: ethers.AbstractProvider): ethers.HDNodeWallet | null {
  const mnemonic = process.env.INSECURE_TEST_SEED;
  if (!mnemonic || mnemonic.trim().length === 0) {
    console.error("INSECURE_TEST_SEED not set; cannot derive owner wallet");
    return null;
  }
  try {
    return deriveWallet(provider, mnemonic, 0);
  } catch (err: any) {
    console.error(`Failed to derive wallet from seed: ${err?.message || err}`);
    return null;
  }
}

// Gas fallback map for crank-specific methods
const GAS_FALLBACKS: Record<string, bigint> = {
  updatePriceFeeds: 800000n,
  setReferenceRate: 200000n,
  updateMarketRateIndex: 300000n,
};

// Transaction sender wrapping shared sendTransaction with crank-specific gas fallbacks
async function sendTransaction(
  contract: ethers.Contract,
  methodName: string,
  args: any[],
  value?: bigint,
): Promise<any> {
  return sharedSendTransaction(contract, methodName, args, nonceManager, {
    value,
    fallbackGas: GAS_FALLBACKS[methodName],
  });
}

// Update reference rate on the oracle contract
async function updateReferenceRate(
  provider: ethers.AbstractProvider,
  oracleAddress: string,
  newRate: bigint,
  feedId?: string,
): Promise<void> {
  try {
    // Derive signer from seed
    const wallet = getOwnerWallet(provider);

    if (!wallet) {
      console.error("No owner wallet available; skipping setReferenceRate");
      return;
    }

    if (feedId) {
      // Update Pyth feed
      const updateHermes = await axios.get(`${PYTH_LATEST_API_URL}${feedId}`);
      const updatePayloadHex = updateHermes.data.binary.data?.[0] || "";
      console.log(`Hermes update: ${JSON.stringify(updateHermes.data)}`);
      console.log(`Update payload hex: ${updatePayloadHex}`);
      console.log(`Oracle address: ${oracleAddress}, feedId: ${feedId}`);

      if (updatePayloadHex) {
        try {
          // Get update fee
          const pythContractRead = new ethers.Contract(oracleAddress, PythAbi, provider);
          const feeAmount = await pythContractRead.getUpdateFee([`0x${updatePayloadHex}`]);
          console.log(`Fee amount: ${feeAmount}`);

          // Create contract with wallet for writing
          const pythContractWrite = new ethers.Contract(oracleAddress, PythAbi, wallet);

          // Send transaction using the simple sender with value for fee
          await sendTransaction(pythContractWrite, "updatePriceFeeds", [[`0x${updatePayloadHex}`]], feeAmount);
        } catch (error: any) {
          console.error(`Failed to update Pyth feed: ${error.message}`);
          console.error(`Error details:`, error);
          throw error;
        }
      } else {
        console.error(`No update payload found for Pyth ID ${feedId}`);
        throw new Error("No update payload found");
      }
    } else {
      // Update reference rate contract
      const contract = new ethers.Contract(oracleAddress, REFERENCE_RATE_ABI, wallet);

      console.log(`Updating reference rate to ${newRate.toString()} on ${oracleAddress} from ${wallet.address}`);
      console.log(`Rate as percentage: ${Number(newRate) / 1e16}%`);

      // Send transaction using the simple sender
      await sendTransaction(contract, "setReferenceRate", [newRate]);
    }
  } catch (error: any) {
    console.error(`Failed to update reference rate: ${error.message}`);
    throw error;
  }
}

const updateRateIndex = async () => {
  for (const network of Object.keys(SWAP_CORE_CONTRACTS)) {
    const envKey = `ETH_NODE_URL_${network.toUpperCase()}`;
    const rpcUrl = (process.env as any)[envKey] || NETWORK_CONFIGS[network as keyof typeof NETWORK_CONFIGS]?.rpcUrl;
    const chainId = NETWORK_CONFIGS[network as keyof typeof NETWORK_CONFIGS]?.chainId;

    if (!rpcUrl || !chainId) {
      console.warn(`No RPC/chainId for ${network}, skipping`);
      continue;
    }
    console.log(`Using RPC for ${network}: ${redactUrl(rpcUrl)}`);
    const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, batchMaxCount: RPC_BATCH_MAX_COUNT });
    // Derive signer from seed
    const wallet = getOwnerWallet(provider);

    const walletBalance = await provider.getBalance(wallet?.address as string);
    const threshold = ethers.parseEther("0.01");
    console.log({ walletBalance, threshold, tooLow: walletBalance < threshold });
    if (walletBalance < threshold) {
      logger(
        `Wallet balance is too low: ${ethers.formatEther(walletBalance)} ETH in ${wallet?.address} on ${network}`,
        "error",
      );
    }
    console.log(`Wallet balance: ${ethers.formatEther(walletBalance)} ETH`);

    if (!chainId) {
      console.warn(`No chainId for ${network}, skipping`);
      continue;
    }
    // update rate index
    const swapCoreAddress = SWAP_CORE_CONTRACTS[network as keyof typeof SWAP_CORE_CONTRACTS];
    if (!swapCoreAddress) {
      console.warn(`No swapCoreAddress for ${network}, skipping`);
      continue;
    }
    const swapCoreContract = new ethers.Contract(swapCoreAddress, SWAP_CORE_ABI, wallet);
    const marketIdList = await swapCoreContract.getAllMarketIds();
    for (const marketId of marketIdList) {
      const market = await swapCoreContract.markets(marketId);
      if (!market) {
        console.warn(`No market for ${marketId}, skipping`);
        continue;
      }
      if (market.isPaused) {
        console.warn(`Market ${marketId} is paused, skipping`);
        continue;
      }

      try {
        // Use the simple transaction sender
        const { skipped } = await sendTransaction(swapCoreContract, "updateMarketRateIndex", [marketId]);
        console.log(`Updated rate index for ${marketId}: ${skipped ? "skipped (writes disabled)" : "success"}`);
        // No delay needed - nonce is managed automatically
      } catch (error: any) {
        logger(`Failed to update rate index for ${marketId}: ${error.message}`, "error");
      }
    }
  }
};

const TWARateOracles: string[] = [
  // List of TWAR oracle addresses to crank
  "0x8Ab6Ca2f85930Ae806f1f0Cd2D2d09b184B8b2A0", // compound USDC/base
  "0x0901a45B325755688c47D4118B53e35E1f9fd0aB", // aave
  "0x19881D62cf3ed732BB37A12C59374ab9789D1d38", // morphocbbtc
  // "0xDf649aC104958ffD4BAa6105233870D1996c915f", // morpho eth;
];

const TWAROracleAbi = ["function updateTWAPRate() external", "function lastUpdate() external view returns (uint256)"];

const crankTWAROracles = async () => {
  const config: any = NETWORK_CONFIGS.base;
  if (!config) {
    logger(`No network config for chain ${config?.chainId}`, "error");
    return;
  }

  const provider = new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, { staticNetwork: true, batchMaxCount: RPC_BATCH_MAX_COUNT });
  const wallet = getOwnerWallet(provider);

  if (!wallet) {
    logger("Failed to get owner wallet", "error");
    return;
  }

  console.log(`Cranking ${TWARateOracles.length} TWAR oracles on Base...`);

  // Loop through each oracle sequentially
  for (const oracleAddress of TWARateOracles) {
    // logger(`Updating TWAR oracle ${oracleAddress}...`);
    const oracleContract = new ethers.Contract(oracleAddress, TWAROracleAbi, wallet);
    try {
      const lastUpdate: bigint = await oracleContract.lastUpdate();
      const currentTime = BigInt(Math.floor(Date.now() / 1000));
      const age = currentTime - lastUpdate;
      if (age > 3600n) {
        logger(`TWAP Oracle stale ${oracleAddress} last updated over an hour ago (${age.toString()} seconds)`);
      }
    } catch (error: any) {
      logger(`TWAP Oracle staleness check failed: ${error.message}`, "error");
    }
    try {
      await sendTransaction(oracleContract, "updateTWAPRate", []);
      // console.log(`✓ Updated TWAR oracle ${oracleAddress}`);
    } catch (error: any) {
      logger(`Failed to update TWAR oracle ${oracleAddress}: ${error.message}`, "error");
      // Continue to next oracle even if this one fails
    }
  }

  console.log(`Finished cranking TWAR oracles`);
};

const handlerInner = async (event: any, context: any) => {
  // Initialize secrets from AWS Secrets Manager
  await sharedInitializeSecrets(SECRET_NAME);

  // Set unconditionally every invocation — warm containers reuse module state.
  setWritesEnabled(resolveWritesEnabled(event));

  const startTime = new Date();
  const isOnTheHour = startTime.getMinutes() === 0;
  const isOnTheHalfHour = startTime.getMinutes() === 30;

  // Clear nonce manager at start of each execution to get fresh nonces
  nonceManager.clear();

  const instanceId = process.env.AWS_LAMBDA_LOG_STREAM_NAME || process.env.HOSTNAME || "local";
  console.log(`\n========================================`);
  console.log(`Starting oracle crank`);
  console.log(`Instance: ${instanceId}`);
  console.log(`Time: ${startTime.toISOString()}`);
  console.log(`Contract writes: ${writesEnabled() ? "ENABLED" : "DISABLED (no-op mode)"}`);
  console.log(`Remaining Lambda time: ${context?.getRemainingTimeInMillis?.() || "N/A"}ms`);
  console.log(`========================================\n`);

  try {
    if (isOnTheHour || isOnTheHalfHour) {
      try {
        console.log("Updating rate indexes...");
        await updateRateIndex();
        console.log("Rate indexes updated successfully");
        console.log("--------------------------------");
      } catch (error: any) {
        logger(`Failed to update rate indexes: ${error.message}`, "error");
      }

      try {
        console.log("Crank TWAR Oracles...");
        await crankTWAROracles();
        console.log("TWAR Oracles updated successfully");
        console.log("--------------------------------");
      } catch (error: any) {
        logger(`Failed to update TWAR Oracles: ${error.message}`, "error");
      }
    } else {
      console.log(
        `Skipping rate index and TWAR update - not on the hour/half (current minute: ${startTime.getMinutes()})`,
      );
    }

    console.log("Cranking oracles...");

    // Process each network sequentially to avoid nonce conflicts
    for (const [network, entries] of Object.entries(ORACLE_CONTRACTS as any)) {
      try {
        const chainId = NETWORK_CONFIGS[network as keyof typeof NETWORK_CONFIGS]?.chainId;
        if (!chainId) {
          console.warn(`No chainId for ${network}, skipping`);
          continue;
        }
        const { url: rpcUrl } = await pickHealthyRpcUrl(network);
        const provider = new ethers.JsonRpcProvider(rpcUrl, chainId, { staticNetwork: true, batchMaxCount: RPC_BATCH_MAX_COUNT });

        // Log owner address for this network/provider
        getOwnerWallet(provider);

        // Require explicit array of { oracle, type } entries; skip otherwise
        if (!Array.isArray(entries)) {
          console.warn(`Expected array of {oracle,type} for ${network}; skipping`);
          continue;
        }

        console.log(`Processing ${entries.length} oracles for ${network}...`);

        // Process each oracle sequentially within the network
        for (const item of entries) {
          if (!item || typeof item !== "object" || !item.oracle || !item.type) {
            console.warn(`Malformed oracle entry on ${network}: ${JSON.stringify(item)}`);
            continue;
          }
          const oracleAddress: string = item.oracle;
          const feedId: string = item.feedId || "";
          const oracleType: string = item.type;
          const maxAgeSec: number = item.maxAgeSec || 60 * 60 * 24; // Default to 24 hours
          const maxDeltaBps: number = item.maxDeltaBps || 100; // Default to 1% (100 basis points)

          console.log(`\n--- Processing ${oracleType} oracle on ${network} ---`);

          // Fetch new reference rate via mapped function
          const fetcher = getRate[oracleType];
          if (!fetcher) {
            console.warn(`No rate fetcher found for type ${oracleType}; skipping`);
            continue;
          }

          let newRate: bigint;
          let hermesPublishTime: number = 0;
          let oracleAnswer: bigint = 0n;
          let updatedAt: number = 0;
          try {
            const result = await fetcher(chainId);
            if (typeof result === "bigint") {
              newRate = result;
            } else {
              newRate = result.rate;
              hermesPublishTime = result.publishTime;
            }
            console.log(`New rate: ${newRate.toString()}${hermesPublishTime ? ` (hermes publish_time=${hermesPublishTime})` : ""}`);
          } catch (error) {
            console.error(`Failed to fetch rate for ${oracleType}, continuing with oracle checks only`);
            newRate = 0n;
          }

          if (feedId) {
            // get info from pyth source
            console.log(`Getting price unsafe for ${feedId} on ${chainId} @ ${oracleAddress}`);
            const pythContract = new ethers.Contract(oracleAddress, PythAbi, provider);
            try {
              const response = await pythContract.getPriceUnsafe(feedId);
              console.log(`Response: ${response} `);
              const rate = BigInt(response[0].toString());
              const expo = parseInt(response[2].toString());
              // rate in wad from pyth
              oracleAnswer = pythPriceToWad(rate, expo);
              updatedAt = Number(response[3].toString()); // updatedAt is at index 3
            } catch (error: any) {
              // If PriceFeedNotFound (0x14aebe68), treat as uninitialized oracle
              if (error.data === "0x14aebe68") {
                console.log(`Price feed ${feedId} not found - treating as uninitialized oracle`);
                oracleAnswer = 0n;
                updatedAt = 0;
              } else {
                console.error(`Failed to read Pyth price for ${feedId}: ${error.message}`);
                oracleAnswer = 0n;
                updatedAt = 0;
              }
            }
          } else {
            try {
              const contract = new ethers.Contract(oracleAddress, REFERENCE_RATE_ABI, provider);

              // Try getRate() first (simpler, returns rate and isValid)
              try {
                const [rate, isValid] = await contract.getRate();
                oracleAnswer = BigInt(rate.toString());

                // Read the actual _updatedAt from the contract
                try {
                  const contractUpdatedAt = await contract._updatedAt();
                  updatedAt = Number(contractUpdatedAt.toString());
                  console.log(
                    `Using getRate() with _updatedAt: rate=${oracleAnswer.toString()}, isValid=${isValid}, updatedAt=${updatedAt}`,
                  );
                } catch (updatedAtError: any) {
                  // If _updatedAt is not available, set updatedAt=0 to force an update.
                  // Never use Date.now() as fallback — it masks staleness by making the
                  // age check always think the oracle was just updated.
                  updatedAt = 0;
                  console.log(
                    `_updatedAt not available, using fallback updatedAt=0: rate=${oracleAnswer.toString()}, isValid=${isValid}`,
                  );
                }

                if (!isValid) {
                  logger(`Oracle ${oracleAddress} is not valid`, "error");
                  oracleAnswer = 0n;
                  updatedAt = 0;
                }
              } catch (getRateError: any) {
                console.log(`getRate() not available, falling back to latestRoundData(): ${getRateError.message}`);

                // Fall back to latestRoundData() if getRate() doesn't exist
                const response = await contract.latestRoundData();
                oracleAnswer = BigInt(response[1].toString());
                updatedAt = Number(response[3].toString()); // updatedAt is at index 3
                console.log(`Using latestRoundData(): rate=${oracleAnswer.toString()}, updatedAt=${updatedAt}`);
              }
            } catch (error: any) {
              logger(`Failed to read oracle ${oracleAddress}: ${error.message}`, "error");
              // If we can't read the oracle, assume it's uninitialized
              oracleAnswer = 0n;
              updatedAt = 0;
            }
          }

          console.log(
            `Network=${network} type=${oracleType} oracle=${oracleAddress} onchain=${oracleAnswer.toString()} fetched=${newRate.toString()}`,
          );
          console.log(`Oracle address: ${oracleAddress}, FeedId: ${feedId || "none"}`);

          // Check if update is needed based on max age or max delta
          const currentTime = Math.floor(Date.now() / 1000);
          const ageSec = currentTime - updatedAt;
          const isMaxAgeExceeded = ageSec >= maxAgeSec;

          let isMaxDeltaExceeded = false;
          let percentDiff = 0;
          if (newRate > 0n) {
            const difference = oracleAnswer > newRate ? oracleAnswer - newRate : newRate - oracleAnswer;
            percentDiff = Number(difference * 10000n) / Number(newRate); // Convert to basis points
            isMaxDeltaExceeded = percentDiff > maxDeltaBps;
          }

          console.log(`Age check: ${ageSec}s (max: ${maxAgeSec}s) - ${isMaxAgeExceeded ? "EXCEEDED" : "OK"}`);
          console.log(
            `Delta check: ${percentDiff.toFixed(2)}bps (max: ${maxDeltaBps}bps) - ${isMaxDeltaExceeded ? "EXCEEDED" : "OK"}`,
          );

          // Update if either condition is met OR if oracle is uninitialized (oracleAnswer = 0)
          const isOracleUninitialized = oracleAnswer === 0n;
          let shouldUpdate = newRate > 0n && (isMaxAgeExceeded || isMaxDeltaExceeded || isOracleUninitialized);

          // For Pyth feeds: skip if Hermes data is not newer than what's already onchain.
          // This prevents paid no-op writes for session-based feeds (e.g. US10YR) outside
          // trading hours, where Hermes keeps returning the same stale payload.
          if (shouldUpdate && feedId && hermesPublishTime > 0 && hermesPublishTime <= updatedAt) {
            console.log(
              `Skipping ${oracleType}: Hermes publish_time (${hermesPublishTime}) is not newer than onchain (${updatedAt})`,
            );
            shouldUpdate = false;
          }

          console.log(
            `Oracle uninitialized: ${isOracleUninitialized}, newRate > 0: ${newRate > 0n}, shouldUpdate: ${shouldUpdate}`,
          );

          if (shouldUpdate) {
            const reason = isOracleUninitialized
              ? "oracle uninitialized"
              : isMaxAgeExceeded
                ? "max age exceeded"
                : "max delta exceeded";
            console.log(`Update needed for ${oracleType}! Reason: ${reason}`);
            try {
              await updateReferenceRate(provider, oracleAddress, newRate, feedId);
              console.log(`Successfully updated ${oracleType} oracle rate to new value`);
              // No delay needed - nonce is managed automatically
            } catch (error) {
              logger(`Failed to update ${oracleType} oracle rate: ${error}`, "error");
            }
          } else {
            console.log(`No update needed for ${oracleType} - both age and delta within limits`);
          }
        }
      } catch (err: any) {
        console.error(`Failed processing network ${network}: ${err?.message || err}`);
      }
    }
  } finally {
    const completionTime = new Date();
    const executionTimeMs = completionTime.getTime() - startTime.getTime();
    console.log(`\n========================================`);
    console.log(`Oracle crank completed`);
    console.log(`Execution time: ${(executionTimeMs / 1000).toFixed(2)}s`);
    console.log(`Remaining Lambda time: ${context?.getRemainingTimeInMillis?.() || "N/A"}ms`);
    console.log(`========================================\n`);
  }
};

const lambdaHandler = async (event: any, context: any, callback: any) => {
  try {
    await handlerInner(event, context);
    callback(null, true); // Callback with no error and a result of `true`
  } catch (error: any) {
    logger(`Cranking failed with exception: ${error.stack}, event: ${JSON.stringify(event)}`, "error");
    callback(error, null); // Callback with error
  } finally {
    // The sandbox freezes as soon as the handler returns — without this,
    // in-flight Slack posts (incl. the error above) are silently dropped.
    // Bounded by an internal timeout, so a hung Slack can't stall the crank.
    await flushSlack();
  }
  return true;
};

// For local testing, assuming AWS Lambda-like invocation
if (require.main === module) {
  lambdaHandler(null, null, (error: any, result: any) => {
    if (error) {
      console.error("Error:", error);
    } else {
      console.log("Result:", result);
    }
  });
}

export { lambdaHandler };
