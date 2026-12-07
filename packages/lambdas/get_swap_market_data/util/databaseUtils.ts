import mysql from "mysql2";
import util from "util";
import { MarketData, DatabaseMarketData } from "../types";
import { DB_HOST, DB_USER, DB_PASSWORD, DB_DATABASE } from "../constants";
import logger from "./logger";

/**
 * Creates a MySQL connection pool
 */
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

const COLUMNS =
  "market_id, market_type, network, swap_core_address, timeframe, tenor, reference_rate, base_rate, risk_premium_rate, available_liquidity, lp_collateral";

/**
 * Stores market data in the database. One row per (market, tenor) per tick.
 * A row's own `timestamp` is stored; without one the database defaults it to CURRENT_TIMESTAMP.
 */
export async function storeMarketData(marketDataList: MarketData[]): Promise<void> {
  if (marketDataList.length === 0) {
    logger("No market data to store", "info");
    return;
  }

  const pool = createConnectionPool();
  const query = util.promisify(pool.query).bind(pool);

  try {
    logger(`Storing ${marketDataList.length} (market, tenor) rows...`, "info");

    const values = (data: MarketData) => [
      data.market_id,
      data.market_type,
      data.network,
      data.swap_core_address,
      data.timeframe,
      data.tenor,
      data.reference_rate,
      data.base_rate,
      data.risk_premium_rate,
      data.available_liquidity,
      data.lp_collateral,
    ];

    if (marketDataList.length > 0) {
      logger(`Sample row being stored: ${JSON.stringify(marketDataList[0], null, 2)}`, "debug");
    }

    // One statement, so a failed run stores nothing and its retry can't duplicate rows.
    await (query as any)(`INSERT INTO swap_market_history (${COLUMNS}, timestamp) VALUES ?`, [
      marketDataList.map(data => [...values(data), data.timestamp ?? mysql.raw("CURRENT_TIMESTAMP")]),
    ]);

    logger(`Successfully stored ${marketDataList.length} rows`, "info");
  } catch (error) {
    logger(`Error storing market data: ${error}`, "error");
    throw error;
  } finally {
    pool.end();
  }
}

/**
 * Tests the database connection
 */
export async function testDatabaseConnection(): Promise<boolean> {
  const pool = createConnectionPool();
  const query = util.promisify(pool.query).bind(pool);

  try {
    await (query as any)("SELECT 1 as test");
    logger("Database connection test successful", "info");
    return true;
  } catch (error) {
    logger(`Database connection test failed: ${error}`, "error");
    return false;
  } finally {
    pool.end();
  }
}

/**
 * Gets the latest market data for a specific market, of one timeframe when `timeframe` is given
 */
export async function getLatestMarketData(
  marketId: string,
  network: string,
  timeframe?: string,
): Promise<DatabaseMarketData | null> {
  const pool = createConnectionPool();
  const query = util.promisify(pool.query).bind(pool);

  try {
    const result = (await (query as any)(
      `
      SELECT * FROM swap_market_history
      WHERE market_id = ? AND network = ? ${timeframe !== undefined ? "AND timeframe = ?" : ""}
      ORDER BY timestamp DESC
      LIMIT 1
    `,
      timeframe !== undefined ? [marketId, network, timeframe] : [marketId, network],
    )) as any[];

    return result.length > 0 ? result[0] : null;
  } catch (error) {
    logger(`Error fetching latest market data: ${error}`, "error");
    throw error;
  } finally {
    pool.end();
  }
}

/**
 * Gets market data count for a specific network
 */
export async function getMarketDataCount(network: string): Promise<number> {
  const pool = createConnectionPool();
  const query = util.promisify(pool.query).bind(pool);

  try {
    const result = (await (query as any)(
      `
      SELECT COUNT(*) as count FROM swap_market_history
      WHERE network = ?
    `,
      [network],
    )) as any[];

    return result[0].count;
  } catch (error) {
    logger(`Error fetching market data count: ${error}`, "error");
    throw error;
  } finally {
    pool.end();
  }
}
