import {
  ConsensusAggregationByFields,
  CronCapability,
  EVMClient,
  HTTPClient,
  Runner,
  TxStatus,
  bytesToBase64,
  bytesToHex,
  frequencyList,
  getNetwork,
  handler,
  json,
  median,
  ok,
  prepareReportRequest,
  type FrequencyListEntry,
  type HTTPSendRequester,
  type Runtime,
} from "@chainlink/cre-sdk";
import { isAddress, zeroAddress, type Address } from "viem";
import { z } from "zod";
import { parsePercentWad } from "./decimal";
import {
  MS_PER_HOUR,
  SPREAD_WINDOW_HOURS,
  TENORS,
  basisAtTenor,
  boros30d,
  computeCenters,
  hyperliquidHourlyApr,
  spreadEndHour,
  trailing24hMean,
  venueSpread,
  type FundingPrint,
  type BorosMarket,
  type Future,
  type HourlyRate,
  type Tenor,
} from "./pricing";
import {
  archiveMonths,
  liveQuarterlies,
  parseBinanceArchiveFunding,
  parseBinanceFunding,
  parseBorosMarkets,
  parseDeribitFutures,
  parseHyperliquidFunding,
  parseTickerPrice,
  toFuture,
} from "./sources";
import { agreedInputs, encodePricingReport, observeInputs, type InputObservation } from "./report";

/**
 * fundingHistory returns at most 500 rows. The spread window ends at the funding venue's latest
 * print, up to ~32 days back on the archive, so Hyperliquid history reaches back ~2,940 hours.
 */
const HL_PAGE_ROWS = 500;
const HL_MAX_PAGES = 6;
const BOROS_MAX_PAGES = 2;
/**
 * Monthly archive files read for the spread: the latest (unpublished until ~08:00 UTC on the 1st,
 * when a 404 is expected) and three more, so the 90 days are covered either way.
 */
const BINANCE_ARCHIVE_MONTHS = 4;
/** Hyperliquid history older than this at the latest print is treated as unavailable. */
const HL_MAX_STALENESS_HOURS = 2n;

const UINT64_MAX = (1n << 64n) - 1n;
/** EVM ReceiverContractExecutionStatus.REVERTED; the SDK does not re-export the EVM enum. */
const RECEIVER_REVERTED = 1;

// z.string().url() needs the URL global, which QuickJS lacks.
const httpsUrl = z.string().regex(/^https:\/\/[^\s/?#]+(\/[^\s]*)?$/, "must be an https URL");
const percent = z.string().regex(/^-?(0|[1-9]\d*)(\.\d{1,18})?$/);
const premium = z.string().regex(/^(0|[1-9]\d*)(\.\d{1,18})?$/, "premiums are non-negative percents");
const premiumLevels = z.object({ fair: z.tuple([premium, premium]), p75: z.tuple([premium, premium]), p95: z.tuple([premium, premium]) });

const shared = {
  schedule: z.string().refine((s) => s.trim().split(/\s+/).length === 6, "cron schedule must have 6 fields"),
  coin: z.string().min(1),
  hyperliquidInfoUrl: httpsUrl,
  borosMarketsUrl: httpsUrl,
  borosSymbolPrefix: z.string().min(1),
  binanceSymbol: z.string().min(1),
  binanceFundingUrl: httpsUrl,
  binanceFuturesTickerUrl: httpsUrl,
  binanceSpotTickerUrl: httpsUrl,
  /** Monthly `fundingRate` archive root, e.g. https://data.binance.vision/data/futures/um/monthly/fundingRate */
  binanceArchiveUrl: httpsUrl,
  /**
   * Basis: Binance quarterlies and spot (3 calls) or Deribit futures and index (1). The DON's
   * nodes get HTTP 451 from Binance futures; basis is arbitraged, so Deribit stands in.
   */
  basisVenue: z.enum(["binance", "deribit"]),
  /**
   * Funding for the spread: the Binance API (1 call, HTTP 451 on the DON) or its monthly archive
   * (4). Must be Binance: the premiums were fitted to Hyperliquid − Binance. A run allows 15 calls:
   * Hyperliquid ≤6 + Boros ≤2 + basis + funding.
   */
  fundingVenue: z.enum(["binance", "binanceArchive"]),
  deribitCurrency: z.string().min(1),
  deribitBookSummaryUrl: httpsUrl,
  borosMaxGapPercent: percent.nullable(),
  premiumLevel: z.enum(["fair", "p75", "p95"]),
  /** [buy_fixed, buy_floating] premium in percentage points, from the study's premium_pairs.json. */
  premiumPairs: z.object({ "30": premiumLevels, "60": premiumLevels, "90": premiumLevels }),
};

const configSchema = z.discriminatedUnion("mode", [
  // Fetch, price and log; never writes.
  z.object({ mode: z.literal("local-simulation"), ...shared }).strict(),
  z
    .object({
      mode: z.literal("production"),
      chainSelectorName: z.string().min(1),
      receiver: z.string().refine((a) => isAddress(a) && a.toLowerCase() !== zeroAddress, "receiver must be a nonzero address"),
      gasLimit: z.string().regex(/^[1-9]\d*$/).refine((g) => BigInt(g) <= UINT64_MAX, "gasLimit must fit uint64"),
      ...shared,
    })
    .strict(),
]);

export type Config = z.infer<typeof configSchema>;

const SOURCES = [
  "hyperliquid",
  "boros",
  "binanceFunding",
  "binanceFutures",
  "binanceSpot",
  "binanceArchive",
  "deribitFutures",
] as const;
type SourceName = (typeof SOURCES)[number];

/**
 * What each node reports: its pricing inputs with availability flags (see `InputObservation`), all
 * medianed, and each source's status (`ok`, `http <code>`, `transport: …`, `parse: …`, `stale`,
 * `off`) counted across nodes, so a log shows why an input was missing and on how many nodes.
 */
type Observation = InputObservation & Record<SourceName, string>;
type Aggregated = InputObservation & Record<SourceName, FrequencyListEntry<string>[]>;

/** A failure whose message is the status reported for its source. */
class SourceError extends Error {}

const describe = (e: unknown): string => String(e instanceof Error ? e.message : e).slice(0, 120);

function send(sender: HTTPSendRequester, request: Parameters<HTTPSendRequester["sendRequest"]>[0]) {
  let response;
  try {
    response = sender.sendRequest(request).result();
  } catch (e) {
    throw new SourceError(`transport: ${describe(e)}`);
  }
  if (!ok(response)) throw new SourceError(`http ${response.statusCode}`);
  return response;
}

function parse<T>(read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw new SourceError(`parse: ${describe(e)}`);
  }
}

const getJson = (sender: HTTPSendRequester, url: string): unknown => {
  const response = send(sender, { url, method: "GET" });
  return parse(() => json(response));
};

const probe = <T>(fetch: () => T): { value: T | null; status: string } => {
  try {
    return { value: fetch(), status: "ok" };
  } catch (e) {
    return { value: null, status: e instanceof SourceError ? e.message : `error: ${describe(e)}` };
  }
};

function fetchHyperliquid(sender: HTTPSendRequester, config: Config, startMs: bigint, nowMs: bigint): HourlyRate[] {
  const rows: HourlyRate[] = [];
  let start = startMs;
  for (let page = 0; page < HL_MAX_PAGES; page++) {
    const body = JSON.stringify({ type: "fundingHistory", coin: config.coin, startTime: Number(start), endTime: Number(nowMs) });
    const response = send(sender, {
      url: config.hyperliquidInfoUrl,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bytesToBase64(new TextEncoder().encode(body)),
    });
    const batch = parse(() => parseHyperliquidFunding(json(response), config.coin));
    rows.push(...batch);
    if (batch.length < HL_PAGE_ROWS) break;
    start = batch[batch.length - 1].timeMs + 1n;
  }
  return rows;
}

function fetchBoros(sender: HTTPSendRequester, config: Config): BorosMarket[] {
  const markets: BorosMarket[] = [];
  let url = config.borosMarketsUrl;
  for (let page = 0; page < BOROS_MAX_PAGES; page++) {
    const body = getJson(sender, url);
    const parsed = parse(() => parseBorosMarkets(body, config.borosSymbolPrefix));
    markets.push(...parsed.markets);
    if (!parsed.resumeToken) return markets;
    url = `${config.borosMarketsUrl}&resumeToken=${encodeURIComponent(parsed.resumeToken)}`;
  }
  throw new SourceError("pages: more than the page budget");
}

function fetchBinanceFunding(sender: HTTPSendRequester, config: Config, nowMs: bigint): FundingPrint[] {
  const start = nowMs - (SPREAD_WINDOW_HOURS + 24n) * MS_PER_HOUR;
  const body = getJson(sender, `${config.binanceFundingUrl}?symbol=${config.binanceSymbol}&startTime=${start}&limit=1000`);
  return parse(() => parseBinanceFunding(body));
}

/** Both live quarterlies; the status lists each one's outcome. */
function fetchBinanceFutures(sender: HTTPSendRequester, config: Config, nowMs: bigint): { futures: Future[]; status: string } {
  const futures: Future[] = [];
  const statuses: string[] = [];
  for (const q of liveQuarterlies(config.binanceSymbol, nowMs)) {
    const r = probe(() => {
      const body = getJson(sender, `${config.binanceFuturesTickerUrl}?symbol=${q.symbol}`);
      return parse(() => parseTickerPrice(body, q.symbol));
    });
    if (r.value !== null) futures.push(toFuture(q, r.value));
    statuses.push(`${q.symbol}: ${r.status}`);
  }
  return { futures, status: statuses.join("; ") };
}

function fetchDeribitFutures(sender: HTTPSendRequester, config: Config): { futures: Future[]; indexWad: bigint } {
  const body = getJson(sender, `${config.deribitBookSummaryUrl}?currency=${config.deribitCurrency}&kind=future`);
  return parse(() => parseDeribitFutures(body));
}

/** The last `BINANCE_ARCHIVE_MONTHS` monthly files; only the latest may be missing (not yet published). */
function fetchBinanceArchive(sender: HTTPSendRequester, config: Config, nowMs: bigint): FundingPrint[] {
  const prints: FundingPrint[] = [];
  archiveMonths(nowMs, BINANCE_ARCHIVE_MONTHS).forEach((month, i) => {
    const symbol = config.binanceSymbol;
    const url = `${config.binanceArchiveUrl}/${symbol}/${symbol}-fundingRate-${month}.zip`;
    let response;
    try {
      response = send(sender, { url, method: "GET" });
    } catch (e) {
      if (i === 0 && e instanceof SourceError && e.message === "http 404") return;
      throw e;
    }
    prints.push(...parse(() => parseBinanceArchiveFunding(response.body)));
  });
  return prints;
}

/** Runs on every node: fetch each source independently and compute the pricing inputs. */
const observe = (sender: HTTPSendRequester, config: Config, nowMsText: string): Observation => {
  const nowMs = BigInt(nowMsText);
  const off = { value: null, status: "off" };

  // Funding first: its latest print sets how far back the Hyperliquid history must reach.
  const binance = config.fundingVenue === "binance" ? probe(() => fetchBinanceFunding(sender, config, nowMs)) : off;
  const archive =
    config.fundingVenue === "binanceArchive" ? probe(() => fetchBinanceArchive(sender, config, nowMs)) : off;
  const funding = binance.value ?? archive.value;
  const nowHour = nowMs / MS_PER_HOUR;
  const fundingEnd = funding === null ? null : spreadEndHour(nowHour, funding);
  const hlFromHour =
    fundingEnd !== null && fundingEnd - SPREAD_WINDOW_HOURS < nowHour - 25n ? fundingEnd - SPREAD_WINDOW_HOURS : nowHour - 25n;
  const hlFetch = probe(() => fetchHyperliquid(sender, config, hlFromHour * MS_PER_HOUR, nowMs));
  const boros = probe(() => fetchBoros(sender, config));

  const binanceBasis = config.basisVenue === "binance";
  const binanceFutures = binanceBasis ? fetchBinanceFutures(sender, config, nowMs) : { futures: [], status: "off" };
  const binanceSpot = binanceBasis
    ? probe(() => {
        const body = getJson(sender, `${config.binanceSpotTickerUrl}?symbol=${config.binanceSymbol}`);
        return parse(() => parseTickerPrice(body, config.binanceSymbol));
      })
    : off;
  const deribitFutures = binanceBasis ? off : probe(() => fetchDeribitFutures(sender, config));
  const [futures, spot] = binanceBasis
    ? [binanceFutures.futures, binanceSpot.value]
    : [deribitFutures.value?.futures ?? [], deribitFutures.value?.indexWad ?? null];

  const hl = hyperliquidHourlyApr(hlFetch.value ?? []);
  const asOfHour = [...hl.keys()].reduce((a, b) => (b > a ? b : a), 0n);
  const hlFresh = asOfHour > 0n && nowHour - asOfHour <= HL_MAX_STALENESS_HOURS;
  const spreadEnd = funding === null ? null : spreadEndHour(asOfHour, funding);

  return {
    ...observeInputs({
      boros30: boros.value === null ? null : boros30d(boros.value, nowMs),
      basis30: spot === null ? null : basisAtTenor(futures, spot, nowMs, 30n),
      basis90: spot === null ? null : basisAtTenor(futures, spot, nowMs, 90n),
      spread: hlFresh && funding !== null && spreadEnd !== null ? venueSpread(hl, funding, spreadEnd) : null,
      hl24hMean: hlFresh ? trailing24hMean(hl, asOfHour) : null,
    }),
    hyperliquid: hlFetch.status === "ok" && !hlFresh ? "stale" : hlFetch.status,
    boros: boros.status,
    binanceFunding: binance.status,
    binanceFutures: binanceFutures.status,
    binanceSpot: binanceSpot.status,
    binanceArchive: archive.status,
    deribitFutures: deribitFutures.status,
  };
};

/** WAD fraction → percent with 4 decimals, for logs. */
const asPercent = (wad: bigint): string => {
  const bp = (wad * 1_000_000n) / 10n ** 18n; // 1e-4 percent units
  const sign = bp < 0n ? "-" : "";
  const abs = bp < 0n ? -bp : bp;
  return `${sign}${abs / 10_000n}.${String(abs % 10_000n).padStart(4, "0")}`;
};

const onCronTrigger = (runtime: Runtime<Config>): string => {
  const config = runtime.config;
  // DON time, so every node prices the same instant.
  const nowMs = runtime.now().getTime();

  const o = new HTTPClient()
    .sendRequest(
      runtime,
      observe,
      ConsensusAggregationByFields<Observation, Aggregated>({
        boros30: median,
        boros30Ok: median,
        basis30: median,
        basis30Ok: median,
        basis90: median,
        basis90Ok: median,
        spread: median,
        spreadOk: median,
        hl24hMean: median,
        hl24hMeanOk: median,
        hyperliquid: frequencyList,
        boros: frequencyList,
        binanceFunding: frequencyList,
        binanceFutures: frequencyList,
        binanceSpot: frequencyList,
        binanceArchive: frequencyList,
        deribitFutures: frequencyList,
      }),
    )(config, String(nowMs))
    .result();

  const borosMaxGapWad = config.borosMaxGapPercent === null ? null : parsePercentWad(config.borosMaxGapPercent);
  const centers = computeCenters(agreedInputs(o, borosMaxGapWad));
  const quotes = TENORS.map((tenor) => {
    const [up, lo] = config.premiumPairs[tenor][config.premiumLevel].map(parsePercentWad);
    const c = centers[tenor].rateWad;
    return { tenor, center: asPercent(c), source: centers[tenor].source, buyFixed: asPercent(c + up), buyFloating: asPercent(c - lo) };
  });
  const result: Record<string, unknown> = {
    mode: config.mode,
    at: new Date(nowMs).toISOString(),
    basisVenue: config.basisVenue,
    fundingVenue: config.fundingVenue,
    premiumLevel: config.premiumLevel,
    quotes,
    // e.g. { binanceFunding: "http 451 ×10" }
    sources: Object.fromEntries(SOURCES.map((name) => [name, o[name].map((e) => `${e.value} ×${e.count.value}`).join(", ")])),
  };
  runtime.log(`HL pricing ${JSON.stringify(result)}`);

  if (config.mode === "production") {
    const network = getNetwork({ chainFamily: "evm", chainSelectorName: config.chainSelectorName });
    if (!network) throw new Error(`Unknown chain selector name: ${config.chainSelectorName}`);
    const encoded = encodePricingReport(BigInt(Math.floor(nowMs / 1000)), centers, config.premiumPairs, config.premiumLevel);
    const report = runtime.report(prepareReportRequest(encoded)).result();
    const write = new EVMClient(network.chainSelector.selector)
      .writeReport(runtime, { receiver: config.receiver as Address, report, gasConfig: { gasLimit: config.gasLimit } })
      .result();
    if (write.txStatus !== TxStatus.SUCCESS) throw new Error(write.errorMessage ?? `write status ${write.txStatus}`);
    if (!write.txHash) throw new Error("write succeeded without a transaction hash");
    result.txHash = bytesToHex(write.txHash);
    // The forwarder's transaction succeeds even when the feed rejects the report.
    if (write.receiverContractExecutionStatus === RECEIVER_REVERTED) {
      throw new Error(`receiver ${config.receiver} reverted the report in ${result.txHash}`);
    }
    runtime.log(`HL pricing report written ${result.txHash}`);
  }

  return JSON.stringify(result);
};

const initWorkflow = (config: Config) => [handler(new CronCapability().trigger({ schedule: config.schedule }), onCronTrigger)];

export async function main() {
  const runner = await Runner.newRunner<Config>({ configSchema });
  await runner.run(initWorkflow);
}
