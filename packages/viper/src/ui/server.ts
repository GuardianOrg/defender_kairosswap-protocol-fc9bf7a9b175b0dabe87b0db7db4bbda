/**
 * Triage UI server.
 *
 * A dependency-free Node http server that serves the built Preact SPA (`ui/dist`) and a
 * small JSON API over the `.viper` review artifacts. Read-mostly; the only writes are
 * triage-status updates to `triage.json`. Binds to localhost only — this is a local
 * operator tool, not a network service.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { ViperConfig } from "../config";
import { log } from "../logger";
import { loadIssues, loadReports, readReportMarkdown, composeAgentPrompt } from "./data";
import { loadTriage, setTriage, type TriageStatus } from "./triage";
import { loadClusters, type ClusterStore } from "./cluster";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const VALID_STATUS: TriageStatus[] = ["open", "resolved", "accepted"];

/**
 * CSRF / cross-origin guard. The server binds to localhost, but a page on any website the
 * operator visits can still fire cross-site requests at it — triggering triage writes,
 * paid clustering runs, or (via DNS rebinding) reads of unpublished findings. A browser
 * always sends `Origin` on a cross-origin request, so allow only loopback origins.
 *
 * `allowMissing` controls the no-Origin case: browsers omit `Origin` on same-origin GETs,
 * so read endpoints pass it `true`. State-changing routes pass `false` — a missing Origin
 * is no longer blanket-allowed there, closing the gap where a rebound same-origin page
 * (whose write would carry no cross-origin `Origin`) could still mutate state.
 */
export function sameOriginOk(origin: string | undefined, allowMissing = true): boolean {
  if (!origin) return allowMissing;
  try {
    const h = new URL(origin).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  } catch {
    return false;
  }
}

/**
 * DNS-rebinding guard — the primary defense for the loopback-bound server. A remote page
 * the operator visits can rebind its own domain's DNS to 127.0.0.1 and then same-origin
 * `fetch` the sensitive GET endpoints (unpublished findings, ToB reports, executed PoCs).
 * The browser still sends the *original* domain in the `Host` header, so accept only
 * genuine loopback hosts — optionally carrying the server's own listen port. A missing
 * Host, a foreign hostname, or a mismatched port is a rebinding attempt and is refused.
 * Exported for test.
 */
export function hostAllowed(host: string | undefined, port: number): boolean {
  if (!host) return false;
  const h = host.trim().toLowerCase();
  let hostname: string;
  let portStr: string | undefined;
  if (h.startsWith("[")) {
    // Bracketed IPv6, e.g. "[::1]" or "[::1]:4310".
    const end = h.indexOf("]");
    if (end === -1) return false;
    hostname = h.slice(1, end);
    const rest = h.slice(end + 1);
    if (rest === "") portStr = undefined;
    else if (rest.startsWith(":")) portStr = rest.slice(1);
    else return false;
  } else {
    const idx = h.indexOf(":");
    if (idx === -1) hostname = h;
    else {
      hostname = h.slice(0, idx);
      portStr = h.slice(idx + 1);
    }
  }
  if (hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1") return false;
  if (portStr !== undefined && portStr !== String(port)) return false;
  return true;
}

/**
 * Accept a PR link only if it is an http(s) URL. The UI renders it as `<a href>`, so an
 * unvalidated value like `javascript:alert(1)` would be stored-XSS on click — the
 * client's URL sniff isn't enough (a direct POST bypasses it). Allowlist the scheme
 * server-side; anything else is dropped. Exported for test.
 */
export function safePrLink(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().slice(0, 500);
  return /^https?:\/\//i.test(s) ? s : undefined;
}

function sendJson(res: http.ServerResponse, code: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(s) });
  res.end(s);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > 256 * 1024) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/**
 * Resolve `rel` under `root`, returning the absolute path only if it stays inside the
 * root. resolve() collapses any `..`; the boundary check uses `root + sep` (not a bare
 * prefix, which would let `../dist-secret/...` escape while still starting with `root`).
 * Returns null on any escape. Pure + exported for test.
 */
export function resolveWithinRoot(root: string, rel: string): string | null {
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  return full === base || full.startsWith(base + path.sep) ? full : null;
}

/** Serve a file from distDir, blocking path traversal; SPA-fallback to index.html. */
function serveStatic(distDir: string, urlPath: string, res: http.ServerResponse): void {
  const root = path.resolve(distDir);
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const full = resolveWithinRoot(root, rel);
  if (full === null) {
    res.writeHead(403).end("forbidden");
    return;
  }
  fs.readFile(full, (err, buf) => {
    if (err) {
      // SPA fallback: any unknown non-asset route returns index.html.
      const index = path.join(distDir, "index.html");
      fs.readFile(index, (e2, html) => {
        if (e2) {
          res.writeHead(404, { "Content-Type": "text/plain" }).end(
            "Triage UI not built. Run `pnpm ui:build` (or `pnpm ui`) first.",
          );
        } else {
          res.writeHead(200, { "Content-Type": MIME[".html"] }).end(html);
        }
      });
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] ?? "application/octet-stream" }).end(buf);
  });
}

export interface UiServerOptions {
  config: ViperConfig;
  port?: number;
  /** Path to the built SPA (defaults to <pkgRoot>/ui/dist). */
  distDir?: string;
  /** Runs the LLM root-cause clustering pass and persists clusters.json. Injected by
   *  the CLI so the server doesn't pull in the gateway stack; absent → dedup disabled. */
  runDedup?: () => Promise<ClusterStore>;
}

export function createUiServer(opts: UiServerOptions): http.Server {
  const { config } = opts;
  const distDir = opts.distDir ?? path.resolve(__dirname, "..", "..", "ui", "dist");
  // Derived from the same config startUiServer binds with — the only port a genuine
  // loopback client can reach us on.
  const port = resolveUiPort(opts.port);

  return http.createServer(async (req, res) => {
    try {
      // DNS-rebinding defense: refuse anything whose Host isn't a genuine loopback value
      // BEFORE dispatching. A rebound remote page carries its own domain in Host, so this
      // is what actually stops it reading the sensitive GET endpoints.
      if (!hostAllowed(req.headers.host, port)) {
        res.writeHead(403, { "Content-Type": "text/plain" }).end("forbidden");
        return;
      }

      const url = new URL(req.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean);

      if (parts[0] === "api") {
        // Cross-origin guard for every API route — reads included, so a foreign Origin
        // can't exfiltrate findings, and writes (triage, paid dedup) can't be forged.
        // GETs tolerate a missing Origin (same-origin fetches omit it); writes do not.
        const isWrite = req.method !== "GET";
        if (!sameOriginOk(req.headers.origin, !isWrite)) {
          return sendJson(res, 403, { error: "cross-origin request refused" });
        }
        // GET /api/issues
        if (req.method === "GET" && parts[1] === "issues" && parts.length === 2) {
          return sendJson(res, 200, { issues: loadIssues(config.dataDir, loadTriage(config.dataDir)) });
        }
        // GET /api/issues/:id/prompt
        if (req.method === "GET" && parts[1] === "issues" && parts[3] === "prompt") {
          const issue = loadIssues(config.dataDir, loadTriage(config.dataDir)).find(i => i.id === parts[2]);
          if (!issue) return sendJson(res, 404, { error: "issue not found" });
          return sendJson(res, 200, { prompt: composeAgentPrompt(issue) });
        }
        // POST /api/issues/:id/triage  { status, note?, prLink? }
        if (req.method === "POST" && parts[1] === "issues" && parts[3] === "triage") {
          const body = JSON.parse((await readBody(req)) || "{}") as { status?: string; note?: string; prLink?: string };
          if (!body.status || !VALID_STATUS.includes(body.status as TriageStatus)) {
            return sendJson(res, 400, { error: `status must be one of ${VALID_STATUS.join(", ")}` });
          }
          const prLink = safePrLink(body.prLink);
          const at = new Date().toISOString();
          setTriage(config.dataDir, decodeURIComponent(parts[2] ?? ""), body.status as TriageStatus, at, body.note, prLink);
          return sendJson(res, 200, { ok: true, at });
        }
        // GET /api/reports
        if (req.method === "GET" && parts[1] === "reports" && parts.length === 2) {
          return sendJson(res, 200, { reports: loadReports(config.dataDir) });
        }
        // GET /api/reports/:id
        if (req.method === "GET" && parts[1] === "reports" && parts.length === 3) {
          const md = readReportMarkdown(config.dataDir, decodeURIComponent(parts[2] ?? ""));
          if (md === undefined) return sendJson(res, 404, { error: "report not found" });
          return sendJson(res, 200, { markdown: md });
        }
        // GET /api/clusters — the persisted root-cause grouping (empty until dedup runs).
        if (req.method === "GET" && parts[1] === "clusters" && parts.length === 2) {
          return sendJson(res, 200, loadClusters(config.dataDir) ?? { at: "", model: "", clusters: [] });
        }
        // POST /api/dedup — run the LLM clustering pass now (the board's re-cluster button).
        if (req.method === "POST" && parts[1] === "dedup" && parts.length === 2) {
          if (!opts.runDedup) return sendJson(res, 501, { error: "clustering not available in this server instance" });
          const store = await opts.runDedup();
          return sendJson(res, 200, store);
        }
        return sendJson(res, 404, { error: "unknown endpoint" });
      }

      // Static SPA (GET only).
      if (req.method !== "GET") {
        res.writeHead(405).end("method not allowed");
        return;
      }
      serveStatic(distDir, url.pathname, res);
    } catch (err) {
      log.error("ui server error", { error: String(err) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    }
  });
}

/** Resolve the UI listen port from explicit option, env, then the built-in default. */
function resolveUiPort(port?: number): number {
  return port ?? Number(process.env.VIPER_UI_PORT ?? 4310);
}

export async function startUiServer(opts: UiServerOptions): Promise<{ port: number; close: () => void }> {
  const port = resolveUiPort(opts.port);
  const server = createUiServer(opts);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { port, close: () => server.close() };
}
