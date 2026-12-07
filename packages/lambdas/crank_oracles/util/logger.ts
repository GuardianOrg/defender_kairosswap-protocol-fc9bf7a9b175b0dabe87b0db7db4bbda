import { getSecrets } from "./secretsManager";

const SECRET_NAME = process.env.SECRET_NAME || "";
const SERVICE = "crank-oracles";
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
  fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  }).catch(() => {});
}

const logger = (message: any, level: LogLevel = "info") => {
  console.log({ message, level });
  if (level === "error") {
    const text = typeof message === "string" ? message : JSON.stringify(message, null, 2);
    postToSlack("ERROR", ":rotating_light:", `\`\`\`${text}\`\`\``);
  }
};

export default logger;
