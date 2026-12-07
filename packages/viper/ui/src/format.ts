import type { Issue } from "./types";

/**
 * Render an issue's models as `alias (build)`.
 *
 * The registry alias is a moving pointer — `claude-code-opus` follows whatever Opus
 * is current — so the build that actually ran is what makes a finding reproducible.
 * Aliases with no recorded build (findings from before build capture, or the mock
 * provider) render bare rather than showing empty parens.
 */
export function formatModels(issue: Pick<Issue, "models" | "modelBuilds">): string {
  return issue.models
    .map(m => {
      const builds = issue.modelBuilds?.[m] ?? [];
      return builds.length > 0 ? `${m} (${builds.join(", ")})` : m;
    })
    .join(", ");
}
