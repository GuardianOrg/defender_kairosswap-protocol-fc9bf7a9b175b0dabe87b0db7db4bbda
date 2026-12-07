import { slackLogger } from "../lib/slackLogger";
import { ALERT_FRESHNESS_SECONDS, DISABLED_CHAINS, DRY_RUN } from "./config";
import { recordStressEvent, Severity, StressEventPayload } from "./dedup";

const EXPLORER_BLOCK: Record<string, string> = {
  mainnet: "https://etherscan.io/block/",
  base: "https://basescan.org/block/",
  sepolia: "https://sepolia.etherscan.io/block/",
  hardhat: "",
};

export interface StressAlertInput {
  chain: string;
  eventType: string; // matches StressEventPayload.eventType
  title: string; // e.g. "LP Exodus: 27% TVL withdrawn in 1h"
  severity: Severity;
  marketId?: string;
  facts: Array<[string, string]>;
  blockNumber: bigint;
  logIndex: number;
  timestamp: number; // event block timestamp (unix seconds)
  details: Record<string, unknown>;
}

/** Send a stress alert to Slack and persist an audit row. Safe no-op on disabled chains,
 *  on stale events (older than ALERT_FRESHNESS_SECONDS), or when DRY_RUN is set
 *  (then logs to console only). The audit row is recorded in all cases. */
export async function sendStressAlert(context: any, input: StressAlertInput) {
  if (DISABLED_CHAINS.has(input.chain)) return;

  const payload: StressEventPayload = {
    chain: input.chain,
    eventType: input.eventType,
    marketId: input.marketId,
    severity: input.severity,
    details: input.details,
    blockNumber: input.blockNumber,
    logIndex: input.logIndex,
    detectedAt: input.timestamp,
  };
  await recordStressEvent(context, payload);

  // Suppress Slack notification for events older than the freshness window,
  // even though the audit row above is still written. This is the primary
  // guard against blue/green redeploys re-paging on backfilled history.
  // Non-finite timestamps (shouldn't happen — Ponder always provides a valid
  // block.timestamp) also short-circuit so a malformed alert can never reach
  // Slack regardless of whether the gate is enabled.
  if (!Number.isFinite(input.timestamp)) {
    console.log(
      `[stressMonitor invalid-timestamp] ${input.eventType} on ${input.chain} ` +
        `block=${input.blockNumber} timestamp=${input.timestamp} — recorded, not paged`,
    );
    return;
  }
  if (ALERT_FRESHNESS_SECONDS > 0) {
    const ageSeconds = Math.floor(Date.now() / 1000) - input.timestamp;
    if (ageSeconds > ALERT_FRESHNESS_SECONDS) {
      console.log(
        `[stressMonitor stale] ${input.eventType} on ${input.chain} block=${input.blockNumber} ` +
          `age=${ageSeconds}s threshold=${ALERT_FRESHNESS_SECONDS}s — recorded, not paged`,
      );
      return;
    }
  }

  const factsMrkdwn = input.facts.map(([k, v]) => `*${k}*: ${v}`).join("\n");
  const explorer = EXPLORER_BLOCK[input.chain] ?? "";
  const blockLine = explorer
    ? `<${explorer}${input.blockNumber}|Block ${input.blockNumber}>`
    : `Block ${input.blockNumber}`;
  const marketLine = input.marketId ? `Market: \`${input.marketId}\`` : "Protocol-level";
  const body =
    `*${input.title}*\n` +
    factsMrkdwn +
    `\n\n${marketLine}\nChain: *${input.chain}* · ${blockLine} · <!date^${input.timestamp}^{date_short} {time}|${new Date(input.timestamp * 1000).toISOString()}>`;

  if (DRY_RUN) {
    console.log("[stressMonitor DRY_RUN]", {
      title: input.title,
      severity: input.severity,
      chain: input.chain,
      marketId: input.marketId,
      facts: input.facts,
    });
    return;
  }

  slackLogger.stress(input.title, input.severity, body);
}
