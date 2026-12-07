/** Provider factory — maps a registry provider key to a concrete implementation. */

import type { ModelProvider } from "../provider";
import { AnthropicProvider } from "./anthropic";
import { ClaudeCodeProvider } from "./claude-code";
import { KimiCodeProvider } from "./kimi-code";
import { GrokCliProvider } from "./grok-cli";
import { OpenAIProvider } from "./openai";
import { MockProvider, type MockScript } from "./mock";

export interface ProviderFactoryOptions {
  /** Optional scripted responses for the mock provider (tests / demo). */
  mockScript?: MockScript;
}

export function createProvider(
  providerName: string,
  opts: ProviderFactoryOptions = {},
): ModelProvider {
  switch (providerName) {
    case "anthropic":
      return new AnthropicProvider();
    case "openai":
      return new OpenAIProvider();
    case "claude-code":
      return new ClaudeCodeProvider();
    case "kimi-code":
      return new KimiCodeProvider();
    case "grok-cli":
      return new GrokCliProvider();
    case "mock":
      return new MockProvider(opts.mockScript);
    default:
      throw new Error(
        `Unknown provider "${providerName}". Register an adapter in gateway/providers/index.ts.`,
      );
  }
}

export { MockProvider, AnthropicProvider, OpenAIProvider, ClaudeCodeProvider, KimiCodeProvider, GrokCliProvider };
export type { MockScript };
