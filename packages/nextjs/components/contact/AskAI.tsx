"use client";

import { useState } from "react";
import toast from "react-hot-toast";

const MAX_QUESTION_LEN = 1500;

const KAIROS_PREPROMPT =
  "I'm researching Kairos (https://kairosswap.com), a DeFi protocol for on-chain interest rate swaps. " +
  "it lets users trade interest rate movements with leverage, hedge interest rate risk, and lock in fixed yields. " +
  "Please answer my question:";

const buildPrompt = (question: string) => `${KAIROS_PREPROMPT}\n\n${question.trim()}`;

const openPrefilled = (base: string, question: string) => {
  const url = `${base}${encodeURIComponent(buildPrompt(question))}`;
  window.open(url, "_blank", "noopener,noreferrer");
};

// Grok first, then ChatGPT and Perplexity (all support reliable ?q= prefill).
const PREFILL_TARGETS = [
  { label: "Grok", base: "https://grok.com/?q=" },
  { label: "ChatGPT", base: "https://chatgpt.com/?q=" },
  { label: "Perplexity", base: "https://www.perplexity.ai/search?q=" },
];

export const AskAI = () => {
  const [question, setQuestion] = useState("");

  const hasQuestion = question.trim().length > 0;

  const handlePrefill = (base: string) => {
    if (!hasQuestion) return;
    openPrefilled(base, question);
  };

  // Claude removed web ?q= prefill (security) — copy the prompt and let the user paste it into Claude.
  const handleClaude = async () => {
    if (!hasQuestion) return;
    try {
      await navigator.clipboard.writeText(buildPrompt(question));
      toast.success("Prompt copied. Open claude.ai and paste it into a new chat.");
    } catch {
      toast.error("Couldn't copy automatically. Please copy your question manually.");
    }
  };

  return (
    <div className="card bg-base-200">
      <div className="card-body max-sm:p-4">
        <h2 className="card-title text-2xl mb-2">Have a Question About Kairos?</h2>
        <p className="text-base sm:text-lg text-base-content/70 mb-4">
          Have a question about how Kairos works? Type it below and open it in your favorite AI assistant, pre-loaded
          with context about the protocol.
        </p>

        <label className="form-control w-full">
          <textarea
            value={question}
            onChange={e => setQuestion(e.target.value)}
            maxLength={MAX_QUESTION_LEN}
            rows={3}
            aria-label="Your question about Kairos"
            className="textarea textarea-bordered w-full"
            placeholder="e.g. How does Kairos let me hedge interest rate risk?"
          />
        </label>

        <div className="card-actions mt-4 flex-wrap max-sm:grid max-sm:grid-cols-2 max-sm:gap-2">
          {PREFILL_TARGETS.map(target => (
            <button
              key={target.label}
              type="button"
              onClick={() => handlePrefill(target.base)}
              disabled={!hasQuestion}
              className="btn btn-outline btn-primary"
            >
              Ask {target.label}
            </button>
          ))}
          <button type="button" onClick={handleClaude} disabled={!hasQuestion} className="btn btn-outline btn-primary">
            Ask Claude
          </button>
        </div>
      </div>
    </div>
  );
};
