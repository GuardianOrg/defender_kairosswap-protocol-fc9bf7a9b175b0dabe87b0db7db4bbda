/**
 * Provider-agnostic model interface (§3B).
 *
 * Every model call in the system goes through a `ModelProvider`. Adding a new
 * provider (Anthropic, OpenAI, Gemini, a local model) is implementing this one
 * interface plus a registry row — never a rebuild. This is design principle #1:
 * the model is a swappable component.
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: Role;
  content: string;
  /** For tool-result messages, the id of the call this answers. */
  toolCallId?: string;
}

/** A tool the model may call, described provider-neutrally (JSON Schema params). */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** A tool call the model emitted. */
export interface ToolCall {
  id: string;
  name: string;
  /** Parsed arguments object. */
  arguments: Record<string, unknown>;
}

export interface CompletionRequest {
  system: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens: number;
  temperature?: number;
  /**
   * Filesystem navigation (§ self-audit). When `navigate` is set, a capable
   * provider (the Claude Code CLI) runs IN `workingDir` with read-only file tools
   * (Read/Glob/Grep) enabled, so the model reads the entire source tree itself
   * instead of receiving it pasted into the prompt. Providers that can't navigate
   * ignore these and expect the source embedded in the messages.
   */
  navigate?: boolean;
  workingDir?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface CompletionResponse {
  /** Assistant free-text (may be empty when the model only called tools). */
  text: string;
  /** Any tool calls the model requested this turn. */
  toolCalls: ToolCall[];
  usage: TokenUsage;
  /** Why the model stopped: "stop" | "tool_use" | "max_tokens" | provider-specific. */
  stopReason: string;
  /**
   * Authoritative USD cost reported by the provider, when available (e.g. the
   * Claude Code CLI's total_cost_usd). When set, the gateway charges this
   * directly instead of estimating from tokens × registry rate.
   */
  costUsd?: number;
  /**
   * The concrete model BUILD the provider actually served, when it reports one
   * (e.g. the Claude Code CLI's `modelUsage` key: `claude-opus-5[1m]`). The
   * registry deliberately pins version-agnostic aliases like `opus[1m]`, so this
   * is the only record of which build a given run really used — it is stamped
   * onto findings and reports for provenance.
   */
  resolvedModel?: string;
  /** Context window the provider served this call with, when reported. Lets a run
   *  prove the 1M-context variant actually took effect rather than assuming it. */
  contextWindow?: number;
}

export interface ModelProvider {
  /** Registry provider key, e.g. "anthropic" | "mock". */
  readonly name: string;
  /** One completion call. Implementations must be side-effect free besides the HTTP call. */
  complete(modelId: string, req: CompletionRequest): Promise<CompletionResponse>;
}
