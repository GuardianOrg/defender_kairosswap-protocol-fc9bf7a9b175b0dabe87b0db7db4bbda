import { KAIROS_ENDPOINTS } from "../chains";
import {
  getAllSwaps,
  getLiquidations,
  getLpEvents,
  getMarketDailyMetrics,
  getSwap,
  getSwaps,
  getTokenPrices,
  getWrappedPositions,
} from "./queries";
import { IndexerError } from "./types";
import type { IndexerQueryOptions, IndexerTransport } from "./types";

export interface IndexerClientConfig {
  /** GraphQL endpoint. Defaults to the production indexer (`KAIROS_ENDPOINTS.production.indexer`). */
  url?: string;
  /** Fetch implementation. Defaults to `globalThis.fetch` (Node 18+, browsers). */
  fetch?: typeof globalThis.fetch;
  /** Per-request timeout in ms. Default 15 000. */
  timeoutMs?: number;
}

type Bind<F> = F extends (transport: IndexerTransport, ...args: infer A) => infer R ? (...args: A) => R : never;

/** Transport plus every indexer query bound to it. Each method is also exported standalone from `./queries`. */
export interface IndexerClient extends IndexerTransport {
  getSwaps: Bind<typeof getSwaps>;
  getAllSwaps: Bind<typeof getAllSwaps>;
  getSwap: Bind<typeof getSwap>;
  getLpEvents: Bind<typeof getLpEvents>;
  getLiquidations: Bind<typeof getLiquidations>;
  getMarketDailyMetrics: Bind<typeof getMarketDailyMetrics>;
  getTokenPrices: Bind<typeof getTokenPrices>;
  getWrappedPositions: Bind<typeof getWrappedPositions>;
}

export const DEFAULT_INDEXER_TIMEOUT_MS = 15_000;

/**
 * Client for the Kairos indexer's GraphQL API. Every failure surfaces as an `IndexerError`
 * whose `kind` says what went wrong: unlike a bare fetch, non-2xx responses and GraphQL
 * `errors` are never returned as data.
 */
export function createIndexerClient(config: IndexerClientConfig = {}): IndexerClient {
  const url = config.url ?? KAIROS_ENDPOINTS.production.indexer;
  const timeoutMs = config.timeoutMs ?? DEFAULT_INDEXER_TIMEOUT_MS;
  if (!(timeoutMs > 0)) throw new TypeError(`timeoutMs must be positive, got ${timeoutMs}`);
  // Resolved per call (not captured) so a polyfill installed later is picked up; called unbound,
  // never as a method of another object, to avoid "Illegal invocation" in browsers.
  const doFetch: typeof globalThis.fetch = config.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function query<T>(query: string, variables?: Record<string, unknown>, options?: IndexerQueryOptions): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const userSignal = options?.signal;
    const onUserAbort = () => controller.abort();
    if (userSignal?.aborted) controller.abort();
    else userSignal?.addEventListener("abort", onUserAbort, { once: true });

    const failure = (cause: unknown): IndexerError =>
      timedOut
        ? new IndexerError(`Indexer request timed out after ${timeoutMs}ms`, { kind: "timeout", cause })
        : userSignal?.aborted
          ? new IndexerError("Indexer request aborted", { kind: "aborted", cause })
          : new IndexerError(`Indexer request failed: ${cause instanceof Error ? cause.message : String(cause)}`, {
              kind: "network",
              cause,
            });

    try {
      let res: Response;
      let text: string;
      try {
        res = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(variables ? { query, variables } : { query }),
          signal: controller.signal,
        });
        text = await res.text();
      } catch (e) {
        throw failure(e);
      }

      let json: { data?: unknown; errors?: { message?: unknown }[] } | undefined;
      try {
        json = JSON.parse(text) as typeof json;
      } catch {
        json = undefined;
      }

      // GraphQL errors win over the status: validation errors may arrive as 200 or 400.
      const errors = Array.isArray(json?.errors) ? json.errors.map(e => String(e?.message ?? "Unknown GraphQL error")) : [];
      if (errors.length > 0) {
        throw new IndexerError(errors[0] as string, { kind: "graphql", status: res.status, graphqlErrors: errors });
      }
      if (!res.ok) {
        throw new IndexerError(`Indexer HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}: ${text.slice(0, 200)}`, {
          kind: "http",
          status: res.status,
        });
      }
      if (json === undefined || json === null || json.data === undefined || json.data === null) {
        throw new IndexerError(`Indexer returned no data: ${text.slice(0, 200)}`, {
          kind: "invalid-response",
          status: res.status,
        });
      }
      return json.data as T;
    } finally {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    }
  }

  const transport: IndexerTransport = { url, query };
  return {
    url,
    query,
    getSwaps: params => getSwaps(transport, params),
    getAllSwaps: params => getAllSwaps(transport, params),
    getSwap: params => getSwap(transport, params),
    getLpEvents: params => getLpEvents(transport, params),
    getLiquidations: params => getLiquidations(transport, params),
    getMarketDailyMetrics: params => getMarketDailyMetrics(transport, params),
    getTokenPrices: params => getTokenPrices(transport, params),
    getWrappedPositions: params => getWrappedPositions(transport, params),
  };
}
