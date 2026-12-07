/**
 * Board mode + auth.
 *
 * The same SPA serves two deployments:
 *   - LOCAL: `viper ui` node server, all data + triage via same-origin `/api/*`.
 *   - HOSTED: Amplify static build (VITE_VIPER_MODE=hosted). Findings come from static
 *     `/data/*.json` snapshots; triage is live via the remote Lambda at VITE_VIPER_API_BASE,
 *     gated by a per-user token that doubles as login (see api.login).
 */

export const HOSTED = import.meta.env.VITE_VIPER_MODE === "hosted";

/** Base URL of the triage Lambda (Function URL), no trailing slash. Hosted mode only. */
export const API_BASE = String(import.meta.env.VITE_VIPER_API_BASE ?? "").replace(/\/+$/, "");

const TOKEN_KEY = "viper.token";
const NAME_KEY = "viper.name";

export interface Auth {
  token: string;
  name: string;
}

export function getAuth(): Auth | null {
  try {
    const token = localStorage.getItem(TOKEN_KEY);
    const name = localStorage.getItem(NAME_KEY);
    return token && name ? { token, name } : null;
  } catch {
    return null;
  }
}

export function setAuth(token: string, name: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(NAME_KEY, name);
  } catch {
    /* private-mode / storage disabled — session stays in memory only */
  }
}

export function clearAuth(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(NAME_KEY);
  } catch {
    /* ignore */
  }
}
