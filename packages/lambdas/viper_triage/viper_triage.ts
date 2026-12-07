/**
 * Viper triage API — the write path for the hosted triage board.
 *
 * A Lambda Function URL (payload v2) fronting the S3 triage store. Per-user tokens
 * authenticate every route except /login and supply the attribution name written onto
 * status changes and comments (clients never supply their own author). CORS is configured
 * on the Function URL itself (see deploy/deploy.sh), so this handler emits none.
 *
 *   POST /login                    { token }                 -> { name } | 401
 *   GET  /triage                   —                         -> { triage } | 401
 *   POST /triage/{id}              { status, comment?, prLink? } -> { ok, entry } | 400/401
 *   POST /triage/{id}/comments     { text }                  -> { ok, entry } | 400/401
 */

import { createTokenResolver, type TokenResolver } from "./src/auth";
import { TriageStore, ConflictError, type TriageEntry, type TriageMap } from "./src/store";
import {
  isValidStatus,
  isValidIssueId,
  safePrLink,
  cleanComment,
  MAX_BODY_BYTES,
  MAX_COMMENTS_PER_ISSUE,
} from "./src/validation";

interface FunctionUrlEvent {
  requestContext?: { http?: { method?: string } };
  rawPath?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
}

interface Result {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface Deps {
  resolver: TokenResolver;
  store: TriageStore;
  now: () => string;
  /** Browser origins allowed for CORS (the board's Amplify origin[s]). Empty = none. */
  allowedOrigins?: string[];
}

/** Raised inside a store mutation to signal a client error (mapped to 400). */
class BadRequest extends Error {}

function json(statusCode: number, body: unknown): Result {
  return { statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/**
 * CORS headers, reflecting the request Origin only if it is allowlisted. We own CORS in the
 * handler (rather than the Function URL config) because CloudFront/OAC sits in front — the
 * handler is the one place that reliably sees the browser Origin and controls the response.
 */
function corsFor(event: FunctionUrlEvent, allowed: string[]): Record<string, string> {
  const origin = header(event, "origin");
  if (!origin || !allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "content-type,authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function decodeBody(event: FunctionUrlEvent): string {
  if (!event.body) return "";
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
}

/** Case-insensitive header lookup — don't rely on a specific proxy's header casing for the
 *  auth token. Lambda URL events lowercase keys, but CloudFront in front makes belt-and-suspenders
 *  worthwhile so the token gate can never be skipped on a casing quirk. */
function header(event: FunctionUrlEvent, name: string): string | undefined {
  const h = event.headers ?? {};
  const lower = name.toLowerCase();
  for (const k of Object.keys(h)) if (k.toLowerCase() === lower) return h[k];
  return undefined;
}

/** Extract the bearer token from the Authorization header (`Bearer <token>`), else "". */
function bearerToken(event: FunctionUrlEvent): string {
  const raw = header(event, "authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : "";
}

/** decodeURIComponent that returns undefined on malformed percent-encoding instead of
 *  throwing URIError — a bad client id must be a 400, never an uncaught 500. */
function safeDecode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

/** Collapse a mutated entry: drop it entirely once it carries no state worth keeping. */
function pruneOrSet(map: TriageMap, id: string, entry: TriageEntry): TriageEntry | null {
  const empty = entry.status === "open" && !entry.prLink && !(entry.comments && entry.comments.length);
  if (empty) {
    delete map[id];
    return null;
  }
  map[id] = entry;
  return entry;
}

export async function handle(event: FunctionUrlEvent, deps: Deps): Promise<Result> {
  const cors = corsFor(event, deps.allowedOrigins ?? []);
  const r = await route(event, deps);
  return { ...r, headers: { ...r.headers, ...cors } };
}

async function route(event: FunctionUrlEvent, deps: Deps): Promise<Result> {
  const method = event.requestContext?.http?.method ?? "GET";
  const parts = (event.rawPath ?? "/").split("/").filter(Boolean);

  // CORS preflight — answered before auth so the browser can reach protected routes.
  if (method === "OPTIONS") return { statusCode: 204, headers: {}, body: "" };

  // Single, uniform auth gate: EVERY route below (including /login) requires a valid
  // `Authorization: Bearer <token>`. The resolved name is the attribution author. No data
  // is read and no mutation runs before this check.
  const author = await deps.resolver.resolve(bearerToken(event));
  if (!author) return json(401, { error: "invalid or missing token" });
  const raw = decodeBody(event);
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) return json(400, { error: "request body too large" });

  let body: Record<string, unknown> = {};
  if (raw) {
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return json(400, { error: "invalid JSON" });
    }
  }

  // POST /login — establishes the session by returning the token's display name.
  if (method === "POST" && parts.length === 1 && parts[0] === "login") {
    return json(200, { name: author });
  }

  // GET /triage
  if (method === "GET" && parts.length === 1 && parts[0] === "triage") {
    return json(200, { triage: await deps.store.getAll() });
  }

  // POST /triage/{id}  and  POST /triage/{id}/comments
  if (method === "POST" && parts[0] === "triage" && parts.length >= 2) {
    const id = safeDecode(parts[1]);
    if (id === undefined || !isValidIssueId(id)) return json(400, { error: "invalid issue id" });
    const at = deps.now();

    try {
      if (parts.length === 2) {
        // Status / prLink / optional attributed comment.
        if (!isValidStatus(body.status)) return json(400, { error: "invalid status" });
        const status = body.status;
        const comment = body.comment === undefined ? undefined : cleanComment(body.comment);
        if (body.comment !== undefined && comment === undefined) return json(400, { error: "invalid comment" });
        const prLink = safePrLink(body.prLink);

        const entry = await deps.store.transact(map => {
          const prev = map[id];
          const comments = prev?.comments ? [...prev.comments] : [];
          if (comment) {
            if (comments.length >= MAX_COMMENTS_PER_ISSUE) throw new BadRequest("comment limit reached");
            comments.push({ author, text: comment, at });
          }
          const next: TriageEntry = {
            status,
            at,
            by: author,
            ...(prLink ?? prev?.prLink ? { prLink: prLink ?? prev!.prLink } : {}),
            ...(comments.length ? { comments } : {}),
          };
          return pruneOrSet(map, id, next);
        });
        return json(200, { ok: true, entry });
      }

      if (parts.length === 3 && parts[2] === "comments") {
        const text = cleanComment(body.text);
        if (!text) return json(400, { error: "invalid comment" });
        const entry = await deps.store.transact(map => {
          const prev = map[id];
          const comments = prev?.comments ? [...prev.comments] : [];
          if (comments.length >= MAX_COMMENTS_PER_ISSUE) throw new BadRequest("comment limit reached");
          comments.push({ author, text, at });
          const next: TriageEntry = {
            status: prev?.status ?? "open",
            at,
            by: prev?.by ?? author,
            ...(prev?.prLink ? { prLink: prev.prLink } : {}),
            comments,
          };
          map[id] = next;
          return next;
        });
        return json(200, { ok: true, entry });
      }
    } catch (err) {
      if (err instanceof BadRequest) return json(400, { error: err.message });
      if (err instanceof ConflictError) return json(409, { error: "conflicting concurrent write, retry" });
      throw err;
    }
  }

  return json(404, { error: "not found" });
}

// --- Lambda entrypoint -------------------------------------------------------

function envDeps(): Deps {
  const secretName = process.env.SECRET_NAME;
  const bucket = process.env.TRIAGE_BUCKET;
  const key = process.env.TRIAGE_KEY;
  if (!secretName || !bucket || !key) throw new Error("SECRET_NAME, TRIAGE_BUCKET, TRIAGE_KEY must be set");
  return {
    resolver: createTokenResolver(secretName),
    store: new TriageStore(bucket, key),
    now: () => new Date().toISOString(),
    allowedOrigins: (process.env.ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean),
  };
}

let cached: Deps | null = null;

export async function lambdaHandler(event: FunctionUrlEvent): Promise<Result> {
  if (!cached) cached = envDeps();
  try {
    return await handle(event, cached);
  } catch (err) {
    // Never echo internals/input back to the caller.
    console.error("viper_triage error", err);
    return json(500, { error: "internal error" });
  }
}
