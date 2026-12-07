/**
 * Operator console — warez/demoscene-styled live narration for a running review.
 *
 * This is the HUMAN channel (stdout, colored, meant to be watched). Structured
 * `log.*` output remains the machine/debug channel. Colors auto-disable when not
 * a TTY or when NO_COLOR is set, so piped/CI output stays clean.
 */

/* eslint-disable no-console */

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.VIPER_NO_UI !== "1";
const off = process.env.VIPER_NO_UI === "1";

const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = {
  cyan: wrap("36"),
  green: wrap("32"),
  red: wrap("1;31"),
  yellow: wrap("33"),
  magenta: wrap("35"),
  blue: wrap("34"),
  dim: wrap("2"),
  bold: wrap("1"),
  gray: wrap("90"),
};

const W = 60;
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;]*m/g;
/** Pad to a VISIBLE width, ignoring ANSI color codes, so box borders line up
 *  whether or not color is on. */
function pad(s: string, n = W): string {
  const visible = s.replace(ANSI, "").length;
  return visible >= n ? s : s + " ".repeat(n - visible);
}

function out(s = ""): void {
  if (!off) console.log(s);
}

/** Opening cracktro-style banner. */
export function banner(target: string, models: string[]): void {
  if (off) return;
  const bar = c.cyan("▓▒░");
  out();
  out(`  ${bar} ${c.bold(c.cyan("K A I R O S   V I P E R"))} ${c.cyan("░▒▓")}  ${c.dim("execution-grounded sec review")}`);
  out(c.gray("  ┌" + "─".repeat(W) + "┐"));
  out(c.gray("  │ ") + pad(c.green("target ") + c.dim("» ") + c.bold(target)) + c.gray(" │"));
  out(c.gray("  │ ") + pad(c.green("models ") + c.dim("» ") + models.join(", ")) + c.gray(" │"));
  out(c.gray("  └" + "─".repeat(W) + "┘"));
  out();
}

/** Section rule with a title, e.g. a per-hypothesis break. */
export function rule(title: string): void {
  const t = ` ${title} `;
  const dashes = Math.max(4, W - t.length);
  out(c.magenta("━━━") + c.bold(t) + c.magenta("━".repeat(dashes)));
}

const MARK = {
  info: () => c.cyan("[*]"),
  work: () => c.blue("[~]"),
  ok: () => c.green("[✓]"),
  add: () => c.green("[+]"),
  warn: () => c.yellow("[!]"),
  fail: () => c.red("[×]"),
  crit: () => c.red("[!!!]"),
  money: () => c.green("[$$$]"),
};

export function info(text: string): void {
  out(`${MARK.info()} ${text}`);
}
export function work(text: string): void {
  out(`${MARK.work()} ${c.dim(text)}`);
}
export function ok(text: string): void {
  out(`${MARK.ok()} ${c.green(text)}`);
}
export function warn(text: string): void {
  out(`${MARK.warn()} ${c.yellow(text)}`);
}
export function fail(text: string): void {
  out(`${MARK.fail()} ${c.dim(text)}`);
}

/** Format an elapsed duration compactly (e.g. "3m07s", "42s"). */
export function elapsed(ms: number): string {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/**
 * Live heartbeat for a long-running op. Prints a dim "still working (Ns elapsed)"
 * line every `everyMs` so a multi-minute model call reads as ALIVE, not hung, and
 * the operator can watch progress. Returns a stop fn that prints the total elapsed.
 * No-op when UI is disabled. The timer is unref'd so it never holds the process open.
 */
export function heartbeat(label: string, everyMs = 20_000): () => void {
  if (off) return () => {};
  const start = Date.now();
  out(`${MARK.work()} ${c.dim(`${label} …`)}`);
  const timer = setInterval(() => {
    out(`${MARK.work()} ${c.gray(`  ↳ still working — ${label} (${elapsed(Date.now() - start)} elapsed, model call can run several min)`)}`);
  }, everyMs);
  if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref();
  return () => {
    clearInterval(timer);
    out(`${MARK.ok()} ${c.dim(`${label} — done in ${elapsed(Date.now() - start)}`)}`);
  };
}

/** Wrap a long async op with a heartbeat + total-time print. */
export async function withHeartbeat<T>(label: string, fn: () => Promise<T>, everyMs = 20_000): Promise<T> {
  const stop = heartbeat(label, everyMs);
  try {
    return await fn();
  } finally {
    stop();
  }
}

/** A hypothesis header + its goal. */
export function hypothesis(n: number, total: number, h: { class: string; title: string; goal: string }): void {
  rule(`hypothesis ${n}/${total}`);
  out(`${c.magenta("[H]")} ${c.bold(h.class)} ${c.dim("::")} ${h.title}`);
  if (h.goal) out(`    ${c.gray("goal: " + h.goal.slice(0, 150))}`);
}

/** A PoC iteration result. */
export function pocResult(iter: number, passed: boolean, detail = ""): void {
  if (passed) ok(`iter ${iter}: PASSED ${detail}`.trim());
  else fail(`iter ${iter}: failed ${detail}`.trim());
}

/** A validated finding — the payoff line. */
export function finding(f: { severity: string; title: string; detail?: string }): void {
  const sev = f.severity.toUpperCase();
  const hot = ["HIGH", "CRITICAL"].includes(sev);
  const tag = hot ? c.red(`[${sev}]`) : c.yellow(`[${sev}]`);
  out(`${MARK.money()} ${c.bold(c.green("VALIDATED"))} ${tag} ${f.title}${f.detail ? c.dim(" — " + f.detail) : ""}`);
}

/** Trail of Bits severity roll-up + the headline high/critical verdict. */
export function tob(model: string, findings: Array<{ severity: string; title: string; class: string }>, highCritical: Array<{ severity: string; title: string }>): void {
  rule(`trail of bits :: ${model}`);
  const counts: Record<string, number> = {};
  for (const f of findings) counts[f.severity.toLowerCase()] = (counts[f.severity.toLowerCase()] ?? 0) + 1;
  const summary = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ") || "none";
  info(`${findings.length} finding(s): ${summary}`);
  for (const f of findings.slice(0, 20)) {
    const hot = ["high", "critical"].includes(f.severity.toLowerCase());
    const mark = hot ? c.red("  ‣") : c.gray("  ‣");
    out(`${mark} ${hot ? c.bold(`[${f.severity}]`) : c.dim(`[${f.severity}]`)} ${f.title} ${c.gray("(" + f.class + ")")}`);
  }
  if (highCritical.length > 0) {
    out(`${MARK.crit()} ${c.red(c.bold(`${highCritical.length} HIGH/CRITICAL ToB finding(s) — PRIORITIZE THESE`))}`);
  } else {
    out(`${MARK.ok()} ${c.green("no high or critical Trail of Bits findings")}`);
  }
}

/** Closing verdict box. */
export function verdict(v: {
  validated: number;
  newOrChanged: number;
  spentUsd: number;
  tob: { attempted: number; succeeded: number; highCritical: number };
}): void {
  if (off) return;
  const line1 = `${v.validated} validated · ${v.newOrChanged} new/changed · $${v.spentUsd.toFixed(4)} spent`;
  out();
  out(c.gray("  ┌── ") + c.bold("VERDICT") + c.gray(" " + "─".repeat(W - 11) + "┐"));
  out(c.gray("  │ ") + pad(line1) + c.gray(" │"));
  // A failed ToB pass must NOT read as "clean" — distinguish it explicitly.
  const { attempted, succeeded, highCritical } = v.tob;
  let alert: string;
  if (attempted > 0 && succeeded === 0) {
    alert = c.yellow(c.bold("⚠ ToB pass FAILED — no Trail of Bits coverage this run"));
  } else if (highCritical > 0) {
    alert = c.red(c.bold(`⚠ ${highCritical} HIGH/CRITICAL ToB finding(s) — review first`));
  } else if (succeeded < attempted) {
    alert = c.yellow(`⚠ ToB ran for ${succeeded}/${attempted} models — partial coverage, none high/critical`);
  } else if (succeeded > 0) {
    alert = c.green("✓ no high/critical Trail of Bits findings");
  } else {
    alert = c.dim("Trail of Bits pass not run");
  }
  out(c.gray("  │ ") + pad(alert) + c.gray(" │"));
  out(c.gray("  └" + "─".repeat(W) + "┘"));
  out();
}
