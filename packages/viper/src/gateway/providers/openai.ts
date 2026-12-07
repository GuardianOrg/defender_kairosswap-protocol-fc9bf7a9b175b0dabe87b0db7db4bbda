/**
 * OpenAI provider adapter (§3B).
 *
 * The API-key backend for OpenAI models, alongside the local `claude` / `grok`
 * CLIs and the Anthropic HTTP provider. Implemented against the Chat Completions
 * API over global `fetch` (Node >= 18) so the package keeps ZERO runtime deps —
 * no `openai` SDK, no lockfile churn. Same `ModelProvider` interface as every
 * other backend; adding it was a new adapter + a registry row, never a rebuild.
 *
 * Credentials are read from the environment at call time and never logged:
 *   OPENAI_API_KEY   (required)          — your OpenAI secret key
 *   OPENAI_BASE_URL  (optional)          — override for Azure/proxy/compatible hosts
 *   VIPER_OPENAI_MODEL (optional)        — override the registry modelId (default
 *                                          is gpt-5.6-sol; e.g. gpt-5.6-terra/luna)
 *
 * SECURITY: Viper feeds this UNTRUSTED contract source. There is no tool/function
 * execution wired here — the adapter is a pure text completion — so a prompt
 * injection in target code has no capability to act. (Tool specs are forwarded
 * only if a caller ever supplies them; the engine's review loop does not.)
 */

import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
  ToolCall,
} from "../provider";
import { withRetry, isTransientHttp, HttpProviderError } from "../retry";

interface OpenAIToolCall {
  id: string;
  type: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIResponse {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: OpenAIToolCall[] };
    finish_reason?: string;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: { message?: string };
  /** The concrete build OpenAI served (an alias like `gpt-5.6` resolves to a dated id). */
  model?: string;
}

/** Map OpenAI finish_reason to the provider-neutral stopReason vocabulary. */
function mapStopReason(reason: string | undefined): string {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    default:
      return reason ?? "stop";
  }
}

export class OpenAIProvider implements ModelProvider {
  readonly name = "openai";

  constructor(
    private readonly apiKey = process.env.OPENAI_API_KEY,
    private readonly baseUrl = process.env.OPENAI_BASE_URL ?? "https://api.openai.com",
  ) {}

  async complete(modelId: string, req: CompletionRequest): Promise<CompletionResponse> {
    if (!this.apiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set. Set it to run with an OpenAI model, or use --claude/--grok / the mock provider.",
      );
    }

    // Env override lets you point the `openai` registry row at any model your key
    // can reach without editing the registry (e.g. a newer reasoning model).
    const model = process.env.VIPER_OPENAI_MODEL || modelId;

    const messages = [
      { role: "system", content: req.system },
      ...req.messages
        .filter(m => m.role === "user" || m.role === "assistant")
        .map(m => ({ role: m.role, content: m.content })),
    ];

    const body: Record<string, unknown> = {
      model,
      messages,
      // Current param name; `max_tokens` is rejected by reasoning models.
      max_completion_tokens: req.maxTokens,
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map(t => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    };
    // Only send temperature when the caller explicitly set one: reasoning models
    // (o-series, gpt-5) reject any non-default temperature with a 400, and the
    // review loop leaves it unset, so omitting it keeps the adapter model-agnostic.
    if (req.temperature !== undefined) body.temperature = req.temperature;

    // Retry rate limits (429) / transient 5xx with backoff; 4xx fail fast.
    const data = await withRetry<OpenAIResponse>(
      async () => {
        const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          throw new HttpProviderError(res.status, `OpenAI API error ${res.status}: ${detail.slice(0, 500)}`);
        }
        return (await res.json()) as OpenAIResponse;
      },
      { label: `openai:${model}`, isRetryable: isTransientHttp },
    );
    if (data.error) throw new Error(`OpenAI API error: ${data.error.message ?? "unknown"}`);
    const choice = data.choices?.[0];
    const message = choice?.message;

    const toolCalls: ToolCall[] = (message?.tool_calls ?? [])
      .filter(tc => tc.function?.name)
      .map(tc => {
        let args: Record<string, unknown> = {};
        try {
          args = tc.function?.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
        } catch {
          /* leave args empty on malformed JSON rather than throwing */
        }
        return { id: tc.id, name: tc.function?.name as string, arguments: args };
      });

    return {
      text: message?.content ?? "",
      toolCalls,
      usage: {
        inputTokens: data.usage?.prompt_tokens ?? 0,
        outputTokens: data.usage?.completion_tokens ?? 0,
      },
      stopReason: mapStopReason(choice?.finish_reason),
      resolvedModel: data.model,
    };
  }
}
