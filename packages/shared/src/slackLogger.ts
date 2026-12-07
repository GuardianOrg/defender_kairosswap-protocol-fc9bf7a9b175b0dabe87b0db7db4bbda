// ─── Types ───────────────────────────────────────────────────────────────────

export interface SlackLoggerConfig {
  /** Slack incoming-webhook URL. If undefined, Slack is disabled (console-only). */
  webhookUrl?: string;
  /** Service identifier shown in every message. */
  serviceName: string;
  /** Environment label (defaults to "dev"). */
  environment?: string;
}

type LogLevel = "error" | "warn" | "info";

interface QueuedMessage {
  level: LogLevel;
  text: string;
  timestamp: string;
}

// ─── Block Kit helpers ───────────────────────────────────────────────────────

const LEVEL_META: Record<LogLevel, { emoji: string; label: string }> = {
  error: { emoji: ":rotating_light:", label: "ERROR" },
  warn: { emoji: ":warning:", label: "WARN" },
  info: { emoji: ":information_source:", label: "INFO" },
};

function buildBlocks(
  level: LogLevel,
  text: string,
  serviceName: string,
  environment: string,
  timestamp: string,
): Record<string, unknown>[] {
  const meta = LEVEL_META[level];
  return [
    {
      type: "header",
      text: { type: "plain_text", text: `${meta.emoji} ${meta.label}`, emoji: true },
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: text.length > 2900 ? text.slice(0, 2900) + "…" : text },
    },
    {
      type: "context",
      elements: [
        { type: "mrkdwn", text: `*${serviceName}* | ${environment} | ${timestamp}` },
      ],
    },
    { type: "divider" },
  ];
}

function buildStartupBlocks(
  serviceName: string,
  environment: string,
  message?: string,
): Record<string, unknown>[] {
  return [
    {
      type: "header",
      text: { type: "plain_text", text: ":white_check_mark: Service Started", emoji: true },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: message || `*${serviceName}* is online.`,
      },
    },
    {
      type: "context",
      elements: [
        { type: "mrkdwn", text: `*${serviceName}* | ${environment} | ${new Date().toISOString()}` },
      ],
    },
  ];
}

// ─── Error serialisation ─────────────────────────────────────────────────────

function serialiseError(error: unknown): string {
  if (error instanceof Error) {
    const stack = error.stack ?? "";
    return `*${error.message}*\n\`\`\`${stack.slice(0, 2900 - error.message.length)}\`\`\``;
  }
  if (typeof error === "object" && error !== null) {
    try {
      const json = JSON.stringify(error, null, 2);
      return `\`\`\`${json.slice(0, 2900)}\`\`\``;
    } catch {
      return String(error);
    }
  }
  return String(error);
}

// ─── SlackLogger class ───────────────────────────────────────────────────────

const FLUSH_INTERVAL_MS = 2_000;
const MAX_COMBINED_MESSAGES = 10;

export class SlackLogger {
  private webhookUrl: string | undefined;
  private serviceName: string;
  private environment: string;
  private queue: QueuedMessage[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: SlackLoggerConfig) {
    this.webhookUrl = config.webhookUrl;
    this.serviceName = config.serviceName;
    this.environment = config.environment || "dev";
  }

  /** Send a startup notification (bypasses queue, fires immediately). */
  startup(message?: string): void {
    console.log(`[${this.serviceName}] startup`);
    if (!this.webhookUrl) return;

    const blocks = buildStartupBlocks(this.serviceName, this.environment, message);
    this.postToSlack(blocks).catch(() => {});
  }

  /** Log an error — queued for batching. */
  error(error: unknown, context?: string): void {
    const serialised = serialiseError(error);
    const text = context ? `*${context}*\n${serialised}` : serialised;
    console.error(`[${this.serviceName}] error:`, error);
    this.enqueue("error", text);
  }

  /** Log a warning — queued for batching. */
  warn(message: string): void {
    console.warn(`[${this.serviceName}] warn:`, message);
    this.enqueue("warn", message);
  }

  /** Log an info message — queued for batching. */
  info(message: string): void {
    console.log(`[${this.serviceName}] info:`, message);
    this.enqueue("info", message);
  }

  // ─── Internal ────────────────────────────────────────────────────────

  private enqueue(level: LogLevel, text: string): void {
    if (!this.webhookUrl) return;

    this.queue.push({ level, text, timestamp: new Date().toISOString() });
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush().catch(() => {});
    }, FLUSH_INTERVAL_MS);
  }

  private async flush(): Promise<void> {
    if (this.queue.length === 0) return;

    // Drain the queue
    const messages = this.queue.splice(0, MAX_COMBINED_MESSAGES);

    try {
      // Combine all messages into one payload
      const blocks: Record<string, unknown>[] = [];
      for (const msg of messages) {
        blocks.push(
          ...buildBlocks(msg.level, msg.text, this.serviceName, this.environment, msg.timestamp),
        );
      }
      await this.postToSlack(blocks);
    } catch (err) {
      console.warn(`[${this.serviceName}] Slack flush failed:`, err);
    }

    // If more messages arrived while we were flushing, schedule another
    if (this.queue.length > 0) {
      this.scheduleFlush();
    }
  }

  private async postToSlack(blocks: Record<string, unknown>[]): Promise<void> {
    if (!this.webhookUrl) return;

    const resp = await fetch(this.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blocks }),
    });

    if (!resp.ok) {
      console.warn(`[${this.serviceName}] Slack responded ${resp.status}: ${await resp.text()}`);
    }
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export function createSlackLogger(config: SlackLoggerConfig): SlackLogger {
  return new SlackLogger(config);
}
