import { describe, expect, test } from "bun:test";
import { zipSync, strToU8 } from "fflate";
import { readFileSync } from "fs";
import { join } from "path";
import { parseDecimalWad } from "./decimal";
import {
  archiveMonths,
  deribitExpiryMs,
  liveQuarterlies,
  parseBinanceArchiveFunding,
  parseBinanceFunding,
  parseBorosMarkets,
  parseDeribitFutures,
  parseHyperliquidFunding,
  parseTickerPrice,
} from "./sources";

const utc = (iso: string) => BigInt(Date.parse(iso));

describe("liveQuarterlies", () => {
  test("after the September expiry: December and March", () => {
    expect(liveQuarterlies("BTCUSDT", utc("2026-10-01T17:00:00Z"))).toEqual([
      { symbol: "BTCUSDT_261225", expiryMs: utc("2026-12-25T08:00:00Z") },
      { symbol: "BTCUSDT_270326", expiryMs: utc("2027-03-26T08:00:00Z") },
    ]);
  });

  test("rolls over at expiry, 08:00 UTC on the last Friday", () => {
    expect(liveQuarterlies("BTCUSDT", utc("2026-12-25T07:59:59Z"))[0].symbol).toBe("BTCUSDT_261225");
    expect(liveQuarterlies("BTCUSDT", utc("2026-12-25T08:00:00Z")).map((q) => q.symbol)).toEqual([
      "BTCUSDT_270326",
      "BTCUSDT_270625",
    ]);
  });
});

describe("parsers", () => {
  test("Hyperliquid fundingHistory keeps the requested coin", () => {
    const rows = parseHyperliquidFunding(
      [
        { coin: "BTC", fundingRate: "0.0000125", premium: "0", time: 1790877600059 },
        { coin: "ETH", fundingRate: "0.0000100", premium: "0", time: 1790877600059 },
      ],
      "BTC",
    );
    expect(rows).toEqual([{ timeMs: 1790877600059n, rateWad: 125n * 10n ** 11n }]);
  });

  test("Boros markets: prefix filter, JSON-number rates, resume token", () => {
    const market = (symbol: string, tokenId: number, apr: number, volume: number) => ({
      marketId: 1,
      tokenId,
      imData: { symbol, maturity: 1795737600 },
      data: { lastTradedApr: apr, volume24h: volume, markApr: apr },
    });
    const { markets, resumeToken } = parseBorosMarkets(
      {
        results: [market("HYPERLIQUID-BTC-27NOV2026", 3, 0.08274340764650688, 4500), market("BINANCE-ETH-27NOV2026", 3, 0.05, 1)],
        resumeToken: "abc",
      },
      "HYPERLIQUID-BTC-",
    );
    expect(markets).toEqual([
      { tokenId: 3, maturityMs: 1795737600000n, aprWad: parseDecimalWad("0.08274340764650688"), volume24h: 4500n * 10n ** 18n },
    ]);
    expect(resumeToken).toBe("abc");
    expect(parseBorosMarkets({ results: [], resumeToken: null }, "X").resumeToken).toBeUndefined();
  });

  test("Binance funding: interval from the gap to the previous print", () => {
    const h = 3_600_000;
    const prints = parseBinanceFunding([
      { symbol: "BTCUSDT", fundingTime: 16 * h + 2, fundingRate: "0.00006606", markPrice: "1" },
      { symbol: "BTCUSDT", fundingTime: 0, fundingRate: "0.00007697", markPrice: "1" },
      { symbol: "BTCUSDT", fundingTime: 8 * h + 1, fundingRate: "-0.00000244", markPrice: "1" },
      { symbol: "BTCUSDT", fundingTime: 12 * h, fundingRate: "0.00001", markPrice: "1" },
    ]);
    expect(prints.map((p) => p.intervalHours)).toEqual([8n, 8n, 4n, 4n]);
    expect(prints[1].rateWad).toBe(-244n * 10n ** 10n);
  });

  test("Deribit futures: dated instruments at mark, perpetual skipped, index as spot", () => {
    expect(deribitExpiryMs("BTC-27NOV26")).toBe(utc("2026-11-27T08:00:00Z"));
    expect(deribitExpiryMs("BTC-3OCT26")).toBe(utc("2026-10-03T08:00:00Z"));
    expect(deribitExpiryMs("BTC-PERPETUAL")).toBeNull();
    const { futures, indexWad } = parseDeribitFutures({
      result: [
        { instrument_name: "BTC-PERPETUAL", mark_price: 84530.1, estimated_delivery_price: 84523.21 },
        { instrument_name: "BTC-27NOV26", mark_price: 85241.08, estimated_delivery_price: 84523.21, last: 85207.5 },
        { instrument_name: "BTC-25DEC26", mark_price: null, estimated_delivery_price: 84523.21 },
      ],
    });
    expect(indexWad).toBe(parseDecimalWad("84523.21"));
    expect(futures).toEqual([{ expiryMs: utc("2026-11-27T08:00:00Z"), priceWad: parseDecimalWad("85241.08") }]);
  });

  test("Binance archive: the September 2026 file as published", () => {
    const zip = new Uint8Array(readFileSync(join(import.meta.dir, "testdata/BTCUSDT-fundingRate-2026-09.zip")));
    const prints = parseBinanceArchiveFunding(zip);
    expect(prints.length).toBe(90);
    expect(prints[0]).toEqual({ timeMs: 1788220800005n, rateWad: parseDecimalWad("0.00008482"), intervalHours: 8n });
    expect(prints[89]).toEqual({ timeMs: 1790784000002n, rateWad: parseDecimalWad("0.00006606"), intervalHours: 8n });
  });

  test("Binance archive: fails closed on another layout", () => {
    const csv = (text: string) => zipSync({ "f.csv": strToU8(text) });
    expect(() => parseBinanceArchiveFunding(csv("calc_time,last_funding_rate\n1,0.0001"))).toThrow();
    expect(() => parseBinanceArchiveFunding(csv("calc_time,funding_interval_hours,last_funding_rate\n1,0,0.0001"))).toThrow();
    expect(() => parseBinanceArchiveFunding(zipSync({ "a.csv": strToU8(""), "b.csv": strToU8("") }))).toThrow();
  });

  test("archive months: the complete months before now, latest first", () => {
    expect(archiveMonths(utc("2026-10-07T12:00:00Z"), 4)).toEqual(["2026-09", "2026-08", "2026-07", "2026-06"]);
    expect(archiveMonths(utc("2027-01-01T00:00:00Z"), 2)).toEqual(["2026-12", "2026-11"]);
  });

  test("ticker price must be for the requested symbol", () => {
    expect(parseTickerPrice({ symbol: "BTCUSDT", price: "84532.00000000" }, "BTCUSDT")).toBe(84532n * 10n ** 18n);
    expect(() => parseTickerPrice({ symbol: "ETHUSDT", price: "1" }, "BTCUSDT")).toThrow();
  });
});
