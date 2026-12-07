import logger, { flushSlack } from "./util/logger";
import { fetchAllSwapCoreData, fetchIndexSourceData } from "./util/contractUtils";
import { storeMarketData, testDatabaseConnection } from "./util/databaseUtils";
import { processMarketDataForTimeframe } from "./util/averageUtils";
import { fetchFundingSourceData } from "./util/fundingUtils";
import { SWAP_CORE_CONTRACTS, NETWORK_CONFIGS, INDEX_SOURCES, FUNDING_SOURCES, initializeSecrets } from "./constants";
import { SwapCoreContract } from "./types";

/**
 * Creates SwapCore contract configurations for all networks
 */
function createSwapCoreContracts(): SwapCoreContract[] {
  const contracts: SwapCoreContract[] = [];

  for (const [network, address] of Object.entries(SWAP_CORE_CONTRACTS)) {
    const networkConfig = NETWORK_CONFIGS[network];
    if (networkConfig) {
      contracts.push({
        address,
        network,
        rpcUrl: networkConfig.rpcUrl
      });
    } else {
      logger(`No network configuration found for ${network}`, 'warn');
    }
  }

  return contracts;
}

const handlerInner = async (event: any, context: any) => {
  try {
    // Initialize DB credentials and RPC URLs from Secrets Manager
    await initializeSecrets();

    // One function serves every timeframe: each EventBridge rule passes its
    // timeframe in the event payload. TIMEFRAME env var remains as a fallback
    // for local runs (test-simple.ts, test-timeframes.sh).
    const timeframe = event?.timeframe || process.env.TIMEFRAME || '5m';
    logger(`Starting swap market data fetch for timeframe: ${timeframe}`, 'info');

    // Test database connection first
    const dbConnected = await testDatabaseConnection();
    if (!dbConnected) {
      throw new Error('Database connection failed');
    }

    // Create contract configurations
    const contracts = createSwapCoreContracts();
    if (contracts.length === 0) {
      throw new Error('No SwapCore contracts configured');
    }

    logger(`Fetching data from ${contracts.length} networks: ${contracts.map(c => c.network).join(', ')}`, 'info');

    // Fetch all market data, plus the index and funding sources no SwapCore market records
    const [swapCoreData, indexSourceData, fundingSourceData] = await Promise.all([
      fetchAllSwapCoreData(contracts),
      fetchIndexSourceData(INDEX_SOURCES),
      fetchFundingSourceData(FUNDING_SOURCES, timeframe),
    ]);
    const allMarketData = [...swapCoreData, ...indexSourceData];

    if (allMarketData.length === 0 && fundingSourceData.length === 0) {
      logger('No market data found', 'warn');
      return;
    }

    // Process market data based on timeframe (averages reference / base / up / lo rates)
    logger(`Calculating rates for ${timeframe} timeframe...`, 'info');
    const marketDataWithTimeframe = await processMarketDataForTimeframe(allMarketData.map(data => ({
      ...data,
      timeframe: timeframe
    })));

    // Funding rows are already the timeframe's, stamped at their settlement hour
    const rows = [...marketDataWithTimeframe, ...fundingSourceData];
    await storeMarketData(rows);

    logger(`Successfully processed ${rows.length} (market, tenor) rows for timeframe ${timeframe}`, 'info');
  } catch (error) {
    logger(`Error in handlerInner: ${error}`, 'error');
    throw error;
  }
}

const lambdaHandler = async (event: any, context: any, callback: any) => {
  try {
    await handlerInner(event, context);
    callback(null, true);
  } catch (error: any) {
    logger(`Market metrics failed with exception: ${error.stack}, event: ${JSON.stringify(event)}`, 'error');
    callback(error, null);
  } finally {
    // The sandbox freezes as soon as the handler returns — without this,
    // the in-flight Slack error post is silently dropped. Bounded by an
    // internal timeout, so a hung Slack can't stall the lambda.
    await flushSlack();
  }
  return true;
}

// For local testing
if (require.main === module) {
  lambdaHandler(null, null, (error: any, result: any) => {
    if (error) {
      console.error('Error:', error);
    } else {
      console.log('Result:', result);
    }
  });
}

export { lambdaHandler };
