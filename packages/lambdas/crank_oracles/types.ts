export interface MarketData {
  market_id: string;
  network: string;
  available_liquidity: string;
  swap_core_address: string;
  reference_rate: string;
  timeframe?: string;
}

export interface SwapCoreContract {
  address: string;
  network: string;
  rpcUrl: string;
}

export interface NetworkConfig {
  rpcUrl: string;
  chainId: number;
}

export interface DatabaseMarketData {
  market_id: string;
  network: string;
  available_liquidity: string;
  swap_core_address: string;
  reference_rate: string;
  timeframe?: string;
  timestamp: Date;
}

export interface HistoricalMarketData {
  market_id: string;
  network: string;
  reference_rate: string;
  timestamp: Date;
  timeframe?: string;
}
