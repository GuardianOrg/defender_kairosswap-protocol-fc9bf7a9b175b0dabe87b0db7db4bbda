/**
 * Tolerant extraction of model output.
 *
 * Models wrap JSON in prose or ```json fences and Solidity in ```solidity fences.
 * These helpers recover the payload without a dependency, and fail soft (empty
 * result) rather than throwing — a malformed hypothesis list should skip, not
 * crash the run.
 */

/** Extract the first top-level JSON array from arbitrary text. */
export function extractJsonArray(text: string): unknown[] {
  // Fast path: whole string is JSON.
  const trimmed = text.trim();
  const direct = tryParseArray(trimmed);
  if (direct) return direct;

  // Strip a ```json fence if present.
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    const inFence = tryParseArray(fence[1].trim());
    if (inFence) return inFence;
  }

  // Otherwise, find the first balanced [...] region.
  const start = trimmed.indexOf("[");
  if (start === -1) return [];
  let depth = 0;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) {
        const slice = trimmed.slice(start, i + 1);
        const parsed = tryParseArray(slice);
        if (parsed) return parsed;
      }
    }
  }
  return [];
}

function tryParseArray(s: string): unknown[] | null {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Extract the first top-level JSON OBJECT from arbitrary text (fenced or bare).
 * Mirrors extractJsonArray but for a single `{...}`. The balanced-brace scan is
 * string-aware so a `}` inside a description string doesn't close the object
 * early. Fails soft (null) rather than throwing.
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const direct = tryParseObject(trimmed);
  if (direct) return direct;

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    const inFence = tryParseObject(fence[1].trim());
    if (inFence) return inFence;
  }

  const start = trimmed.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        const parsed = tryParseObject(trimmed.slice(start, i + 1));
        if (parsed) return parsed;
      }
    }
  }
  return null;
}

function tryParseObject(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Extract Solidity source, stripping a ```solidity fence if the model added one. */
export function extractSolidity(text: string): string {
  const fence = text.match(/```(?:solidity|sol)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) return fence[1].trim();
  return text.trim();
}

/**
 * Split a ToB report into its narrative markdown and the trailing structured
 * finding index. The pass appends a fenced ```json array of {title,class,severity,
 * pocable}; we parse the LAST such block and strip it from the narrative so the
 * markdown stays clean. Fails soft: no/invalid block → empty findings, full text
 * kept as the narrative.
 */
export function splitTobReport(text: string): {
  markdown: string;
  findings: Array<{ title: string; class: string; severity: string; pocable: boolean; detail?: string }>;
} {
  // Scan fenced blocks from LAST to first and use the first one that actually parses
  // as a JSON array. (Only checking the very last fence would drop all findings if
  // the model appended any trailing non-JSON fence after the findings block.)
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  let last: RegExpMatchArray | undefined;
  let arr: unknown[] | null = null;
  for (let i = fences.length - 1; i >= 0; i--) {
    const f = fences[i];
    if (!f || f[1] === undefined) continue;
    const parsed = tryParseArray(f[1].trim());
    if (parsed) {
      last = f;
      arr = parsed;
      break;
    }
  }
  if (!last || !arr) return { markdown: text.trim(), findings: [] };
  const findings = arr
    .map(x => x as Record<string, unknown>)
    .filter(x => x && typeof x.title === "string")
    .map(x => ({
      title: String(x.title),
      class: String(x.class ?? "other"),
      severity: String(x.severity ?? "undetermined"),
      pocable: x.pocable !== false, // default to pocable unless explicitly false
      detail: typeof x.detail === "string" ? x.detail : undefined,
    }));
  // Remove only the trailing JSON block from the narrative.
  const markdown = (text.slice(0, last.index) + text.slice((last.index ?? 0) + last[0].length)).trim();
  return { markdown, findings };
}

/** Small stable non-cryptographic id (djb2) — deterministic, no deps. */
export function hashId(input: string): string {
  let h = 5381;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) + h + input.charCodeAt(i)) >>> 0;
  }
  return h.toString(36).padStart(7, "0").slice(0, 8);
}
