/**
 * Slack logger for the API service.
 * Block Kit formatting, 2s flush queue, native fetch. Zero external deps.
 */

const WEBHOOK_URL = process.env.SLACK_WEBHOOK_URL;
const SERVICE = "api";
const ENV = process.env.NODE_ENV || "dev";

type LogLevel = "error" | "warn" | "info";

interface QueuedMessage { level: LogLevel; text: string; timestamp: string; }

const LEVEL_META: Record<LogLevel, { emoji: string; label: string }> = {
  error: { emoji: ":rotating_light:", label: "ERROR" },
  warn: { emoji: ":warning:", label: "WARN" },
  info: { emoji: ":information_source:", label: "INFO" },
};

function buildBlocks(level: LogLevel, text: string, ts: string) {
  const meta = LEVEL_META[level];
  return [
    { type: "header", text: { type: "plain_text", text: `${meta.emoji} ${meta.label}`, emoji: true } },
    { type: "section", text: { type: "mrkdwn", text: text.length > 2900 ? text.slice(0, 2900) + "…" : text } },
    { type: "context", elements: [{ type: "mrkdwn", text: `*${SERVICE}* | ${ENV} | ${ts}` }] },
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

async function postToSlack(blocks: Record<string, unknown>[]) {
  if (!WEBHOOK_URL) return;
  try {
    const resp = await fetch(WEBHOOK_URL, {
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

function enqueue(level: LogLevel, text: string) {
  if (!WEBHOOK_URL) return;
  queue.push({ level, text, timestamp: new Date().toISOString() });
  if (!flushTimer) {
    flushTimer = setTimeout(async () => {
      flushTimer = null;
      const msgs = queue.splice(0, 10);
      const blocks = msgs.flatMap(m => buildBlocks(m.level, m.text, m.timestamp));
      await postToSlack(blocks);
      if (queue.length > 0) enqueue("info", ""); // re-schedule
    }, 2000);
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────
export const slackLogger = {
  startup(message?: string) {
    console.log(`[${SERVICE}] startup`);
    postToSlack([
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
};
