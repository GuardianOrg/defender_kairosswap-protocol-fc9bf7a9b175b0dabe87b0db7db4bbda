/**
 * Alerts to Slack, through an incoming webhook, alongside the console log (which the callers write). Each
 * alert has a key: while one is active it is sent again only every REPEAT_MS, so a condition that lasts
 * across passes (every few seconds) posts once an hour rather than every pass, and `resolve` posts once
 * when it clears. A `notice` is a one-off event (a halt, a summary), sent as it is. Without a webhook nothing
 * is sent. Sending never throws: a Slack outage costs alerts, not the bot.
 */
export type Level = "error" | "warn" | "info";

export type Notifier = {
  /** Sends `text` unless `key` was alerted less than REPEAT_MS ago. */
  alert(key: string, level: Level, text: string): void;
  /** Sends `text` if `key` is active, and clears it. */
  resolve(key: string, text: string): void;
  /** Sends `text` now: an event, not a condition. */
  notice(text: string): void;
  /** Waits for what is being sent, up to FLUSH_MS, before the process exits. */
  flush(): Promise<void>;
};

/** How often an alert that stays active is sent again. */
const REPEAT_MS = 60 * 60_000;
/** How long flush waits for Slack, at most. */
const FLUSH_MS = 3_000;
/** Slack's limit on a section's text is 3000 characters. */
const MAX_TEXT = 2_900;

const EMOJI: Record<Level | "ok", string> = {
  error: ":rotating_light:",
  warn: ":warning:",
  info: ":information_source:",
  ok: ":white_check_mark:",
};

export const noNotifier: Notifier = { alert() {}, resolve() {}, notice() {}, flush: async () => {} };

/**
 * A notifier posting to `webhook` (none: noNotifier), each message labelled with `label`. Every string in
 * `redact` (the RPC URL, which carries its API key; the sheet link) is masked out of what is sent.
 */
export function slackNotifier(webhook: string | undefined, label: string, redact: string[]): Notifier {
  if (!webhook) return noNotifier;
  const secrets = redact.filter(s => s.length > 0);
  const active = new Map<string, number>();
  const sending = new Set<Promise<void>>();

  // Never throws and never awaited by a caller: alerting must not hold up or break what it reports on.
  const send = (level: Level | "ok", text: string) => {
    try {
      post(level, text);
    } catch (error) {
      console.log(`slack: not sent (${(error as Error).message})`);
    }
  };
  const post = (level: Level | "ok", text: string) => {
    let body = secrets.reduce((t, s) => t.split(s).join("[redacted]"), text);
    if (body.length > MAX_TEXT) body = body.slice(0, MAX_TEXT) + "…";
    const p = fetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `${EMOJI[level]} ${label}: ${body}`,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `${EMOJI[level]} ${body}` } },
          { type: "context", elements: [{ type: "mrkdwn", text: `${label} | ${new Date().toISOString()}` }] },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    })
      .then(async response => {
        if (!response.ok) console.log(`slack: ${response.status} ${await response.text()}`);
      })
      .catch((error: Error) => console.log(`slack: not sent (${error.message})`))
      .finally(() => sending.delete(p));
    sending.add(p);
  };

  return {
    alert(key, level, text) {
      const last = active.get(key);
      if (last !== undefined && Date.now() - last < REPEAT_MS) return;
      active.set(key, Date.now());
      send(level, text);
    },
    resolve(key, text) {
      if (!active.delete(key)) return;
      send("ok", text);
    },
    notice(text) {
      send("info", text);
    },
    flush: async () => {
      await Promise.race([Promise.all([...sending]), new Promise(resolve => setTimeout(resolve, FLUSH_MS).unref())]);
    },
  };
}
