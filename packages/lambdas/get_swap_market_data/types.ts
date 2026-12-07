export type MarketType = "buy_fix" | "buy_var";

export interface MarketData {
  market_id: string;
  // Null for an index source's rows, which have no market side.
  market_type: MarketType | null;
  network: string;
  swap_core_address: string;
  tenor: number;
  // Rate fields are null when the oracle read was invalid at sample time.
  // Rates are signed (can be negative or cross 0), so 0 is a real value and
  // must never be used as a missing-data sentinel.
  reference_rate: string | null;
  base_rate: string | null;
  risk_premium_rate: string | null;
  available_liquidity: string;
  lp_collateral: string;
  timeframe?: string;
  // When the row's rate applies: a funding settlement's hour. Absent, the database stamps the insert time.
  timestamp?: Date;
}

export interface SwapCoreContract {
  address: string;
  network: string;
  rpcUrl: string;
}

export interface IndexSource {
  network: string;
  address: string;
}

export interface NetworkConfig {
  rpcUrl: string;
  chainId: number;
}

export interface DatabaseMarketData extends MarketData {
  timestamp: Date;
}

export interface HistoricalMarketData {
  market_id: string;
  market_type: MarketType | null;
  network: string;
  tenor: number;
  reference_rate: string | null;
  base_rate: string | null;
  risk_premium_rate: string | null;
  available_liquidity: string;
  lp_collateral: string;
  timestamp: Date;
  timeframe?: string;
}
