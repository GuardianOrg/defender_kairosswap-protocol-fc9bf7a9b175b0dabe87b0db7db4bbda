/**
 * Kimi (Moonshot) provider — the Claude Code CLI redirected at Moonshot's
 * Anthropic-compatible endpoint.
 *
 * Kimi K3 speaks the Anthropic Messages API at ANTHROPIC_BASE_URL with an
 * ANTHROPIC_AUTH_TOKEN, so we reuse the ENTIRE ClaudeCodeProvider machinery
 * (untrusted-source tool isolation, deny-list self-heal, JSON parsing, CLI cost
 * reporting, filesystem navigation) and only overlay the routing env on the
 * spawned `claude` process. The overlay is injected per-invocation, so it never
 * leaks into the parent process env or the other models in the same run — a
 * `claude-code-opus` and a `kimi3` model can run side-by-side in one review.
 *
 * Marked provider "kimi-code" / registry name "kimi3", so every run banner,
 * ToB report header, report filename, and ledger entry attributes findings to
 * Kimi, not Claude.
 *
 * Credentials (first found wins):
 *   VIPER_KIMI_API_KEY → ANTHROPIC_AUTH_TOKEN → MOONSHOT_API_KEY
 * Endpoint override: VIPER_KIMI_BASE_URL (default https://api.moonshot.ai/anthropic/).
 * Model override:    VIPER_KIMI_MODEL (else the registry row's modelId, kimi-k3).
 */

import { ClaudeCodeProvider } from "./claude-code";
import type { CompletionRequest, CompletionResponse } from "../provider";

const DEFAULT_BASE_URL = "https://api.moonshot.ai/anthropic/";

export class KimiCodeProvider extends ClaudeCodeProvider {
  constructor() {
    const token =
      process.env.VIPER_KIMI_API_KEY ??
      process.env.ANTHROPIC_AUTH_TOKEN ??
      process.env.MOONSHOT_API_KEY;
    if (!token) {
      throw new Error(
        "Kimi provider needs an API key. Set VIPER_KIMI_API_KEY (or ANTHROPIC_AUTH_TOKEN / " +
          "MOONSHOT_API_KEY) to your Moonshot key. Endpoint: VIPER_KIMI_BASE_URL " +
          `(default ${DEFAULT_BASE_URL}).`,
      );
    }
    super({
      providerName: "kimi-code",
      labelPrefix: "kimi",
      // Kimi via Moonshot is slower per call than local Claude/Grok, and the
      // navigate-mode ToB audit is a long multi-turn read/analyze pass — the 10-min
      // claude-code default times out mid-report (observed 10m02s failures). Give it
      // generous headroom; override with VIPER_KIMI_TIMEOUT_MS.
      timeoutMs: Number(process.env.VIPER_KIMI_TIMEOUT_MS ?? 1_800_000),
      env: {
        // Route the spawned `claude` CLI at Moonshot's Anthropic-compatible API.
        ANTHROPIC_BASE_URL: process.env.VIPER_KIMI_BASE_URL ?? DEFAULT_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: token,
        // Ensure token auth wins: a stray subscription api-key in the parent env
        // must not shadow the Moonshot token in the child.
        ANTHROPIC_API_KEY: undefined,
      },
    });
  }

  /** Let VIPER_KIMI_MODEL override the registry modelId (mirrors --openai's env override). */
  async complete(modelId: string, req: CompletionRequest): Promise<CompletionResponse> {
    const r = await super.complete(process.env.VIPER_KIMI_MODEL ?? modelId, req);
    // The local `claude` CLI can't price Moonshot's kimi-k3, so its reported
    // total_cost_usd is unreliable (typically 0/absent). Drop it so the gateway's
    // budget estimates cost from token usage × the registry's Kimi rates — otherwise
    // a bogus $0 would leave --budget unenforced even though kimi-code is metered.
    return { ...r, costUsd: undefined };
  }
}
