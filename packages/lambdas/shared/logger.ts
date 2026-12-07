import { getSecrets } from "./secretsManager";

const DEFAULT_WEBHOOK_KEY = "SLACK_WEBHOOK_URL";

// Slack delivery must never hold a lambda hostage: each webhook POST is
// aborted after SLACK_FETCH_TIMEOUT_MS, and flushSlack() gives up after
// SLACK_FLUSH_TIMEOUT_MS even if posts are still in flight.
const SLACK_FETCH_TIMEOUT_MS = 3000;
const SLACK_FLUSH_TIMEOUT_MS = 5000;

// In-flight Slack posts. Lambda freezes the sandbox the moment the handler
// returns (and every scheduled run is a cold start), so un-awaited posts are
// simply lost — handlers must await flushSlack() before returning.
const _pending = new Set<Promise<unknown>>();

function track(p: Promise<unknown>): void {
  const done = p.catch(() => {}).finally(() => _pending.delete(done));
  _pending.add(done);
}

/**
 * Wait for in-flight Slack posts to finish, bounded by `timeoutMs`. Never
 * throws — call it (awaited) at the very end of a lambda handler so
 * notifications actually leave the sandbox without ever blocking the
 * function past the timeout.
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

// Cache resolved webhook URLs per secret key so multiple channels (e.g. the
// shared channel and a service-specific one) can coexist in one process.
const _webhookCache = new Map<string, string>();

async function getWebhookUrl(secretName: string, webhookKey: string): Promise<string | null> {
  // Key the cache by secret + webhook key — the same key can map to different
  // URLs across secrets, so caching by webhookKey alone could cross channels.
  const cacheKey = `${secretName}::${webhookKey}`;
  const cached = _webhookCache.get(cacheKey);
  if (cached !== undefined) return cached || null;
  let url = "";
  try {
    const secrets = await getSecrets(secretName);
    url = secrets[webhookKey] || "";
    // Fall back to the shared default webhook if a service-specific key is unset,
    // so alerts are never silently dropped when the dedicated channel isn't set up.
    if (!url && webhookKey !== DEFAULT_WEBHOOK_KEY) {
      url = secrets[DEFAULT_WEBHOOK_KEY] || "";
    }
  } catch {
    url = "";
  }
  _webhookCache.set(cacheKey, url);
  return url || null;
}

/**
 * "warn" stays in CloudWatch. "alert" is a warning someone should act on: it posts to Slack like "error", under a
 * WARNING header.
 */
export type LogLevel = "info" | "error" | "warn" | "alert" | "debug" | "success" | "dryrun";

/** Post Block Kit message to Slack. Fire-and-forget, never throws. */
async function postToSlack(
  service: string,
  env: string,
  level: string,
  emoji: string,
  text: string,
  secretName: string,
  webhookKey: string,
) {
  const WEBHOOK_URL = await getWebhookUrl(secretName, webhookKey);
  if (!WEBHOOK_URL) return;
  const body = JSON.stringify({
    blocks: [
      { type: "header", text: { type: "plain_text", text: `${emoji} ${level}`, emoji: true } },
      { type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } },
      { type: "context", elements: [{ type: "mrkdwn", text: `*${service}* | ${env} | ${new Date().toISOString()}` }] },
    ],
  });
  await fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(SLACK_FETCH_TIMEOUT_MS),
  }).catch(() => {});
}

/**
 * Create a logger that mirrors error-level messages to Slack.
 *
 * @param webhookSecretKey Secrets Manager key holding the channel's incoming
 *   webhook URL. Defaults to the shared `SLACK_WEBHOOK_URL`; pass a
 *   service-specific key (e.g. `KEEPER_SLACK_WEBHOOK_URL`) to route a lambda's
 *   errors to a dedicated channel.
 */
export function createLogger(
  service: string,
  env: string,
  secretName: string,
  webhookSecretKey: string = DEFAULT_WEBHOOK_KEY,
) {
  return (message: any, level: LogLevel = "info") => {
    console.log({ message, level });
    const text = typeof message === "string" ? message : JSON.stringify(message, null, 2);
    if (level === "error") {
      track(postToSlack(service, env, "ERROR", ":rotating_light:", `\`\`\`${text}\`\`\``, secretName, webhookSecretKey));
    } else if (level === "alert") {
      track(postToSlack(service, env, "WARNING", ":warning:", `\`\`\`${text}\`\`\``, secretName, webhookSecretKey));
    } else if (level === "success") {
      // Plain mrkdwn (no code fence) so explorer links stay clickable.
      track(postToSlack(service, env, "SUCCESS", ":white_check_mark:", text, secretName, webhookSecretKey));
    } else if (level === "dryrun") {
      // Would-have-posted card for no-op (writes-disabled) deployments —
      // mirrors the Victory oracle's :mag: Dry Run cards.
      track(postToSlack(service, env, "DRY RUN", ":mag:", text, secretName, webhookSecretKey));
    }
  };
}

/**
 * Post a fallback-RPC warning to Slack. Reads SERVICE_NAME / ENVIRONMENT /
 * SECRET_NAME from process.env so callers in shared/ don't need to thread
 * them through. Honors `SLACK_WEBHOOK_KEY` so a lambda routing errors to a
 * dedicated channel gets its fallback warnings there too. Fire-and-forget —
 * never throws.
 */
export function notifyFallback(text: string): void {
  const service = process.env.SERVICE_NAME || "lambda";
  const env = process.env.ENVIRONMENT || "dev";
  const secretName = process.env.SECRET_NAME || "";
  const webhookKey = process.env.SLACK_WEBHOOK_KEY || DEFAULT_WEBHOOK_KEY;
  if (!secretName) return;
  track(postToSlack(service, env, "RPC FALLBACK", ":warning:", text, secretName, webhookKey));
}
