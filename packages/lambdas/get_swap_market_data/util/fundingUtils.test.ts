import { HistoricalMarketData } from "../types";

jest.mock("./databaseUtils", () => ({ getLatestMarketData: jest.fn() }));
jest.mock("./contractUtils", () => ({
  ...jest.requireActual("./contractUtils"),
  fetchFundingHours: jest.fn(async () => []),
}));
jest.mock("./averageUtils", () => ({
  ...jest.requireActual("./averageUtils"),
  fetchHistoricalMarketData: jest.fn(),
}));
jest.mock("./logger", () => jest.fn());

import { fetchFundingSourceData } from "./fundingUtils";
import { getLatestMarketData } from "./databaseUtils";
import { fetchFundingHours } from "./contractUtils";
import { fetchHistoricalMarketData } from "./averageUtils";

const FEED = "0x037c26656c63008EfdF18712E284BeD95fd31014";
const ID = FEED.toLowerCase();
const source = { network: "base", address: FEED };
const HOUR_MS = 3600 * 1000;
const LATEST = new Date(500_023 * HOUR_MS);

const latest = getLatestMarketData as jest.Mock;
const hours = fetchFundingHours as jest.Mock;
const history = fetchHistoricalMarketData as jest.Mock;

// The latest stored row per timeframe.
function stored(byTimeframe: Record<string, Date>) {
  latest.mockImplementation(async (_id: string, _network: string, timeframe: string) =>
    byTimeframe[timeframe] ? { timestamp: byTimeframe[timeframe] } : null,
  );
}

// The `count` hourly rows through LATEST, each `rate`.
const hourRows = (count: number, rate: string) =>
  Array.from(
    { length: count },
    (_, i) => ({ reference_rate: rate, timestamp: new Date(LATEST.getTime() - (count - 1 - i) * HOUR_MS) }) as HistoricalMarketData,
  );

beforeEach(() => {
  jest.clearAllMocks();
});

describe("fetchFundingSourceData", () => {
  it("5m: writes the 1h rows, the hours after the latest stored one", async () => {
    stored({ "1h": LATEST });
    await fetchFundingSourceData([source], "5m");
    expect(latest).toHaveBeenCalledWith(ID, "base", "1h");
    expect(hours).toHaveBeenCalledWith(source, 500_023);
  });

  it("5m: reads just the latest hour when none is stored", async () => {
    stored({});
    await fetchFundingSourceData([source], "5m");
    expect(hours).toHaveBeenCalledWith(source, undefined);
  });

  it("1h: writes nothing, as the 5m run writes the hours", async () => {
    expect(await fetchFundingSourceData([source], "1h")).toEqual([]);
    expect(hours).not.toHaveBeenCalled();
    expect(latest).not.toHaveBeenCalled();
  });

  it("1d: averages the 24 hourly rows through the latest, stamped at it", async () => {
    stored({ "1h": LATEST, "1d": new Date(LATEST.getTime() - 24 * HOUR_MS) });
    const day = hourRows(24, "0.1");
    for (const row of day.slice(12)) row.reference_rate = "-0.05";
    history.mockResolvedValue(day);

    const rows = await fetchFundingSourceData([source], "1d");

    expect(history).toHaveBeenCalledWith(ID, "base", ID, 0, 23, { timeframe: "1h", until: LATEST });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ market_id: ID, swap_core_address: ID, tenor: 0, timeframe: "1d", timestamp: LATEST });
    expect(parseFloat(rows[0].reference_rate as string)).toBeCloseTo(0.025, 12);
  });

  it("1w / 1mo: average 168 / 720 hours", async () => {
    stored({ "1h": LATEST });
    history.mockImplementation(async (...args: any[]) => hourRows(args[4] + 1, "0.1"));
    const rows = [
      ...(await fetchFundingSourceData([source], "1w")),
      ...(await fetchFundingSourceData([source], "1mo")),
    ];
    expect(history.mock.calls.map((c) => c[4])).toEqual([167, 719]);
    expect(rows.map((r) => r.timeframe)).toEqual(["1w", "1mo"]);
    for (const row of rows) expect(parseFloat(row.reference_rate as string)).toBeCloseTo(0.1, 12);
  });

  it("writes no average over a window missing an hour, as a new source's or one after an outage", async () => {
    stored({ "1h": LATEST });
    for (const count of [1, 23]) {
      history.mockResolvedValue(hourRows(count, "0.1"));
      expect(await fetchFundingSourceData([source], "1d")).toEqual([]);
    }
  });

  it("counts an hour stored twice once: 23 hours and a duplicate are still a window short", async () => {
    stored({ "1h": LATEST });
    const rows = hourRows(23, "0.1");
    history.mockResolvedValue([...rows, rows[rows.length - 1]]);
    expect(await fetchFundingSourceData([source], "1d")).toEqual([]);
  });

  it("averages each hour once when one of 24 is stored twice", async () => {
    stored({ "1h": LATEST });
    const rows = hourRows(24, "0");
    rows[23].reference_rate = "0.24";
    history.mockResolvedValue([...rows, rows[23]]);
    const [row] = await fetchFundingSourceData([source], "1d");
    expect(parseFloat(row.reference_rate as string)).toBeCloseTo(0.01, 12);
  });

  it("writes no average when one already runs to the latest hour", async () => {
    stored({ "1h": LATEST, "1d": LATEST });
    expect(await fetchFundingSourceData([source], "1d")).toEqual([]);
    expect(history).not.toHaveBeenCalled();
  });

  it("skips a source whose read fails", async () => {
    latest.mockRejectedValue(new Error("db down"));
    expect(await fetchFundingSourceData([source], "5m")).toEqual([]);
  });
});
