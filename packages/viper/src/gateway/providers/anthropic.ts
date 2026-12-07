/**
 * Anthropic provider adapter (§3B).
 *
 * Implemented against the Messages API over global `fetch` (Node >= 18) so the
 * package carries no SDK runtime dependency — keeping viper installable in the
 * monorepo without touching the lockfile. Swap-in for any other provider is the
 * same `ModelProvider` interface plus a registry row.
 *
 * The API key is read from the environment at call time and never logged.
 */

import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
  ToolCall,
} from "../provider";
import { withRetry, isTransientHttp, HttpProviderError } from "../retry";

const ANTHROPIC_VERSION = "2023-06-01";

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

interface AnthropicResponse {
  content: AnthropicContentBlock[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
  /** The concrete build the API served (an alias resolves to a dated id). */
  model?: string;
}

export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";

  constructor(
    private readonly apiKey = process.env.ANTHROPIC_API_KEY,
    private readonly baseUrl = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com",
  ) {}

  async complete(modelId: string, req: CompletionRequest): Promise<CompletionResponse> {
    if (!this.apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is not set. Use the mock provider for offline runs, or set the key.",
      );
    }

    const body = {
      model: modelId,
      max_tokens: req.maxTokens,
      temperature: req.temperature ?? 0,
      system: req.system,
      messages: req.messages
        .filter(m => m.role === "user" || m.role === "assistant")
        .map(m => ({ role: m.role, content: m.content })),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map(t => ({
              name: t.name,
              description: t.description,
              input_schema: t.parameters,
            })),
          }
        : {}),
    };

    const data = await withRetry<AnthropicResponse>(
      async () => {
        const res = await fetch(`${this.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": this.apiKey as string,
            "anthropic-version": ANTHROPIC_VERSION,
          },
          body: JSON.stringify(body),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          throw new HttpProviderError(res.status, `Anthropic API error ${res.status}: ${detail.slice(0, 500)}`);
        }
        return (await res.json()) as AnthropicResponse;
      },
      { label: `anthropic:${modelId}`, isRetryable: isTransientHttp },
    );
    const text = data.content
      .filter(b => b.type === "text" && typeof b.text === "string")
      .map(b => b.text)
      .join("");
    const toolCalls: ToolCall[] = data.content
      .filter(b => b.type === "tool_use" && b.id && b.name)
      .map(b => ({ id: b.id as string, name: b.name as string, arguments: b.input ?? {} }));

    return {
      text,
      toolCalls,
      usage: {
        inputTokens: data.usage.input_tokens,
        outputTokens: data.usage.output_tokens,
      },
      stopReason: data.stop_reason,
      resolvedModel: data.model,
    };
  }
}
