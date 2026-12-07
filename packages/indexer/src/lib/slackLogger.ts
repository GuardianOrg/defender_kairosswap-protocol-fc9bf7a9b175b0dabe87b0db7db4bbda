/**
 * Slack logger for the Indexer service.
 * Block Kit formatting, 2s flush queue, native fetch. Zero external deps.
 *
 * Single webhook destination via `SLACK_WEBHOOK_URL` — runtime errors/warnings/
 * startup and protocol-health "stress" alerts share the channel; stress alerts
 * use a custom header to stay visually distinct.
 */

const DEFAULT_WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;
const SERVICE = "indexer";
// Blue/green: a stack's colour is fixed; which colour is LIVE changes at promotion time (see
// deploy/colors.json and the indexer-promote workflow, which announces every swap). So messages
// are labelled by colour, never by "dev"/"prod". PONDER_ENV is the pre-blue/green fallback.
const ENV = process.env.PONDER_COLOR || process.env.PONDER_ENV || "unknown";

type LogLevel = "error" | "warn" | "info";
type StressSeverity = "critical" | "warn" | "info";

interface QueuedMessage {
  level: LogLevel;
  text: string;
  timestamp: string;
  stressHeader?: string; // overrides the default level header when set
}

const LEVEL_META: Record<LogLevel, { emoji: string; label: string }> = {
  error: { emoji: ":rotating_light:", label: "ERROR" },
  warn: { emoji: ":warning:", label: "WARN" },
  info: { emoji: ":information_source:", label: "INFO" },
};

const STRESS_EMOJI: Record<StressSeverity, string> = {
  critical: ":rotating_light:",
  warn: ":warning:",
  info: ":information_source:",
};

function buildBlocks(msg: QueuedMessage) {
  const headerText = msg.stressHeader
    ? msg.stressHeader
    : `${LEVEL_META[msg.level].emoji} ${LEVEL_META[msg.level].label}`;
  const text = msg.text.length > 2900 ? msg.text.slice(0, 2900) + "…" : msg.text;
  return [
    { type: "header", text: { type: "plain_text", text: headerText, emoji: true } },
    { type: "section", text: { type: "mrkdwn", text } },
    { type: "context", elements: [{ type: "mrkdwn", text: `*${SERVICE}* | ${ENV} | ${msg.timestamp}` }] },
    { type: "divider" },
  ];
}

function serialiseError(error: unknown): string {
  if (error instanceof Error) {
    const stack = error.stack ?? "";
    return `*${error.message}*\n\`\`\`${stack.slice(0, 2900 - error.message.length)}\`\`\``;
  }
  if (typeof error === "object" && error !== null) {
    try { return `\`\`\`${JSON.stringify(error, null, 2).slice(0, 2900)}\`\`\``; }
    catch { return String(error); }
  }
  return String(error);
}

async function postToSlack(url: string, blocks: Record<string, unknown>[]) {
  if (!url) return;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blocks }),
    });
    if (!resp.ok) console.warn(`[${SERVICE}] Slack ${resp.status}: ${await resp.text()}`);
  } catch (e) { console.warn(`[${SERVICE}] Slack failed:`, e); }
}

// ─── Queue ───────────────────────────────────────────────────────────────────
const queue: QueuedMessage[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(async () => {
    flushTimer = null;
    const msgs = queue.splice(0, 10);
    if (msgs.length > 0 && DEFAULT_WEBHOOK_URL) {
      await postToSlack(DEFAULT_WEBHOOK_URL, msgs.flatMap(m => buildBlocks(m)));
    }
    if (queue.length > 0) scheduleFlush();
  }, 2000);
}

function enqueue(level: LogLevel, text: string, stressHeader?: string) {
  if (!DEFAULT_WEBHOOK_URL) return;
  queue.push({ level, text, timestamp: new Date().toISOString(), stressHeader });
  scheduleFlush();
}

// ─── Public API ──────────────────────────────────────────────────────────────
export const slackLogger = {
  startup(message?: string) {
    console.log(`[${SERVICE}] startup`);
    if (!DEFAULT_WEBHOOK_URL) return;
    postToSlack(DEFAULT_WEBHOOK_URL, [
      { type: "header", text: { type: "plain_text", text: ":white_check_mark: Service Started", emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: message || `*${SERVICE}* is online.` } },
      { type: "context", elements: [{ type: "mrkdwn", text: `*${SERVICE}* | ${ENV} | ${new Date().toISOString()}` }] },
    ]).catch(() => {});
  },

  error(error: unknown, context?: string) {
    const text = context ? `*${context}*\n${serialiseError(error)}` : serialiseError(error);
    console.error(`[${SERVICE}] error:`, error);
    enqueue("error", text);
  },

  warn(message: string) {
    console.warn(`[${SERVICE}] warn:`, message);
    enqueue("warn", message);
  },

  info(message: string) {
    console.log(`[${SERVICE}] info:`, message);
    enqueue("info", message);
  },

  /** Protocol-health "stress" alerts. Routed to `SLACK_WEBHOOK_URL`. Custom header
   *  keeps these visually distinct from runtime errors/warnings. */
  stress(title: string, severity: StressSeverity, body: string) {
    const level: LogLevel = severity === "critical" ? "error" : severity === "warn" ? "warn" : "info";
    const header = `${STRESS_EMOJI[severity]} STRESS — ${title.toUpperCase()}`;
    console.log(`[${SERVICE}] stress (${severity}):`, title);
    enqueue(level, body, header);
  },
};
