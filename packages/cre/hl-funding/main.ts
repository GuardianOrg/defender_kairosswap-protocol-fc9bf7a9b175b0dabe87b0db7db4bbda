import {
  ConsensusAggregationByFields,
  CronCapability,
  EVMClient,
  HTTPClient,
  LATEST_BLOCK_NUMBER,
  Runner,
  TxStatus,
  bytesToBase64,
  bytesToHex,
  encodeCallMsg,
  getNetwork,
  handler,
  identical,
  json,
  ok,
  prepareReportRequest,
  type HTTPSendRequester,
  type Runtime,
} from "@chainlink/cre-sdk";
import {
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  isAddress,
  parseAbi,
  parseAbiParameters,
  zeroAddress,
  type Address,
} from "viem";
import { z } from "zod";
import {
  MS_PER_HOUR,
  buildReport,
  hourIndexOf,
  parseSignedDecimalWad,
  settlementsOf,
  type ReportHour,
  type Settlement,
} from "./funding";

const UINT64_MAX = (1n << 64n) - 1n;
/** EVM ReceiverContractExecutionStatus.REVERTED; the SDK does not re-export the EVM enum. */
const RECEIVER_REVERTED = 1;
/**
 * Settlements younger than this are left for the next run, so nodes querying a few seconds apart
 * just after the hour see the same history.
 */
const MIN_SETTLEMENT_AGE_MS = 20_000n;

const decimalString = z.string().regex(/^(0|[1-9]\d*)(\.\d{1,18})?$/);
const uintString = z.string().regex(/^(0|[1-9]\d*)$/);

const shared = {
  schedule: z.string().refine((s) => s.trim().split(/\s+/).length === 6, "cron schedule must have 6 fields"),
  // z.string().url() needs the URL global, which QuickJS lacks.
  infoUrl: z.string().regex(/^https:\/\/[^\s/?#]+(\/[^\s]*)?$/, "infoUrl must be an https URL"),
  coin: z.string().min(1),
  // Hours a feed's first report backfills; readers that need a full day of history start the hour after.
  lookbackHours: z.number().int().min(1).max(24),
  // How long an hour Hyperliquid never settled waits before it is reported as zero funding; at least
  // CreFundingFeed.MIN_UNSETTLED_AGE_HOURS, which rejects younger unsettled hours.
  skipAfterHours: z.number().int().min(6).max(72),
  maxAbsHourlyRate: decimalString,
};

const configSchema = z.discriminatedUnion("mode", [
  z
    .object({ mode: z.literal("local-simulation"), samplePreviousHour: uintString, ...shared })
    .strict(),
  z
    .object({
      mode: z.literal("production"),
      chainSelectorName: z.string().min(1),
      receiver: z.string().refine((a) => isAddress(a) && a.toLowerCase() !== zeroAddress, "receiver must be a nonzero address"),
      gasLimit: uintString.refine((g) => BigInt(g) > 0n && BigInt(g) <= UINT64_MAX, "gasLimit must be a nonzero uint64"),
      ...shared,
    })
    .strict(),
]);

export type Config = z.infer<typeof configSchema>;

/** Settlements as one canonical string, so nodes agree on the whole history with identical consensus. */
type History = { settlements: string };

const fetchHistory = (
  sender: HTTPSendRequester,
  url: string,
  requestBody: string,
  coin: string,
  nowMs: string,
): History => {
  const response = sender
    .sendRequest({
      url,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: bytesToBase64(new TextEncoder().encode(requestBody)),
    })
    .result();
  if (!ok(response)) {
    // The body tells Hyperliquid's own rejections apart from ones raised in front of it.
    const body = new TextDecoder().decode(response.body).replace(/\s+/g, " ").slice(0, 200);
    throw new Error(`Hyperliquid info API returned HTTP ${response.statusCode}: ${body}`);
  }
  return { settlements: JSON.stringify(settlementsOf(json(response), coin, BigInt(nowMs), MIN_SETTLEMENT_AGE_MS)) };
};

const receiverAbi = parseAbi(["function latestFundingHour() view returns (uint256)"]);

/**
 * The receiver's latest hour (0 before the first report). Read at the latest block: a report must
 * start at the next hour or the receiver rejects it, and a finalized read misses a receiver deployed
 * within the finality window.
 */
const readLatestHour = (runtime: Runtime<Config>, client: EVMClient, receiver: Address): bigint => {
  const reply = client
    .callContract(runtime, {
      call: encodeCallMsg({
        from: zeroAddress,
        to: receiver,
        data: encodeFunctionData({ abi: receiverAbi, functionName: "latestFundingHour" }),
      }),
      blockNumber: LATEST_BLOCK_NUMBER,
    })
    .result();
  if (reply.data.length === 0) throw new Error(`receiver ${receiver} returned no data: wrong address or chain?`);
  return decodeFunctionResult({ abi: receiverAbi, functionName: "latestFundingHour", data: bytesToHex(reply.data) });
};

/** Every settled hour from `firstHour` on, agreed across nodes, as the next report's hours. */
const nextReport = (runtime: Runtime<Config>, firstHour: bigint, nowMs: bigint): ReportHour[] => {
  const config = runtime.config;
  const requestBody = JSON.stringify({
    type: "fundingHistory",
    coin: config.coin,
    startTime: Number(firstHour * MS_PER_HOUR),
    endTime: Number(nowMs),
  });
  const history = new HTTPClient()
    .sendRequest(runtime, fetchHistory, ConsensusAggregationByFields<History>({ settlements: identical }))(
      config.infoUrl,
      requestBody,
      config.coin,
      nowMs.toString(),
    )
    .result();
  const settlements = JSON.parse(history.settlements) as Settlement[];
  return buildReport(
    settlements,
    firstHour,
    nowMs,
    BigInt(config.skipAfterHours),
    parseSignedDecimalWad(config.maxAbsHourlyRate),
  );
};

/** The first hour to report after `latestHour`; a first report backfills `lookbackHours`. */
const startHour = (config: Config, latestHour: bigint, nowMs: bigint): bigint =>
  latestHour === 0n ? hourIndexOf(nowMs) - BigInt(config.lookbackHours) + 1n : latestHour + 1n;

const summary = (hours: ReportHour[]) => ({
  firstHour: hours.length > 0 ? hours[0].hour.toString() : null,
  lastHour: hours.length > 0 ? hours[hours.length - 1].hour.toString() : null,
  hours: hours.length,
  unsettledHours: hours.filter((h) => h.settledAt === 0n).length,
});

const onCronTrigger = (runtime: Runtime<Config>): string => {
  const config = runtime.config;
  // DON time, so every node sends the same request body.
  const nowMs = BigInt(runtime.now().getTime());

  if (config.mode === "local-simulation") {
    const previousHour = BigInt(config.samplePreviousHour);
    const hours = nextReport(runtime, startHour(config, previousHour, nowMs), nowMs);
    const result = {
      mode: "local-simulation",
      coin: config.coin,
      previousHour: previousHour.toString(),
      ...summary(hours),
      rates: hours.map((h) => h.hourlyRateWad.toString()),
      wouldWrite: hours.length > 0,
    };
    runtime.log(`HL funding ${JSON.stringify(result)}`);
    return JSON.stringify(result);
  }

  const network = getNetwork({ chainFamily: "evm", chainSelectorName: config.chainSelectorName });
  if (!network) throw new Error(`Unknown chain selector name: ${config.chainSelectorName}`);
  const client = new EVMClient(network.chainSelector.selector);
  const receiver = config.receiver as Address;

  const latestHour = readLatestHour(runtime, client, receiver);
  // No later hour can have settled yet, so the extra cron slots skip the Hyperliquid call.
  if (latestHour >= hourIndexOf(nowMs)) {
    runtime.log(`HL funding: hour ${latestHour} already reported; skipping`);
    return JSON.stringify({ mode: "production", latestHour: latestHour.toString(), written: false });
  }
  const hours = nextReport(runtime, startHour(config, latestHour, nowMs), nowMs);
  if (hours.length === 0) {
    runtime.log(`HL funding: nothing settled after hour ${latestHour}; skipping`);
    return JSON.stringify({ mode: "production", latestHour: latestHour.toString(), written: false });
  }

  runtime.log(`HL funding: reporting ${JSON.stringify(summary(hours))} after hour ${latestHour}`);
  const encoded = encodeAbiParameters(
    parseAbiParameters("uint256 firstHour, int256[] hourlyRatesWad, uint256[] settledAts"),
    [hours[0].hour, hours.map((h) => h.hourlyRateWad), hours.map((h) => h.settledAt)],
  );
  const report = runtime.report(prepareReportRequest(encoded)).result();
  const write = client
    .writeReport(runtime, { receiver, report, gasConfig: { gasLimit: config.gasLimit } })
    .result();
  if (write.txStatus !== TxStatus.SUCCESS) {
    throw new Error(write.errorMessage ?? `write status ${write.txStatus}`);
  }
  if (!write.txHash) throw new Error("write succeeded without a transaction hash");

  const txHash = bytesToHex(write.txHash);
  // The forwarder's transaction succeeds even when the feed rejects the report.
  if (write.receiverContractExecutionStatus === RECEIVER_REVERTED) {
    throw new Error(`receiver ${receiver} reverted the report in ${txHash}`);
  }
  const written = summary(hours);
  runtime.log(`HL funding hours ${written.firstHour}..${written.lastHour} written in ${txHash}`);
  return JSON.stringify({ mode: "production", ...written, txHash });
};

const initWorkflow = (config: Config) => [
  handler(new CronCapability().trigger({ schedule: config.schedule }), onCronTrigger),
];

export async function main() {
  const runner = await Runner.newRunner<Config>({ configSchema });
  await runner.run(initWorkflow);
}
