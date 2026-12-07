/** Minimal structured logger — no dependency, JSON-lines friendly. */

type Level = "debug" | "info" | "warn" | "error";

const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = order[(process.env.VIPER_LOG_LEVEL as Level) ?? "info"] ?? order.info;

function emit(level: Level, msg: string, meta?: Record<string, unknown>): void {
  if (order[level] < threshold) return;
  const prefix = `[viper] ${level.toUpperCase().padEnd(5)}`;
  if (meta && Object.keys(meta).length > 0) {
    // eslint-disable-next-line no-console
    console.error(`${prefix} ${msg}`, JSON.stringify(meta));
  } else {
    // eslint-disable-next-line no-console
    console.error(`${prefix} ${msg}`);
  }
}

export const log = {
  debug: (m: string, meta?: Record<string, unknown>) => emit("debug", m, meta),
  info: (m: string, meta?: Record<string, unknown>) => emit("info", m, meta),
  warn: (m: string, meta?: Record<string, unknown>) => emit("warn", m, meta),
  error: (m: string, meta?: Record<string, unknown>) => emit("error", m, meta),
};
