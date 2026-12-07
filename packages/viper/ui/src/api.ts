import type { ClusterStore, Issue, ReportMeta, TriageEntry, TriageStatus } from "./types";
import { HOSTED, API_BASE, getAuth, clearAuth } from "./mode";

/** Thrown when the hosted triage API rejects the token (missing/invalid/revoked). The
 *  App catches it and returns the user to the login screen. */
export class AuthError extends Error {
  constructor(msg = "not authenticated") {
    super(msg);
    this.name = "AuthError";
  }
}

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

/** Call the hosted triage Lambda with the per-user token attached. 401 → AuthError
 *  (and the stored token is cleared, so the App drops back to login). */
async function apiCall<T>(pathname: string, init: RequestInit = {}): Promise<T> {
  const auth = getAuth();
  if (!auth) throw new AuthError();
  const res = await fetch(`${API_BASE}${pathname}`, {
    ...init,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}`, ...(init.headers ?? {}) },
  });
  if (res.status === 401) {
    clearAuth();
    throw new AuthError("token invalid or revoked");
  }
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

// Static snapshot fetches (hosted mode). `no-cache` + the Amplify /data/* Cache-Control
// header keep the 15s poll honest against a fresh publish.
const staticJson = <T>(name: string) => j<T>(`/data/${name}`, { cache: "no-cache" });

/** Like staticJson but tolerates a not-yet-published snapshot: a 404 (no `viper publish`
 *  has landed on dev yet) yields the fallback so the board shows an empty state, not an
 *  error. Non-404 failures still throw. */
async function staticJsonOr<T>(name: string, fallback: T): Promise<T> {
  const res = await fetch(`/data/${name}`, { cache: "no-cache" });
  if (res.status === 404) return fallback;
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json() as Promise<T>;
}

/** Overlay live triage onto the static issue snapshot — mirrors the server's loadIssues
 *  merge so both modes render identically. Legacy `note` (if any) becomes a first comment. */
function applyTriage(issues: Issue[], triage: Record<string, TriageEntry>): Issue[] {
  return issues.map(iss => {
    const t = triage[iss.id];
    if (!t) return iss;
    const legacyNote = (t as { note?: string }).note;
    const comments =
      t.comments ?? (legacyNote ? [{ author: t.by ?? "unknown", text: legacyNote, at: t.at }] : undefined);
    return { ...iss, triage: t.status, triagePrLink: t.prLink, triageAt: t.at, triageBy: t.by, comments };
  });
}

let promptCache: Record<string, string> | null = null;

export const api = {
  issues: async (): Promise<Issue[]> => {
    if (!HOSTED) return j<{ issues: Issue[] }>("/api/issues").then(r => r.issues);
    const [snap, triage] = await Promise.all([
      staticJsonOr<{ issues: Issue[] }>("issues.json", { issues: [] }),
      apiCall<{ triage: Record<string, TriageEntry> }>("/triage").then(r => r.triage),
    ]);
    return applyTriage(snap.issues, triage);
  },

  reports: (): Promise<ReportMeta[]> =>
    HOSTED
      ? staticJsonOr<{ reports: ReportMeta[] }>("reports.json", { reports: [] }).then(r => r.reports)
      : j<{ reports: ReportMeta[] }>("/api/reports").then(r => r.reports),

  reportMarkdown: (id: string): Promise<string> =>
    HOSTED
      ? fetch(`/data/reports/${encodeURIComponent(id)}.md`, { cache: "no-cache" }).then(r => {
          if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
          return r.text();
        })
      : j<{ markdown: string }>(`/api/reports/${encodeURIComponent(id)}`).then(r => r.markdown),

  prompt: async (id: string): Promise<string> => {
    if (!HOSTED) return j<{ prompt: string }>(`/api/issues/${encodeURIComponent(id)}/prompt`).then(r => r.prompt);
    if (!promptCache) promptCache = (await staticJson<{ prompts: Record<string, string> }>("prompts.json")).prompts;
    const p = promptCache[id];
    if (p === undefined) throw new Error("prompt not found in snapshot");
    return p;
  },

  clusters: (): Promise<ClusterStore> =>
    HOSTED
      ? staticJsonOr<ClusterStore>("clusters.json", { at: "", model: "", clusters: [] })
      : j<ClusterStore>("/api/clusters"),

  /** Snapshot provenance for the "data as of …" header (hosted only). */
  manifest: (): Promise<{ publishedAt?: string; git?: string }> =>
    HOSTED ? staticJson<{ publishedAt?: string; git?: string }>("manifest.json").catch(() => ({})) : Promise.resolve({}),

  dedup: (): Promise<ClusterStore> => {
    if (HOSTED) throw new Error("re-cluster runs locally (viper dedup); it is disabled on the hosted board");
    return j<ClusterStore>("/api/dedup", { method: "POST" });
  },

  // Local mode keeps the historical `{status, note, prLink}` wire shape; hosted mode sends
  // the note as an attributed `comment` (author resolved server-side from the token).
  setTriage: (id: string, status: TriageStatus, note?: string, prLink?: string): Promise<unknown> => {
    if (!HOSTED) {
      return j(`/api/issues/${encodeURIComponent(id)}/triage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status, ...(note ? { note } : {}), ...(prLink ? { prLink } : {}) }),
      });
    }
    return apiCall(`/triage/${encodeURIComponent(id)}`, {
      method: "POST",
      body: JSON.stringify({ status, ...(note ? { comment: note } : {}), ...(prLink ? { prLink } : {}) }),
    });
  },

  /** Append a comment to an issue's thread (hosted only). */
  addComment: (id: string, text: string): Promise<unknown> =>
    apiCall(`/triage/${encodeURIComponent(id)}/comments`, { method: "POST", body: JSON.stringify({ text }) }),

  /** Exchange a token for a display name; establishes the session (hosted only). The token
   *  rides in the Authorization header, same as every other request. */
  login: (token: string): Promise<{ name: string }> =>
    fetch(`${API_BASE}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    }).then(async r => {
      if (r.status === 401) throw new AuthError("invalid token");
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      return r.json() as Promise<{ name: string }>;
    }),
};
