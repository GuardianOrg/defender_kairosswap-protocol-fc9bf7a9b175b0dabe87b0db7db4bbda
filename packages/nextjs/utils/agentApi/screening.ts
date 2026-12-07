/**
 * TRM screening for the public agent API. A quote that names an `account` returns calldata bound to that
 * wallet, so the wallet is screened with the same rules as the app's gate (utils/trmScreening) first.
 *
 * Agents re-quote often, so verdicts are cached per address (per instance): a compliant wallet for 10
 * minutes, a blocked one for an hour. "unavailable" is never cached, and it fails closed.
 */
import { type ScreeningResult, screenAddress } from "~~/utils/trmScreening";

const TTL_MS: Record<"compliant" | "blocked", number> = { compliant: 10 * 60_000, blocked: 60 * 60_000 };
const MAX_ENTRIES = 10_000;

const cache = new Map<string, { result: ScreeningResult; expiresAt: number }>();

export const screenAgentAccount = async (account: string): Promise<ScreeningResult> => {
  const key = account.toLowerCase();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.result;

  const result = await screenAddress(account);
  if (result.status !== "unavailable") {
    // Map iteration is insertion order, so this drops the oldest entry.
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(key, { result, expiresAt: Date.now() + TTL_MS[result.status] });
  }
  return result;
};
