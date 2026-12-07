import { calculateAverageRate } from "./averageUtils";
import { HistoricalMarketData } from "../types";

// Minimal row: only the rate fields matter to calculateAverageRate.
function row(reference_rate: string | null): HistoricalMarketData {
  return {
    market_id: "0x" + "aa".repeat(32),
    market_type: "buy_fix",
    network: "base",
    tenor: 2592000,
    reference_rate,
    base_rate: null,
    risk_premium_rate: null,
    available_liquidity: "0",
    lp_collateral: "0",
    timestamp: new Date(0),
    timeframe: "5m",
  };
}

describe("calculateAverageRate", () => {
  it("excludes null rows (invalid reads) from the average", () => {
    const avg = calculateAverageRate([row("0.04"), row(null), row("0.06")], "1h", "reference_rate");
    expect(parseFloat(avg as string)).toBeCloseTo(0.05, 12);
  });

  it("keeps genuine 0 and negative rates — 0 is not a sentinel", () => {
    const avg = calculateAverageRate([row("0"), row("-0.02"), row("0.02")], "1h", "reference_rate");
    expect(parseFloat(avg as string)).toBeCloseTo(0, 12);
  });

  it("returns null when every row is null", () => {
    expect(calculateAverageRate([row(null), row(null)], "1h", "reference_rate")).toBeNull();
  });
});
