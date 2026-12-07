/**
 * How the MCP tools reach the KairosSwap public API (`/api/public/*` in packages/nextjs).
 *
 * Tools only ever see `ApiClient`, so the same server runs in two places:
 *   - stdio (`kairos-mcp`): `httpApiClient` calls https://kairosswap.com over HTTP.
 *   - the hosted endpoint (`app/api/mcp`): an in-process client that invokes the route handlers
 *     directly with the caller's own request headers, so per-IP limits and TRM screening still apply
 *     to the real caller rather than to the server.
 */

export type ApiPath =
  | "markets"
  | "quote"
  | "contracts"
  | "positions"
  | "position"
  | "build-exit"
  | "build-settle"
  | "loan-options"
  | "loan-quote"
  | "build-loan";

export interface ApiResponse {
  status: number;
  body: unknown;
}

export type ApiClient = (path: ApiPath, params: Record<string, string>) => Promise<ApiResponse>;

export const DEFAULT_API_URL = "https://kairosswap.com";

/** Calls `${baseUrl}/api/public/${path}?…`. Network failures surface as status 0 so tools can report them. */
export const httpApiClient =
  (baseUrl: string = DEFAULT_API_URL, fetchImpl: typeof fetch = fetch, timeoutMs = 20_000): ApiClient =>
  async (path, params) => {
    const url = new URL(`/api/public/${path}`, baseUrl);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    try {
      const res = await fetchImpl(url, {
        headers: { Accept: "application/json", "User-Agent": "kairos-mcp" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        // Non-JSON error page (proxy, timeout): keep the status, report a generic message.
      }
      return { status: res.status, body };
    } catch (err) {
      return {
        status: 0,
        body: { error: { code: "NETWORK", message: err instanceof Error ? err.message : String(err) } },
      };
    }
  };
