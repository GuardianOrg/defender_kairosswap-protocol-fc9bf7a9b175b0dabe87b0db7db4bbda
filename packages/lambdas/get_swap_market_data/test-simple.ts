#!/usr/bin/env ts-node

/**
 * Simple test script without Slack logging
 */

import * as dotenv from 'dotenv';
import { fetchAllSwapCoreData } from "./util/contractUtils";
import { storeMarketData, testDatabaseConnection } from "./util/databaseUtils";
import { processMarketDataForTimeframe } from "./util/averageUtils";
import { SWAP_CORE_CONTRACTS, NETWORK_CONFIGS } from "./constants";
import { SwapCoreContract } from "./types";

dotenv.config();

// Simple console logger without Slack
const logger = (message: any, level: string = 'info') => {
  console.log(`[${level.toUpperCase()}] ${message}`);
};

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

async function test() {
  try {
    const timeframe = process.env.TIMEFRAME || '5m';
    logger(`Starting swap market data fetch for timeframe: ${timeframe}`);
    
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

    logger(`Fetching data from ${contracts.length} networks: ${contracts.map(c => c.network).join(', ')}`);

    // Fetch all market data
    const allMarketData = await fetchAllSwapCoreData(contracts);
    
    if (allMarketData.length === 0) {
      logger('No market data found', 'warn');
      return;
    }

    logger(`Found ${allMarketData.length} markets total`);

    // Process market data based on timeframe
    logger(`Calculating rates for ${timeframe} timeframe...`);
    const marketDataWithTimeframe = await processMarketDataForTimeframe(allMarketData.map(data => ({
      ...data,
      timeframe: timeframe
    })));

    // Store in database
    await storeMarketData(marketDataWithTimeframe);
    
    logger(`Successfully processed ${marketDataWithTimeframe.length} market records for timeframe ${timeframe}`);
    
    // Show sample data
    if (marketDataWithTimeframe.length > 0) {
      const sample = marketDataWithTimeframe[0];
      logger(`Sample market data:`, 'info');
      logger(`  Market ID: ${sample.market_id}`, 'info');
      logger(`  Network: ${sample.network}`, 'info');
      logger(`  Reference Rate: ${sample.reference_rate}`, 'info');
      logger(`  Base Rate: ${sample.base_rate}`, 'info');
      logger(`  Timeframe: ${sample.timeframe}`, 'info');
    }
    
  } catch (error) {
    logger(`Error: ${error}`, 'error');
    process.exit(1);
  }
}

test();
