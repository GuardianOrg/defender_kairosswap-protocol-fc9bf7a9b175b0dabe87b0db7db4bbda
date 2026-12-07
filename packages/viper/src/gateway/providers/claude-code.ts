/**
 * Claude Code CLI provider (§3B).
 *
 * Uses the LOCAL `claude` CLI in headless print mode as the model backend, so
 * Viper runs on your existing Claude Code subscription/auth — no separate
 * ANTHROPIC_API_KEY, no per-token billing setup. This is the "model is a
 * swappable component" design paying off: same ModelProvider interface, a
 * different backend.
 *
 *   claude -p --output-format json --model <m> --system-prompt <sys> \
 *          --disallowedTools <...>            (user prompt on stdin)
 *
 * SECURITY: Viper feeds this UNTRUSTED contract source. The CLI is invoked with
 * all execution/IO tools disabled and from a neutral temp cwd, so a prompt
 * injection in target code cannot make the sub-agent run Bash, write files, read
 * local secrets, or hit the network. It behaves as a pure text completion.
 */

import { execFile } from "node:child_process";
import os from "node:os";
import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
} from "../provider";
import { withRetry } from "../retry";

// Every built-in Claude Code tool that can execute, write, read, or exfiltrate.
// Kept as a disallow-list so the sub-agent is a pure completion engine.
//
// IMPORTANT: `claude --disallowedTools` validates each name strictly — an
// UNKNOWN tool name is not ignored, it fails the whole invocation with a
// non-zero exit ("Permission deny rule <X> matches no known tool"). So this list
// must contain only names the installed CLI recognizes. Tool names drift between
// CLI versions; `complete()` catches an unknown-deny-rule failure, strips the
// offending name(s), and retries — so a drifted name degrades to "not disabled"
// rather than killing the run. (`SlashCommand` was removed here because CLI 2.1.x
// renamed/dropped it; the retry would have handled it too, but keeping the list
// clean avoids a wasted first attempt every call.)
const DISABLED_TOOLS = [
  "Bash",
  "BashOutput",
  "KillShell",
  "KillBash",
  "Edit",
  "Write",
  "NotebookEdit",
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "ExitPlanMode",
  "TodoWrite",
];

interface ClaudeCliResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  stop_reason?: string;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  /**
   * Per-build usage, keyed by the CLI's full model id (`claude-opus-5[1m]`).
   * This is how a version-agnostic alias (`opus[1m]`) is resolved back to the
   * build that actually served the call. A single call can list several builds
   * when the CLI delegates to a helper model, so the primary is chosen by output
   * tokens rather than key order.
   */
  modelUsage?: Record<string, { outputTokens?: number; contextWindow?: number } | undefined>;
}

/** The build that did the real work in a CLI call: the `modelUsage` entry with the
 *  most output tokens. Ties and missing counts fall back to first-key order, so a
 *  single-entry map (the common case) always returns that entry. */
export function primaryModelUsage(
  modelUsage: ClaudeCliResult["modelUsage"],
): { model: string; contextWindow?: number } | undefined {
  const entries = Object.entries(modelUsage ?? {});
  if (entries.length === 0) return undefined;
  let best = entries[0]!;
  for (const e of entries.slice(1)) {
    if ((e[1]?.outputTokens ?? 0) > (best[1]?.outputTokens ?? 0)) best = e;
  }
  return { model: best[0], contextWindow: best[1]?.contextWindow };
}

export interface ClaudeCodeOptions {
  /** CLI binary (default `claude`, or $VIPER_CLAUDE_BIN). */
  bin?: string;
  /** Per-call timeout in ms (default 10 min, or $VIPER_CLAUDE_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Registry provider key this instance reports as (default "claude-code"). */
  providerName?: string;
  /** Retry/log label prefix (default "claude"). */
  labelPrefix?: string;
  /**
   * Extra environment overlaid on the spawned `claude` process. A value of
   * `undefined` UNSETS that variable in the child. Used to redirect the CLI at
   * an Anthropic-compatible endpoint (e.g. Kimi/Moonshot) without mutating the
   * parent process env or the other providers running in the same review.
   */
  env?: Record<string, string | undefined>;
}

export class ClaudeCodeProvider implements ModelProvider {
  readonly name: string;
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly labelPrefix: string;
  private readonly envOverlay?: Record<string, string | undefined>;

  constructor(opts: ClaudeCodeOptions = {}) {
    this.bin = opts.bin ?? process.env.VIPER_CLAUDE_BIN ?? "claude";
    // 10-min default: PoC synthesis on a large-context prompt can legitimately run
    // several minutes on `claude -p`; 300s was too tight and truncated real calls.
    this.timeoutMs = opts.timeoutMs ?? Number(process.env.VIPER_CLAUDE_TIMEOUT_MS ?? 600_000);
    this.name = opts.providerName ?? "claude-code";
    this.labelPrefix = opts.labelPrefix ?? "claude";
    this.envOverlay = opts.env;
  }

  /** Build the child env: process.env plus the overlay (undefined values unset). */
  private childEnv(): NodeJS.ProcessEnv | undefined {
    if (!this.envOverlay) return undefined; // inherit parent env unchanged
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(this.envOverlay)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    return env;
  }

  /** One CLI invocation in `cwd`. Rejects (with stderr) only on a non-zero exit
   *  that produced no stdout — so an unknown-deny-rule failure surfaces its message. */
  private execClaude(args: string[], prompt: string, cwd: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        this.bin,
        args,
        { cwd, timeout: this.timeoutMs, maxBuffer: 64 * 1024 * 1024, env: this.childEnv() },
        (err, out, stderr) => {
          if (err && !out) {
            // Tag timeouts so the transient-retry doesn't re-run a long call, and put
            // the tag FIRST so it survives the caller's short error-log truncation
            // (the err.message echoes the whole command incl. the system prompt, which
            // otherwise pushes the tag past the truncation window).
            const timeout = (err as { killed?: boolean }).killed
              ? ` [timeout after ${Math.round(this.timeoutMs / 1000)}s]`
              : "";
            reject(new Error(`claude CLI failed${timeout} (${err.message}). Is \`claude\` installed and authenticated?\n${stderr}`));
            return;
          }
          resolve(out);
        },
      );
      child.stdin?.end(prompt);
    });
  }

  async complete(modelId: string, req: CompletionRequest): Promise<CompletionResponse> {
    // Viper drives single-turn completions; flatten the message list to one prompt.
    const prompt = req.messages
      .filter(m => m.role === "user" || m.role === "assistant")
      .map(m => (m.role === "assistant" ? `[prior assistant output]\n${m.content}` : m.content))
      .join("\n\n");

    // Navigation mode (self-audit): run IN the source dir with read-only file tools
    // enabled so the model reads the WHOLE tree itself — no pasted, truncated source.
    // Otherwise: neutral temp cwd, all tools off (untrusted-source isolation).
    const navigate = req.navigate === true && !!req.workingDir;
    const cwd = navigate ? (req.workingDir as string) : os.tmpdir();
    const NAV_TOOLS = ["Read", "Glob", "Grep"];

    const baseArgs = (disabled: string[]): string[] => {
      const args = ["-p", "--output-format", "json", "--model", modelId, "--system-prompt", req.system];
      if (navigate) {
        // Pre-approve read-only navigation (headless needs explicit allow); keep
        // every write/exec/network tool disabled.
        args.push("--allowedTools", ...NAV_TOOLS);
        args.push("--disallowedTools", ...disabled.filter(t => !NAV_TOOLS.includes(t)));
      } else {
        args.push("--disallowedTools", ...disabled);
      }
      return args;
    };

    // One full completion attempt: deny-rule self-heal loop → exec → parse.
    const attemptOnce = async (): Promise<CompletionResponse> => {
      // Self-heal against CLI tool-name drift: if the binary rejects a deny-rule as
      // an unknown tool (fatal non-zero exit), strip the offending name(s) and retry
      // rather than failing the whole run. Bounded by the list length.
      let disabled = DISABLED_TOOLS.slice();
      let stdout = "";
      for (let attempt = 0; ; attempt++) {
        try {
          stdout = await this.execClaude(baseArgs(disabled), prompt, cwd);
          break;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const unknown = [...msg.matchAll(/deny rule "([^"]+)" matches no known tool/g)].map(m => m[1]);
          const stripped = disabled.filter(t => !unknown.includes(t));
          // FAIL CLOSED in isolation mode: if the CLI doesn't recognize a deny rule,
          // its tool taxonomy differs from ours and a dangerous tool could have been
          // renamed out from under the deny-list — for UNTRUSTED source we must not
          // silently run with a weaker list, so abort. In navigate mode the source is
          // the operator's own repo and read-only file tools are intentionally on, so
          // stripping an unknown benign name and retrying is acceptable.
          if (unknown.length === 0 || stripped.length === disabled.length || attempt >= DISABLED_TOOLS.length) {
            throw e;
          }
          if (!navigate) {
            throw new Error(
              `claude CLI rejected deny rule(s) ${JSON.stringify(unknown)} as unknown tools. Refusing to run ` +
                `untrusted-source isolation with an unverified deny-list (fail-closed). Update DISABLED_TOOLS to the ` +
                `CLI's current tool names.`,
            );
          }
          disabled = stripped;
        }
      }

      let doc: ClaudeCliResult;
      try {
        doc = JSON.parse(stdout) as ClaudeCliResult;
      } catch {
        throw new Error(`claude CLI returned non-JSON output:\n${stdout.slice(0, 800)}`);
      }
      if (doc.is_error || doc.subtype !== "success") {
        throw new Error(`claude CLI error (${doc.subtype ?? "unknown"}): ${(doc.result ?? "").slice(0, 400)}`);
      }

      const usage = doc.usage ?? {};
      const primary = primaryModelUsage(doc.modelUsage);
      return {
        text: doc.result ?? "",
        toolCalls: [],
        usage: {
          // Include cache tokens so token telemetry reflects real input processed.
          inputTokens:
            (usage.input_tokens ?? 0) +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0),
          outputTokens: usage.output_tokens ?? 0,
        },
        stopReason: doc.stop_reason ?? "end_turn",
        // Authoritative cost from the CLI (includes cache + any helper models).
        costUsd: doc.total_cost_usd,
        // Resolve the alias we passed (`opus[1m]`) to the build that served it.
        resolvedModel: primary?.model,
        contextWindow: primary?.contextWindow,
      };
    };

    // Retry transient CLI failures (dropped connection / mid-response API error) —
    // these knocked out most hypotheses in a real run. Auth failures, timeouts, and
    // deny-rule errors are NOT retried (see isTransientClaudeCli).
    return withRetry(attemptOnce, { label: `${this.labelPrefix}:${modelId}`, attempts: 3, baseDelayMs: 1500, isRetryable: isTransientClaudeCli });
  }
}

/** A transient claude-CLI failure worth retrying: a dropped connection or a
 *  mid-response API error. Excludes timeouts (too costly to re-run), auth errors,
 *  and deny-rule/tool-name errors (deterministic — a retry re-fails identically). */
export function isTransientClaudeCli(err: unknown): boolean {
  const m = String(err).toLowerCase();
  if (m.includes("[timeout")) return false; // matches "[timeout]" and "[timeout after Ns]"
  if (m.includes("deny rule") || m.includes("no known tool")) return false;
  if (m.includes("not authenticated") || m.includes("/login") || m.includes("please run")) return false;
  return (
    m.includes("connection closed") ||
    m.includes("api error") ||
    m.includes("econnreset") ||
    m.includes("socket hang up") ||
    m.includes("overloaded") ||
    m.includes("rate limit") ||
    m.includes("non-json") ||
    m.includes("command failed")
  );
}
