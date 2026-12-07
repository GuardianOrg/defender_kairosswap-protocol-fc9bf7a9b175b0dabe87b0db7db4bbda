/**
 * Deterministic mock provider.
 *
 * This is a TEST DOUBLE, not a model. It lets the whole plan-execute loop,
 * sandbox, registry, and reporting run offline with no API keys and no network,
 * so the M0 skeleton is demonstrable end-to-end (build plan §8 M0 DoD) and CI
 * can exercise the control flow. It never "discovers" anything — its output is
 * either scripted by the caller or a syntactically-valid default.
 *
 * The engine tags each request's system prompt with `[[viper:phase=...]]`
 * (see prompts.ts). Real providers ignore the tag; the mock keys off it.
 */

import type {
  CompletionRequest,
  CompletionResponse,
  ModelProvider,
} from "../provider";

export type MockPhase = "hypothesize" | "synthesize" | "refine" | "triage";

/** Caller-supplied canned responses, keyed by phase. */
export type MockScript = Partial<Record<MockPhase, string | ((req: CompletionRequest) => string)>>;

function detectPhase(req: CompletionRequest): MockPhase {
  const m = req.system.match(/\[\[viper:phase=(\w+)\]\]/);
  const phase = m?.[1];
  if (phase === "synthesize" || phase === "refine" || phase === "triage") return phase;
  return "hypothesize";
}

const DEFAULT_HYPOTHESES = JSON.stringify([
  {
    class: "oracle-manipulation",
    title: "Reference-rate index manipulation across shared oracle",
    goal: "Move the global per-oracle index to mint value on an open swap before settlement.",
    rationale:
      "The reference-rate index is shared across all markets on the same oracle; a manipulated read on one market perturbs settlement on another.",
    citedFindings: [],
    targetInvariant: "INV-SETTLE-SOLVENCY",
  },
]);

/** A minimal, compilable Foundry test skeleton (BaseTest-derived). */
const DEFAULT_POC = [
  "// SPDX-License-Identifier: UNLICENSED",
  "pragma solidity 0.8.34;",
  "",
  'import { BaseTest } from "../../base/BaseTest.sol";',
  "",
  "/// @dev Mock-generated skeleton. Replace with a real attack sequence.",
  "contract ViperGeneratedPoC is BaseTest {",
  "    function test_extractsValue() public {",
  "        uint256 before = token.balanceOf(address(this));",
  "        // ... attack sequence would go here ...",
  "        uint256 afterBal = token.balanceOf(address(this));",
  "        assertGe(afterBal, before, \"no value extracted\");",
  "    }",
  "}",
].join("\n");

export class MockProvider implements ModelProvider {
  readonly name = "mock";

  constructor(private readonly script: MockScript = {}) {}

  async complete(_modelId: string, req: CompletionRequest): Promise<CompletionResponse> {
    const phase = detectPhase(req);
    const scripted = this.script[phase];
    let text: string;
    if (typeof scripted === "function") text = scripted(req);
    else if (typeof scripted === "string") text = scripted;
    else text = phase === "hypothesize" ? DEFAULT_HYPOTHESES : DEFAULT_POC;

    // Deterministic, roughly-proportional token accounting for budget testing.
    const inputTokens = Math.ceil(
      (req.system.length + req.messages.reduce((a, m) => a + m.content.length, 0)) / 4,
    );
    const outputTokens = Math.ceil(text.length / 4);

    return {
      text,
      toolCalls: [],
      usage: { inputTokens, outputTokens },
      stopReason: "stop",
    };
  }
}
