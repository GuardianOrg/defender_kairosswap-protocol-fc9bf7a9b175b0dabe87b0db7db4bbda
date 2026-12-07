import mysql from "mysql2";
import util from "util";
import { MarketData, HistoricalMarketData } from "../types";
import { DB_HOST, DB_USER, DB_PASSWORD, DB_DATABASE } from "../constants";
import logger from "./logger";

type RateField = "reference_rate" | "base_rate" | "risk_premium_rate";
const RATE_FIELDS: RateField[] = ["reference_rate", "base_rate", "risk_premium_rate"];

/**
 * Get lookback hours based on timeframe for calculating averages
 */
export function getLookbackHoursForTimeframe(timeframe: string): number {
  switch (timeframe) {
    case "5m":
      return 0; // No lookback - use current oracle reading
    case "1h":
      return 1;
    case "1d":
      return 24;
    case "1w":
      return 168; // 7d
    case "1mo":
      return 720; // 30d
    default:
      return 0;
  }
}

function createConnectionPool() {
  return mysql.createPool({
    host: DB_HOST,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_DATABASE,
    connectionLimit: 10,
    connectTimeout: 60000,
    ssl: { rejectUnauthorized: false },
    // Timestamps are UTC (the API formats them with a Z), whatever the host's zone.
    timezone: "Z",
  });
}

/**
 * Fetches historical rows (5m unless `timeframe` says otherwise) for a specific (market, tenor) over the
 * `lookbackHours` up to now, or through `until` when given.
 * Used by the longer-timeframe lambdas to compute averages.
 * Scoped by `swap_core_address` so a redeployed SwapCore doesn't mix historical
 * samples from a prior deployment of the same market_id.
 */
export async function fetchHistoricalMarketData(
  marketId: string,
  network: string,
  swapCoreAddress: string,
  tenor: number,
  lookbackHours: number,
  { timeframe = "5m", until }: { timeframe?: string; until?: Date } = {},
): Promise<HistoricalMarketData[]> {
  const pool = createConnectionPool();
  const query = util.promisify(pool.query).bind(pool);

  try {
    const lookbackTime = new Date((until?.getTime() ?? Date.now()) - lookbackHours * 60 * 60 * 1000);

    // No upper bound without `until`: rows the database stamps can sit just past this host's clock.
    const selectQuery = `
      SELECT market_id, market_type, network, tenor, reference_rate, base_rate, risk_premium_rate,
             available_liquidity, lp_collateral, timeframe, timestamp
      FROM swap_market_history
      WHERE market_id = ? AND network = ? AND swap_core_address = ? AND tenor = ? AND timeframe = ?
        AND timestamp >= ? ${until ? "AND timestamp <= ?" : ""}
      ORDER BY timestamp ASC
    `;

    const results = await (query as any)(selectQuery, [
      marketId,
      network,
      swapCoreAddress,
      tenor,
      timeframe,
      lookbackTime,
      ...(until ? [until] : []),
    ]);

    return results.map((row: any) => ({
      market_id: row.market_id,
      market_type: row.market_type,
      network: row.network,
      tenor: row.tenor,
      reference_rate: row.reference_rate,
      base_rate: row.base_rate,
      risk_premium_rate: row.risk_premium_rate,
      available_liquidity: row.available_liquidity,
      lp_collateral: row.lp_collateral,
      timestamp: new Date(row.timestamp),
      timeframe: row.timeframe,
    }));
  } catch (error) {
    logger(`Error fetching historical data for market ${marketId} tenor ${tenor}: ${error}`, "error");
    throw error;
  } finally {
    pool.end();
  }
}

/**
 * Averages a single rate field across a series of historical rows.
 * Returns null when no usable data points exist.
 */
export function calculateAverageRate(
  historicalData: HistoricalMarketData[],
  period: string,
  rateType: RateField,
): string | null {
  if (historicalData.length === 0) {
    logger(`No historical data available for ${period} ${rateType} average`, "warn");
    return null;
  }

  // NULL rows (invalid oracle reads) become NaN and drop out here, so they
  // can't drag the average. 0 and negative rates are genuine values and stay.
  const rates = historicalData
    .map(data => (data[rateType] === null ? NaN : parseFloat(data[rateType] as string)))
    .filter(rate => !isNaN(rate));

  if (rates.length === 0) {
    logger(`No valid ${rateType} values found for ${period} average`, "warn");
    return null;
  }

  const sum = rates.reduce((acc, rate) => acc + rate, 0);
  const average = sum / rates.length;

  logger(
    `Calculated ${period} ${rateType} average: ${average} from ${rates.length} data points`,
    "debug",
  );

  return average.toFixed(18);
}

type RateBundle = {
  reference_rate: string | null;
  base_rate: string | null;
  risk_premium_rate: string | null;
};

/**
 * Computes averages for all four rate fields based on the configured timeframe.
 * For 5m timeframe, returns the current oracle readings unchanged.
 * For 1h / 1d / 1w / 1mo, averages 5m historical rows over the lookback window.
 */
export async function calculateRatesForTimeframe(
  marketId: string,
  network: string,
  swapCoreAddress: string,
  tenor: number,
  timeframe: string,
  current: RateBundle,
): Promise<RateBundle> {
  if (timeframe === "5m") return current;

  try {
    const lookbackHours = getLookbackHoursForTimeframe(timeframe);
    logger(
      `Averaging ${timeframe} rates for market ${marketId} tenor=${tenor} (${lookbackHours}h lookback)`,
      "debug",
    );

    const historicalData = await fetchHistoricalMarketData(
      marketId,
      network,
      swapCoreAddress,
      tenor,
      lookbackHours,
    );

    if (historicalData.length === 0) {
      logger(
        `No 5m historical data for ${timeframe} ${marketId} tenor=${tenor}, falling back to current rates`,
        "warn",
      );
      return current;
    }

    const out: RateBundle = { ...current };
    for (const field of RATE_FIELDS) {
      const avg = calculateAverageRate(historicalData, timeframe, field);
      if (avg !== null) out[field] = avg;
    }
    return out;
  } catch (error) {
    logger(
      `Error averaging ${timeframe} rates for ${marketId} tenor=${tenor}: ${error}`,
      "error",
    );
    return current;
  }
}

/**
 * Overlays the calculated rate bundle onto a MarketData row.
 */
export function updateRatesForTimeframe(marketData: MarketData, rates: RateBundle): MarketData {
  return {
    ...marketData,
    reference_rate: rates.reference_rate,
    base_rate: rates.base_rate,
    risk_premium_rate: rates.risk_premium_rate,
  };
}

/**
 * Processes a list of (market, tenor) rows, replacing 5m rates with timeframe-averaged
 * rates where applicable.
 */
export async function processMarketDataForTimeframe(
  marketDataList: MarketData[],
): Promise<MarketData[]> {
  logger(`Processing ${marketDataList.length} rows for timeframe calculations...`, "info");

  const processed: MarketData[] = [];

  for (const marketData of marketDataList) {
    try {
      const timeframe = marketData.timeframe || "5m";
      const calculatedRates = await calculateRatesForTimeframe(
        marketData.market_id,
        marketData.network,
        marketData.swap_core_address,
        marketData.tenor,
        timeframe,
        {
          reference_rate: marketData.reference_rate,
          base_rate: marketData.base_rate,
          risk_premium_rate: marketData.risk_premium_rate,
        },
      );

      processed.push(updateRatesForTimeframe(marketData, calculatedRates));
    } catch (error) {
      logger(
        `Error processing ${marketData.timeframe} rates for ${marketData.market_id} tenor=${marketData.tenor}: ${error}`,
        "error",
      );
      processed.push(marketData);
    }
  }

  logger(`Successfully processed ${processed.length} rows for timeframe calculations`, "info");
  return processed;
}
