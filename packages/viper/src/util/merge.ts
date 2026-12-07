/**
 * Merge helpers for provenance fields that accumulate across runs.
 */

/** Registry alias → the full model builds observed behind it, e.g.
 *  `{ "claude-code-opus": ["claude-opus-5[1m]"] }`. More than one build appears once a
 *  finding survives a model upgrade — the alias is stable, the builds are not. */
export type ModelBuildMap = Record<string, string[]>;

/**
 * Deep-union two build maps, deduped and order-stable, collapsing an empty result to
 * `undefined`.
 *
 * `undefined` must survive the merge: "no build recorded" (an older finding, or a
 * provider that reports none) has to stay distinguishable from "recorded, and empty",
 * or the UI would render an empty build list instead of falling back to the alias.
 */
export function mergeBuilds(a?: ModelBuildMap, b?: ModelBuildMap): ModelBuildMap | undefined {
  const keys = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])];
  if (keys.length === 0) return undefined;
  const out: ModelBuildMap = {};
  for (const k of keys) {
    const builds = [...new Set([...(a?.[k] ?? []), ...(b?.[k] ?? [])])];
    if (builds.length > 0) out[k] = builds;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
