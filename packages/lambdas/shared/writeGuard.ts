/**
 * Contract-write guard shared by all on-chain-writing lambdas.
 *
 * FAIL-CLOSED: writes happen only when CONTRACT_WRITES_ENABLED is explicitly
 * "true" (case/whitespace-insensitive). Unset, empty, or any other value
 * means no-op — a function that must write on-chain must say so explicitly
 * (prod deploy scripts set true; dev deploys set false).
 *
 * A per-invocation event flag can override either way, but ONLY as a strict
 * boolean — string values like "false" are rejected (logged and ignored) so a
 * JSON-quoting mistake can never flip a dev function live:
 *
 *   { "enable_writes": true }   // force real writes for this invocation
 *   { "enable_writes": false }  // force no-op for this invocation
 */

let contractWritesEnabled = false;

/** Resolve the effective write mode for an invocation. Tolerates null/undefined events (local runs). */
export function resolveWritesEnabled(event: unknown): boolean {
  const flag = (event as { enable_writes?: unknown } | null | undefined)?.enable_writes;
  if (typeof flag === "boolean") return flag;
  if (flag !== undefined) {
    console.error(
      `[writeGuard] ignoring non-boolean enable_writes override (${JSON.stringify(flag)}) — pass a JSON boolean, falling back to env`,
    );
  }
  return (process.env.CONTRACT_WRITES_ENABLED ?? "").trim().toLowerCase() === "true";
}

/**
 * Set the write mode for the current invocation. Call unconditionally at the
 * top of every handler invocation — warm containers reuse module state.
 */
export function setWritesEnabled(enabled: boolean) {
  contractWritesEnabled = enabled;
}

export function writesEnabled(): boolean {
  return contractWritesEnabled;
}
