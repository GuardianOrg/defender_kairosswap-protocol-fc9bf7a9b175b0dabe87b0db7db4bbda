import { getSecrets } from "./secretsManager";

const SECRET_NAME = process.env.SECRET_NAME || "";
const SERVICE = "get-swap-market-data";
const ENV = process.env.ENVIRONMENT || "dev";

let _webhookUrl: string | null = null;
async function getWebhookUrl(): Promise<string | null> {
  if (_webhookUrl !== null) return _webhookUrl || null;
  try {
    const secrets = await getSecrets(SECRET_NAME);
    _webhookUrl = secrets.SLACK_WEBHOOK_URL || "";
  } catch {
    _webhookUrl = "";
  }
  return _webhookUrl || null;
}

type LogLevel = "info" | "error" | "warn" | "debug";

// Slack delivery must never hold the lambda hostage: each webhook POST is
// aborted after SLACK_FETCH_TIMEOUT_MS, and flushSlack() gives up after
// SLACK_FLUSH_TIMEOUT_MS even if posts are still in flight.
const SLACK_FETCH_TIMEOUT_MS = 3000;
const SLACK_FLUSH_TIMEOUT_MS = 5000;

// In-flight Slack posts. Lambda freezes the sandbox the moment the handler
// returns, so un-awaited posts are simply lost — the handler must await
// flushSlack() before returning.
const _pending = new Set<Promise<unknown>>();

function track(p: Promise<unknown>): void {
  const done = p.catch(() => {}).finally(() => _pending.delete(done));
  _pending.add(done);
}

/**
 * Wait for in-flight Slack posts to finish, bounded by `timeoutMs`. Never
 * throws — call it (awaited) at the very end of the lambda handler.
 */
export async function flushSlack(timeoutMs: number = SLACK_FLUSH_TIMEOUT_MS): Promise<void> {
  if (_pending.size === 0) return;
  await Promise.race([
    Promise.allSettled([..._pending]),
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, timeoutMs);
      // Don't keep local (non-lambda) runs alive waiting on the cap.
      timer.unref?.();
    }),
  ]);
}

/** Post Block Kit message to Slack. Fire-and-forget, never throws. */
async function postToSlack(level: string, emoji: string, text: string) {
  const WEBHOOK_URL = await getWebhookUrl();
  if (!WEBHOOK_URL) return;
  const body = JSON.stringify({
    blocks: [
      { type: "header", text: { type: "plain_text", text: `${emoji} ${level}`, emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } },
      { type: "context", elements: [{ type: "mrkdwn", text: `*${SERVICE}* | ${ENV} | ${new Date().toISOString()}` }] },
    ],
  });
  await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(SLACK_FETCH_TIMEOUT_MS),
  }).catch(() => {});
}

const logger = (message: any, level: LogLevel = "info") => {
  console.log({ message, level });
  if (level === "error") {
    const text = typeof message === "string" ? message : JSON.stringify(message, null, 2);
    track(postToSlack("ERROR", ":rotating_light:", `\`\`\`${text}\`\`\``));
  }
};

export default logger;
