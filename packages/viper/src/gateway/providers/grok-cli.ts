/**
 * Grok CLI provider (§3B).
 *
 * Uses the LOCAL `grok` CLI ("Grok Build") in headless single-turn mode, on your
 * existing Grok subscription — the second no-API-key backend alongside Claude
 * Code. Same ModelProvider interface, different binary.
 *
 *   grok --prompt-file <f> --output-format json [-m <model>] \
 *        --system-prompt-override <sys> --disallowed-tools <csv> \
 *        --disable-web-search --cwd <tmp>
 *
 * SECURITY: like the Claude provider, this feeds UNTRUSTED contract source, so
 * all execution/IO tools and web access are disabled and it runs from a neutral
 * temp cwd — a prompt injection in target code cannot make it act.
 *
 * NOTE: the JSON output shape could not be verified live (the test account's Grok
 * Build balance was exhausted), so the result-text extraction is defensive —
 * it tries the common field names and falls back to raw stdout. Adjust
 * `extractText` if your CLI version differs.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
} from "../provider";

// Grok takes a single comma-separated list (unlike Claude's space-separated).
const DISABLED_TOOLS =
  "Bash,BashOutput,KillShell,Edit,Write,NotebookEdit,Read,Glob,Grep,WebFetch,WebSearch,Task,Agent,SlashCommand,TodoWrite";


/** Detect the grok CLI's "not signed in" prompt so an unauthenticated run fails
 *  loudly instead of treating the prompt text as the model's response. */
export function looksUnauthenticated(text: string): boolean {
  const t = text.toLowerCase();
  return (
    t.includes("not signed in") ||
    t.includes("grok login") ||
    (t.includes("authenticate") && t.includes("xai_api_key"))
  );
}

function extractText(stdout: string): { text: string; costUsd?: number; inTok?: number; outTok?: number } {
  const trimmed = stdout.trim();
  try {
    const doc = JSON.parse(trimmed) as Record<string, unknown>;
    const cand =
      doc.result ?? doc.response ?? doc.text ?? doc.output ?? doc.content ?? doc.message;
    const text =
      typeof cand === "string"
        ? cand
        : Array.isArray(cand)
          ? cand.map(c => (typeof c === "string" ? c : (c as { text?: string })?.text ?? "")).join("")
          : trimmed;
    const usage = (doc.usage ?? {}) as Record<string, number>;
    const costUsd =
      (doc.total_cost_usd as number | undefined) ??
      (doc.cost_usd as number | undefined) ??
      (usage.cost_usd as number | undefined);
    return {
      text,
      costUsd,
      inTok: usage.input_tokens ?? usage.prompt_tokens,
      outTok: usage.output_tokens ?? usage.completion_tokens,
    };
  } catch {
    // Not JSON (or an unexpected shape) — treat stdout as the plain response.
    return { text: trimmed };
  }
}

export class GrokCliProvider implements ModelProvider {
  readonly name = "grok-cli";

  constructor(
    private readonly bin = process.env.VIPER_GROK_BIN ?? "grok",
    private readonly timeoutMs = Number(process.env.VIPER_GROK_TIMEOUT_MS ?? 300_000),
  ) {}

  async complete(modelId: string, req: CompletionRequest): Promise<CompletionResponse> {
    const prompt = req.messages
      .filter(m => m.role === "user" || m.role === "assistant")
      .map(m => (m.role === "assistant" ? `[prior assistant output]\n${m.content}` : m.content))
      .join("\n\n");

    // Large prompts go through a temp file rather than argv. Create it inside a
    // private, unpredictably-named dir (`mkdtemp` is mode 0700) and write it
    // 0600 — a predictable /tmp path is a symlink/race vector in shared envs.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "viper-grok-"));
    const promptFile = path.join(tmpDir, "prompt.txt");
    fs.writeFileSync(promptFile, prompt, { mode: 0o600 });

    // Navigation mode (self-audit, symmetric with the Claude backend): run in the
    // source dir with read-only file tools enabled so Grok reads the whole tree
    // itself. Otherwise a neutral temp cwd with all tools off.
    const navigate = req.navigate === true && !!req.workingDir;
    const cwd = navigate ? (req.workingDir as string) : os.tmpdir();
    const disabledTools = navigate
      ? DISABLED_TOOLS.split(",").filter(t => !["Read", "Glob", "Grep"].includes(t)).join(",")
      : DISABLED_TOOLS;

    const args = [
      "--prompt-file",
      promptFile,
      "--output-format",
      "json",
      "--system-prompt-override",
      req.system,
      "--disallowed-tools",
      disabledTools,
      "--disable-web-search",
    ];
    // modelId "default" means "use the CLI's default model" — don't pin -m.
    if (modelId && modelId !== "default") args.push("-m", modelId);

    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          this.bin,
          args,
          { cwd, timeout: this.timeoutMs, maxBuffer: 64 * 1024 * 1024 },
          (err, out, stderr) => {
            if (err && !out) {
              reject(new Error(`grok CLI failed (${err.message}). Is \`grok\` installed, authenticated, and in balance?\n${stderr.slice(0, 600)}`));
              return;
            }
            resolve(out);
          },
        );
      });

      const parsed = extractText(stdout);
      if (!parsed.text) throw new Error(`grok CLI returned an empty response:\n${stdout.slice(0, 600)}`);
      // The grok CLI returns exit 0 with a "Not signed in" prompt when
      // unauthenticated, which would otherwise be silently treated as the model's
      // answer (→ 0 findings / 0 hypotheses that read as "clean"). Fail loudly.
      if (looksUnauthenticated(parsed.text)) {
        throw new Error(
          "grok CLI is not authenticated — run `grok login` (or `grok login --device-code`), " +
            "or set XAI_API_KEY, then re-run.",
        );
      }
      return {
        text: parsed.text,
        toolCalls: [],
        usage: {
          inputTokens: parsed.inTok ?? Math.ceil(prompt.length / 4),
          outputTokens: parsed.outTok ?? Math.ceil(parsed.text.length / 4),
        },
        stopReason: "stop",
        costUsd: parsed.costUsd,
      };
    } finally {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}
