import { useEffect, useMemo, useState, useCallback, useRef } from "preact/hooks";
import { api, AuthError } from "./api";
import { renderMarkdown } from "./markdown";
import { formatModels } from "./format";
import { ProbeDroid } from "./icons";
import { HOSTED, getAuth, setAuth, clearAuth } from "./mode";
import { SEVERITIES, type Cluster, type Issue, type ReportMeta, type TriageStatus } from "./types";

const PAGE = 15;
const REFRESH_MS = 15000;

/** Hosted mode gates the board behind a per-user token login; local mode renders it
 *  directly. Keeping the gate here means the board component itself is mode-agnostic. */
export function App() {
  const [auth, setAuthState] = useState(() => getAuth());

  if (HOSTED && !auth) {
    return (
      <LoginView
        onLogin={(token, name) => {
          setAuth(token, name);
          setAuthState({ token, name });
        }}
      />
    );
  }

  return (
    <Board
      authName={auth?.name}
      onLoggedOut={() => {
        clearAuth();
        setAuthState(null);
      }}
    />
  );
}

function LoginView({ onLogin }: { onLogin: (token: string, name: string) => void }) {
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = useCallback(async () => {
    const t = token.trim();
    if (!t) return;
    setBusy(true);
    setErr("");
    try {
      const { name } = await api.login(t);
      onLogin(t, name);
    } catch (e) {
      setErr(e instanceof AuthError ? "Invalid token." : `Login failed: ${e}`);
      setBusy(false);
    }
  }, [token, onLogin]);

  return (
    <div class="login-wrap">
      <div class="login-box">
        <div class="brand">
          <ProbeDroid class="brand-icon" size={24} /> VIPER <span class="dim">TRIAGE</span>
        </div>
        <p class="login-hint">Enter your access token to continue.</p>
        <input
          class="login-token"
          type="password"
          autofocus
          placeholder="access token"
          value={token}
          onInput={e => setToken((e.target as HTMLInputElement).value)}
          onKeyDown={e => e.key === "Enter" && submit()}
        />
        {err && <div class="login-err">{err}</div>}
        <button class="act login-btn" onClick={submit} disabled={busy}>
          {busy ? "signing in…" : "sign in"}
        </button>
      </div>
    </div>
  );
}

function Board({ authName, onLoggedOut }: { authName?: string; onLoggedOut: () => void }) {
  const [tab, setTab] = useState<"issues" | "reports">("issues");
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [reports, setReports] = useState<ReportMeta[] | null>(null);
  const [openReportId, setOpenReportId] = useState<string | null>(null);
  const [clusters, setClusters] = useState<Cluster[] | null>(null);
  const [regrouping, setRegrouping] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number>(0);
  const [publishedAt, setPublishedAt] = useState<string>("");
  const [toast, setToast] = useState("");
  const [error, setError] = useState("");
  // resolve/accept open a modal to capture an explanation + optional PR link.
  // Kept separate from `issues` so the 15s auto-refresh never closes an open modal.
  const [modal, setModal] = useState<{ issue: Issue; status: Exclude<TriageStatus, "open"> } | null>(null);

  const flash = useCallback((m: string) => {
    setToast(m);
    setTimeout(() => setToast(""), 2200);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [iss, reps, cl] = await Promise.all([api.issues(), api.reports(), api.clusters().catch(() => null)]);
      setIssues(iss);
      setReports(reps);
      if (cl) setClusters(cl.clusters);
      setUpdatedAt(Date.now());
      setError("");
    } catch (e) {
      if (e instanceof AuthError) return onLoggedOut();
      setError(String(e));
    }
  }, [onLoggedOut]);

  // Snapshot provenance (hosted): the "data as of" timestamp comes from the publish, not
  // the poll — findings only change when someone runs `viper publish` + merges to dev.
  useEffect(() => {
    if (HOSTED) api.manifest().then(m => m.publishedAt && setPublishedAt(m.publishedAt));
  }, []);

  const regroup = useCallback(async () => {
    setRegrouping(true);
    flash("clustering by root cause — this runs a model call…");
    try {
      const store = await api.dedup();
      setClusters(store.clusters);
      flash(`grouped into ${store.clusters.length} root causes`);
    } catch (e) {
      flash(`re-cluster failed: ${e}`);
    } finally {
      setRegrouping(false);
    }
  }, [flash]);

  // Initial load + live auto-refresh so a fresh scan shows up without a reload.
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  // Persist a triage decision with an optional explanation + PR link (optimistic).
  const commitTriage = useCallback(
    async (id: string, status: TriageStatus, note?: string, prLink?: string) => {
      const cleared = status === "open";
      setIssues(prev =>
        prev?.map(i =>
          i.id === id
            ? { ...i, triage: status, triageNote: cleared ? undefined : note, triagePrLink: cleared ? undefined : prLink }
            : i,
        ) ?? prev,
      );
      try {
        await api.setTriage(id, status, note, prLink);
        if (HOSTED) refresh(); // pull back the server-attributed comment/author
      } catch (e) {
        if (e instanceof AuthError) return onLoggedOut();
        flash(`Failed to save: ${e}`);
        refresh();
      }
    },
    [flash, refresh, onLoggedOut],
  );

  // Append a comment to an issue's thread (hosted only); refresh to show it attributed.
  const addComment = useCallback(
    async (id: string, text: string) => {
      const t = text.trim();
      if (!t) return;
      try {
        await api.addComment(id, t);
        refresh();
      } catch (e) {
        if (e instanceof AuthError) return onLoggedOut();
        flash(`Failed to comment: ${e}`);
      }
    },
    [flash, refresh, onLoggedOut],
  );

  // resolve/accept prompt for context via a modal; reopen just clears the triage.
  const onTriage = useCallback(
    (issue: Issue, status: TriageStatus) => {
      if (status === "open") {
        commitTriage(issue.id, "open");
        return;
      }
      setModal({ issue, status });
    },
    [commitTriage],
  );

  const submitModal = useCallback(
    (note: string, prLink: string) => {
      if (!modal) return;
      commitTriage(modal.issue.id, modal.status, note.trim() || undefined, prLink.trim() || undefined);
      setModal(null);
    },
    [modal, commitTriage],
  );

  const onCopy = useCallback(
    async (issue: Issue) => {
      try {
        const prompt = await api.prompt(issue.id);
        await navigator.clipboard.writeText(prompt);
        flash(`${issue.ref} — agent prompt copied`);
      } catch (e) {
        if (e instanceof AuthError) return onLoggedOut();
        flash(`Copy failed: ${e}`);
      }
    },
    [flash, onLoggedOut],
  );

  const openReport = useCallback((id: string) => {
    setOpenReportId(id);
    setTab("reports");
  }, []);

  return (
    <div class="wrap">
      <header class="topbar">
        <div class="brand">
          <ProbeDroid class="brand-icon" size={24} /> VIPER <span class="dim">TRIAGE</span>
        </div>
        <div class="topright">
          {HOSTED && publishedAt && (
            <span class="published" title="Findings update when someone runs `viper publish` and merges to dev">
              data as of {new Date(publishedAt).toLocaleString()}
            </span>
          )}
          <span class="live" title={`auto-refreshes every ${REFRESH_MS / 1000}s`}>
            ● live{updatedAt ? ` · ${new Date(updatedAt).toLocaleTimeString()}` : ""}
          </span>
          <button class="refresh" onClick={refresh} title="Refresh now">
            ↻
          </button>
          {HOSTED && authName && (
            <span class="whoami">
              {authName}
              <button class="logout" onClick={onLoggedOut} title="Sign out">
                ⎋
              </button>
            </span>
          )}
          <nav class="tabs">
            <button class={tab === "issues" ? "on" : ""} onClick={() => setTab("issues")}>
              Issues{issues ? ` (${issues.filter(i => i.triage === "open").length})` : ""}
            </button>
            <button class={tab === "reports" ? "on" : ""} onClick={() => setTab("reports")}>
              Reports{reports ? ` (${reports.length})` : ""}
            </button>
          </nav>
        </div>
      </header>

      {error && <div class="error">Failed to load: {error}</div>}
      {tab === "issues" && (issues ? <IssuesView issues={issues} clusters={clusters} onRegroup={regroup} regrouping={regrouping} onTriage={onTriage} onCopy={onCopy} onAddComment={addComment} onOpenReport={openReport} /> : <Loading />)}
      {tab === "reports" && (reports ? <ReportsView reports={reports} initialId={openReportId} onConsumeInitial={() => setOpenReportId(null)} /> : <Loading />)}

      {modal && <TriageModal issue={modal.issue} status={modal.status} onSave={submitModal} onCancel={() => setModal(null)} />}

      {toast && <div class="toast">{toast}</div>}
    </div>
  );
}

/** Loose URL sniff — good enough to decide whether to persist a PR link. */
function looksLikeUrl(s: string): boolean {
  const t = s.trim();
  return /^https?:\/\/\S+\.\S+/.test(t);
}

function TriageModal({
  issue,
  status,
  onSave,
  onCancel,
}: {
  issue: Issue;
  status: Exclude<TriageStatus, "open">;
  onSave: (note: string, prLink: string) => void;
  onCancel: () => void;
}) {
  const [note, setNote] = useState("");
  const [prLink, setPrLink] = useState("");
  const verb = status === "resolved" ? "resolving" : "accepting";
  const badPr = prLink.trim().length > 0 && !looksLikeUrl(prLink);

  const save = () => {
    // Loose validation: only persist the PR link if it looks like a URL, else drop it.
    onSave(note, looksLikeUrl(prLink) ? prLink : "");
  };

  return (
    <div class="modal-overlay" onClick={onCancel}>
      <div class="modal" onClick={e => e.stopPropagation()}>
        <div class="modal-head">
          <span class={`status ${status}`}>{status}</span>
          <span class="modal-title">{issue.ref} · {issue.title}</span>
        </div>
        <label class="modal-label" for="triage-note">
          Why are you {verb} this?
        </label>
        <textarea
          id="triage-note"
          class="modal-note"
          rows={4}
          autofocus
          placeholder="Explain the decision — what makes this a non-issue, or how it was fixed."
          value={note}
          onInput={e => setNote((e.target as HTMLTextAreaElement).value)}
        />
        <label class="modal-label" for="triage-pr">
          PR link <span class="dim">(optional)</span>
        </label>
        <input
          id="triage-pr"
          class={`modal-pr ${badPr ? "bad" : ""}`}
          type="text"
          placeholder="https://github.com/.../pull/123 (optional)"
          value={prLink}
          onInput={e => setPrLink((e.target as HTMLInputElement).value)}
        />
        {badPr && <div class="modal-hint">Doesn't look like a URL — it won't be saved.</div>}
        <div class="modal-actions">
          <button class="act cancel" onClick={onCancel}>
            cancel
          </button>
          <div class="spacer" />
          <button class={`act ${status}`} onClick={save}>
            save
          </button>
        </div>
      </div>
    </div>
  );
}

function Loading() {
  return <div class="loading">loading…</div>;
}

function IssuesView({
  issues,
  clusters,
  onRegroup,
  regrouping,
  onTriage,
  onCopy,
  onAddComment,
  onOpenReport,
}: {
  issues: Issue[];
  clusters: Cluster[] | null;
  onRegroup: () => void;
  regrouping: boolean;
  onTriage: (issue: Issue, s: TriageStatus) => void;
  onCopy: (i: Issue) => void;
  onAddComment: (id: string, text: string) => void;
  onOpenReport: (id: string) => void;
}) {
  const [showClosed, setShowClosed] = useState(false); // default: hide resolved + accepted
  const [sev, setSev] = useState<string>("all");
  const [kind, setKind] = useState<string>("all");
  const [model, setModel] = useState<string>("all");
  const [q, setQ] = useState("");
  const [page, setPage] = useState(0);
  const hasClusters = !!clusters && clusters.some(c => c.memberIds.length > 1);
  const [grouped, setGrouped] = useState(false);

  // Distinct models across all issues (an issue can be caught by several), for the
  // model filter dropdown. e.g. ["claude-code-opus", "kimi3"].
  const models = useMemo(
    () => [...new Set(issues.flatMap(i => i.models))].filter(Boolean).sort(),
    [issues],
  );

  // If the dataset changes (e.g. a refresh into data with fewer models) and the
  // selected model is no longer present, clear the filter — otherwise a stale
  // selection keeps filtering to zero issues while the dropdown is hidden
  // (rendered only when models.length > 1), leaving no control to reset it.
  useEffect(() => {
    if (model !== "all" && !models.includes(model)) setModel("all");
  }, [models, model]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return issues.filter(i => {
      if (!showClosed && i.triage !== "open") return false;
      if (sev !== "all" && i.severity !== sev) return false;
      if (kind !== "all" && i.kind !== kind) return false;
      if (model !== "all" && !i.models.includes(model)) return false;
      if (needle && !(`${i.ref} ${i.title} ${i.class} ${i.target}`.toLowerCase().includes(needle))) return false;
      return true;
    });
  }, [issues, showClosed, sev, kind, model, q]);

  useEffect(() => setPage(0), [showClosed, sev, kind, model, q]);

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const safePage = Math.min(page, pages - 1);
  const pageItems = filtered.slice(safePage * PAGE, safePage * PAGE + PAGE);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const i of issues) if (i.triage === "open") c[i.severity] = (c[i.severity] ?? 0) + 1;
    return c;
  }, [issues]);

  return (
    <div class="view">
      <div class="sevbar">
        {SEVERITIES.map(s => (
          <span class={`chip sev-${s}`} title={`${counts[s] ?? 0} open`}>
            {s.slice(0, 4).toUpperCase()} <b>{counts[s] ?? 0}</b>
          </span>
        ))}
      </div>

      <div class="filters">
        <input class="search" placeholder="search ref / title / class / target…" value={q} onInput={e => setQ((e.target as HTMLInputElement).value)} />
        <select value={sev} onChange={e => setSev((e.target as HTMLSelectElement).value)}>
          <option value="all">all severities</option>
          {SEVERITIES.map(s => (
            <option value={s}>{s}</option>
          ))}
        </select>
        <select value={kind} onChange={e => setKind((e.target as HTMLSelectElement).value)}>
          <option value="all">proven + leads</option>
          <option value="validated">validated only</option>
          <option value="lead">leads only</option>
        </select>
        {models.length > 1 && (
          <select value={model} onChange={e => setModel((e.target as HTMLSelectElement).value)}>
            <option value="all">all models</option>
            {models.map(m => (
              <option value={m}>{m}</option>
            ))}
          </select>
        )}
        <label class="toggle">
          <input type="checkbox" checked={showClosed} onChange={e => setShowClosed((e.target as HTMLInputElement).checked)} />
          show resolved / accepted
        </label>
        <label class="toggle" title={hasClusters ? "Group issues by shared root cause" : "Run 're-cluster' first"}>
          <input type="checkbox" checked={grouped && hasClusters} disabled={!hasClusters} onChange={e => setGrouped((e.target as HTMLInputElement).checked)} />
          group by root cause
        </label>
        {!HOSTED && (
          <button class="act recluster" onClick={onRegroup} disabled={regrouping} title="Cluster findings by root cause (runs a model call)">
            {regrouping ? "clustering…" : "⟳ re-cluster"}
          </button>
        )}
        <span class="count">{filtered.length} shown</span>
      </div>

      {grouped && hasClusters ? (
        <ClusteredCards clusters={clusters!} filtered={filtered} onTriage={onTriage} onCopy={onCopy} onAddComment={onAddComment} onOpenReport={onOpenReport} />
      ) : (
        <div class="cards">
          {pageItems.length === 0 && <div class="empty">No issues match — nice, or widen the filter.</div>}
          {pageItems.map(i => (
            <IssueCard key={i.id} issue={i} onTriage={onTriage} onCopy={onCopy} onAddComment={onAddComment} onOpenReport={onOpenReport} />
          ))}
        </div>
      )}

      {!grouped && pages > 1 && (
        <div class="pager">
          <button disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>
            ‹ prev
          </button>
          <span>
            page {safePage + 1} / {pages}
          </span>
          <button disabled={safePage >= pages - 1} onClick={() => setPage(safePage + 1)}>
            next ›
          </button>
        </div>
      )}
    </div>
  );
}

function ClusteredCards({
  clusters,
  filtered,
  onTriage,
  onCopy,
  onAddComment,
  onOpenReport,
}: {
  clusters: Cluster[];
  filtered: Issue[];
  onTriage: (issue: Issue, s: TriageStatus) => void;
  onCopy: (i: Issue) => void;
  onAddComment: (id: string, text: string) => void;
  onOpenReport: (id: string) => void;
}) {
  const byId = useMemo(() => new Map(filtered.map(i => [i.id, i])), [filtered]);
  // A cluster shows only if it has ≥1 member surviving the current filters.
  const groups = clusters
    .map(c => ({ cluster: c, members: c.memberIds.map(id => byId.get(id)).filter((x): x is Issue => !!x) }))
    .filter(g => g.members.length > 0);
  if (groups.length === 0) return <div class="empty">No issues match — nice, or widen the filter.</div>;
  return (
    <div class="cards">
      {groups.map(g => (
        <ClusterCard key={g.cluster.id} cluster={g.cluster} members={g.members} onTriage={onTriage} onCopy={onCopy} onAddComment={onAddComment} onOpenReport={onOpenReport} />
      ))}
    </div>
  );
}

function ClusterCard({
  cluster,
  members,
  onTriage,
  onCopy,
  onAddComment,
  onOpenReport,
}: {
  cluster: Cluster;
  members: Issue[];
  onTriage: (issue: Issue, s: TriageStatus) => void;
  onCopy: (i: Issue) => void;
  onAddComment: (id: string, text: string) => void;
  onOpenReport: (id: string) => void;
}) {
  const [open, setOpen] = useState(members.length <= 1);
  if (members.length <= 1) {
    // Singleton cluster — just render the issue card directly.
    return <IssueCard issue={members[0]} onTriage={onTriage} onCopy={onCopy} onAddComment={onAddComment} onOpenReport={onOpenReport} />;
  }
  const openCount = members.filter(m => m.triage === "open").length;
  return (
    <div class={`cluster sev-border-${cluster.severity}`}>
      <div class="cluster-head" onClick={() => setOpen(o => !o)}>
        <span class={`ref sev-${cluster.severity}`}>{cluster.severity.slice(0, 1).toUpperCase()}·{members.length}</span>
        <span class="cluster-title">{cluster.canonicalTitle}</span>
        <span class="cluster-count">{members.length} findings{openCount < members.length ? ` · ${openCount} open` : ""}</span>
        <span class="cluster-toggle">{open ? "▾" : "▸"}</span>
      </div>
      {cluster.rationale && <div class="cluster-rationale">{cluster.rationale}</div>}
      {open && (
        <div class="cluster-members">
          {members.map(m => (
            <IssueCard key={m.id} issue={m} onTriage={onTriage} onCopy={onCopy} onAddComment={onAddComment} onOpenReport={onOpenReport} />
          ))}
        </div>
      )}
    </div>
  );
}

function IssueCard({
  issue,
  onTriage,
  onCopy,
  onAddComment,
  onOpenReport,
}: {
  issue: Issue;
  onTriage: (issue: Issue, s: TriageStatus) => void;
  onCopy: (i: Issue) => void;
  onAddComment: (id: string, text: string) => void;
  onOpenReport: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const thin = !issue.description && !(issue.detail && issue.detail.trim());
  const commentCount = issue.comments?.length ?? 0;
  return (
    <div class={`card sev-border-${issue.severity} ${issue.triage !== "open" ? "closed" : ""}`}>
      <div class="card-head" onClick={() => setOpen(o => !o)}>
        <span class={`ref sev-${issue.severity}`}>{issue.ref}</span>
        <span class={`kind ${issue.kind}`}>{issue.kind === "validated" ? "✓ proven" : "○ lead"}</span>
        <span class="title">{issue.title}</span>
        <span class="cls">{issue.class}</span>
        {issue.triage !== "open" && <span class={`status ${issue.triage}`}>{issue.triage}</span>}
        {(commentCount > 0 || issue.triageNote) && (
          <span class="has-note" title="has discussion — expand to read">
            💬{commentCount > 0 ? ` ${commentCount}` : ""}
          </span>
        )}
        {issue.triage !== "open" && issue.triagePrLink && (
          <a
            class="pr-chip"
            href={issue.triagePrLink}
            target="_blank"
            rel="noopener noreferrer"
            onClick={e => e.stopPropagation()}
            title={issue.triagePrLink}
          >
            🔗 PR
          </a>
        )}
      </div>
      {open && (
        <div class="card-body">
          {issue.triage !== "open" && (
            <div class="resolution">
              <div class="resolution-head">
                Resolution: <span class={`status ${issue.triage}`}>{issue.triage}</span>
              </div>
              {issue.triageNote ? (
                <p class="resolution-note">{issue.triageNote}</p>
              ) : (
                <p class="resolution-note dim">No explanation was recorded.</p>
              )}
              {issue.triagePrLink && (
                <a class="resolution-pr" href={issue.triagePrLink} target="_blank" rel="noopener noreferrer">
                  🔗 {issue.triagePrLink}
                </a>
              )}
              {issue.triageBy && <div class="resolution-by dim">— {issue.triageBy}</div>}
            </div>
          )}
          {HOSTED && <CommentThread issue={issue} onAddComment={onAddComment} />}
          <div class="meta">
            <span>target: {issue.target}</span>
            <span title="Registry alias, and the model build that actually ran">
              models: {formatModels(issue) || "—"}
            </span>
            {issue.profitDelta != null && <span>net: {issue.profitDelta}</span>}
            {issue.brokenInvariant && <span>invariant: {issue.brokenInvariant}</span>}
          </div>
          {(issue.description || issue.detail) && <p class="desc">{issue.description ?? issue.detail}</p>}
          {thin && <p class="desc thin">No structured writeup for this lead — open the full report for the model's narrative.</p>}
          {issue.sourceReports.length > 0 && (
            <div class="src">
              <a
                onClick={() => onOpenReport(issue.sourceReports[0])}
                title="Open the Trail of Bits report that covers this issue"
              >
                view in full report →
              </a>
            </div>
          )}
          {issue.poc && (
            <details class="poc">
              <summary>Proof of concept (executed)</summary>
              <pre>{issue.poc}</pre>
            </details>
          )}
        </div>
      )}
      <div class="card-actions">
        <button class="act copy" onClick={() => onCopy(issue)} title="Copy a full-context prompt for another agent">
          📋 copy prompt
        </button>
        <div class="spacer" />
        {issue.triage !== "resolved" && (
          <button class="act resolve" onClick={() => onTriage(issue, "resolved")}>
            resolve
          </button>
        )}
        {issue.triage !== "accepted" && (
          <button class="act accept" onClick={() => onTriage(issue, "accepted")}>
            accept
          </button>
        )}
        {issue.triage !== "open" && (
          <button class="act reopen" onClick={() => onTriage(issue, "open")}>
            reopen
          </button>
        )}
      </div>
    </div>
  );
}

/** Append-only discussion thread for an issue (hosted board). Comment text is rendered
 *  as plain interpolated text — never as HTML — so a comment cannot inject markup. */
function CommentThread({ issue, onAddComment }: { issue: Issue; onAddComment: (id: string, text: string) => void }) {
  const [draft, setDraft] = useState("");
  const comments = issue.comments ?? [];
  const submit = () => {
    const t = draft.trim();
    if (!t) return;
    onAddComment(issue.id, t);
    setDraft("");
  };
  return (
    <div class="thread">
      {comments.map((c, i) => (
        <div class="comment" key={i}>
          <div class="comment-head">
            <span class="comment-author">{c.author}</span>
            <span class="comment-at dim">{new Date(c.at).toLocaleString()}</span>
          </div>
          <div class="comment-text">{c.text}</div>
        </div>
      ))}
      <div class="comment-add">
        <input
          class="comment-input"
          type="text"
          placeholder="add a comment…"
          value={draft}
          onInput={e => setDraft((e.target as HTMLInputElement).value)}
          onKeyDown={e => e.key === "Enter" && submit()}
        />
        <button class="act comment-send" onClick={submit} disabled={!draft.trim()}>
          send
        </button>
      </div>
    </div>
  );
}

function ReportsView({
  reports,
  initialId,
  onConsumeInitial,
}: {
  reports: ReportMeta[];
  initialId: string | null;
  onConsumeInitial: () => void;
}) {
  const [sel, setSel] = useState<ReportMeta | null>(null);
  const [md, setMd] = useState<string>("");
  const [loading, setLoading] = useState(false);

  const openReport = useCallback((r: ReportMeta) => {
    setSel(r);
    setLoading(true);
    setMd("");
    api
      .reportMarkdown(r.id)
      .then(setMd)
      .catch(e => setMd(`Failed to load report: ${e}`))
      .finally(() => setLoading(false));
  }, []);

  // Deep link: an issue asked to open a specific report.
  const consumed = useRef(false);
  useEffect(() => {
    if (initialId && !consumed.current) {
      const r = reports.find(x => x.id === initialId);
      if (r) openReport(r);
      consumed.current = true;
      onConsumeInitial();
    }
  }, [initialId, reports, openReport, onConsumeInitial]);

  if (sel) {
    return (
      <div class="view">
        <button class="back" onClick={() => setSel(null)}>
          ‹ all reports
        </button>
        <div class="report-head">
          <b>{sel.title}</b>{" "}
          <span class="dim">
            {sel.target} · {sel.at}
          </span>
        </div>
        {loading ? <Loading /> : <div class="markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(md) }} />}
      </div>
    );
  }

  return (
    <div class="view">
      <div class="report-list">
        {reports.map(r => (
          <div class="report-card" onClick={() => openReport(r)}>
            <div class="report-title">
              <span class={`badge ${r.kind}`}>{r.kind}</span> {r.title}
            </div>
            <div class="report-meta">
              {r.target} · {r.at}
              {r.counts && (
                <span class="report-counts">
                  {SEVERITIES.filter(s => r.counts![s]).map(s => (
                    <span class={`mini sev-${s}`}>
                      {r.counts![s]} {s.slice(0, 1).toUpperCase()}
                    </span>
                  ))}
                </span>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
