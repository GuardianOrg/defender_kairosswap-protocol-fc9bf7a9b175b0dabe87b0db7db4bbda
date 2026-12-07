import { publicClients } from "ponder:api";
import type { Context } from "hono";
import { graphqlGuardStats } from "./graphqlGuard";

/**
 * GET /info — what is running here and is it healthy.
 *
 * Deploy identity comes from the task definition (PONDER_DEPLOY_SHA, PONDER_IMAGE, PONDER_COLOR,
 * DATABASE_SCHEMA), which the release pipeline renders from the repo and verifies before a stack
 * goes live — so what this page reports is what promotion verified. Health is Ponder's own
 * /ready plus, per chain, the indexed block against the chain head from the same RPC Ponder
 * indexes with. JSON by default; a small HTML page when a browser asks for text/html.
 */

const PORT = process.env.PORT ?? "42069";
const SELF = `http://127.0.0.1:${PORT}`;
const STARTED_AT = new Date(Date.now() - process.uptime() * 1000);
// A chain whose newest indexed block is older than this is reported unhealthy even if /ready is
// 200 (Ponder marks ready once the backfill completes; a stalled realtime sync keeps it 200).
const STALE_AFTER_SEC = 600;

type ChainStatus = { id: number; block: { number: number; timestamp: number } };
type ChainInfo = {
  id: number | null;
  indexedBlock: number | null;
  indexedAt: string | null;
  indexedAgeSec: number | null;
  headBlock: number | null;
  lagBlocks: number | null;
  stale: boolean;
};
// `image` is the reference the ECS agent actually pulled (repo@digest), the only runtime evidence
// of what is running; `imageId` is Docker's image config ID, a DIFFERENT sha256 from the manifest
// digest, kept for reference only.
type EcsTask = { taskId: string | null; startedAt: string | null; image: string | null; imageId: string | null };

async function fetchJson<T>(url: string, ms: number, init?: RequestInit): Promise<{ status: number; body: T | null }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { ...init, signal: ctl.signal });
    let body: T | null = null;
    try {
      body = (await r.json()) as T;
    } catch {
      body = null;
    }
    return { status: r.status, body };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(t);
  }
}

/** Fargate task metadata (v4 endpoint), best effort: task id, container start time, image digest. */
async function ecsTask(): Promise<EcsTask | null> {
  const base = process.env.ECS_CONTAINER_METADATA_URI_V4;
  if (!base) return null;
  const { body } = await fetchJson<{
    TaskARN?: string;
    Containers?: { StartedAt?: string; Image?: string; ImageID?: string; Name?: string }[];
  }>(`${base}/task`, 1500);
  if (!body) return null;
  const c = body.Containers?.find(x => x.Name === "ponder") ?? body.Containers?.[0];
  return {
    taskId: body.TaskARN ? (body.TaskARN.split("/").pop() ?? null) : null,
    startedAt: c?.StartedAt ?? null,
    image: c?.Image ? stripRegistry(c.Image) : null,
    imageId: c?.ImageID ?? null,
  };
}

async function chainHead(name: string): Promise<number | null> {
  const client = (publicClients as Record<string, { getBlockNumber: () => Promise<bigint> } | undefined>)[name];
  if (!client) return null;
  try {
    const n = await Promise.race<bigint | null>([
      client.getBlockNumber(),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 4000)),
    ]);
    return n === null ? null : Number(n);
  } catch {
    return null;
  }
}

/** repo@digest without the registry host (the host carries the AWS account id; nobody needs it here). */
const stripRegistry = (ref: string) => (ref.includes("/") ? ref.slice(ref.indexOf("/") + 1) : ref);

export async function buildInfo() {
  const fullImage = process.env.PONDER_IMAGE ?? null;
  const image = fullImage ? stripRegistry(fullImage) : null;
  const [ready, status, task] = await Promise.all([
    fetchJson<unknown>(`${SELF}/ready`, 3000),
    fetchJson<Record<string, ChainStatus>>(`${SELF}/status`, 3000),
    ecsTask(),
  ]);
  const now = Math.floor(Date.now() / 1000);
  const chains: Record<string, ChainInfo> = {};
  const entries = Object.entries(status.body ?? {});
  const heads = await Promise.all(entries.map(([name]) => chainHead(name)));
  entries.forEach(([name, s], i) => {
    const head = heads[i] ?? null;
    const indexed = s?.block?.number ?? null;
    const ts = s?.block?.timestamp ?? null;
    const age = ts === null ? null : now - ts;
    chains[name] = {
      id: s?.id ?? null,
      indexedBlock: indexed,
      indexedAt: ts === null ? null : new Date(ts * 1000).toISOString(),
      indexedAgeSec: age,
      headBlock: head,
      lagBlocks: head === null || indexed === null ? null : Math.max(0, head - indexed),
      stale: age === null || age > STALE_AFTER_SEC,
    };
  });
  const isReady = ready.status === 200;
  const anyStale = Object.values(chains).some(c => c.stale);
  return {
    healthy: isReady && entries.length > 0 && !anyStale,
    ready: isReady,
    color: process.env.PONDER_COLOR ?? null,
    env: process.env.PONDER_ENV ?? null,
    commit: process.env.PONDER_DEPLOY_SHA ?? null,
    image,
    imageDigest: image?.includes("@") ? image.slice(image.indexOf("@") + 1) : null,
    schema: process.env.DATABASE_SCHEMA ?? null,
    viewsSchema: process.env.DATABASE_VIEWS_SCHEMA ?? null,
    process: { startedAt: STARTED_AT.toISOString(), uptimeSec: Math.floor(process.uptime()) },
    graphql: graphqlGuardStats(),
    task,
    chains,
    staleAfterSec: STALE_AFTER_SEC,
    generatedAt: new Date(now * 1000).toISOString(),
  };
}

const esc = (v: unknown) =>
  String(v ?? "—").replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch] as string);

function renderHtml(info: Awaited<ReturnType<typeof buildInfo>>): string {
  const ok = (b: boolean) => (b ? '<span class="ok">OK</span>' : '<span class="bad">FAIL</span>');
  const rows = Object.entries(info.chains)
    .map(
      ([name, c]) =>
        `<tr><td>${esc(name)}</td><td>${esc(c.id)}</td><td>${esc(c.indexedBlock)}</td><td>${esc(c.headBlock)}</td><td>${esc(c.lagBlocks)}</td><td>${esc(c.indexedAgeSec)}s</td><td>${ok(!c.stale)}</td></tr>`,
    )
    .join("");
  const short = info.commit ? info.commit.slice(0, 8) : "—";
  return `<!doctype html><html><head><meta charset="utf-8"><title>indexer ${esc(info.color)} · ${esc(short)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30">
<style>body{font:14px/1.5 ui-monospace,Menlo,monospace;background:#0b1a3a;color:#eef2f8;margin:0;padding:24px}
h1{font-size:18px;margin:0 0 4px}.sub{color:#9fb3d1;margin-bottom:20px}table{border-collapse:collapse;margin:12px 0 24px}
td,th{border:1px solid #2a4370;padding:6px 12px;text-align:left}th{background:#142e55}.ok{color:#4ae68c}.bad{color:#ff6666}
.k{color:#9fb3d1;width:180px}code{word-break:break-all}</style></head><body>
<h1>indexer · ${esc(info.color)} · ${esc(short)} · ${info.healthy ? '<span class="ok">HEALTHY</span>' : '<span class="bad">UNHEALTHY</span>'}</h1>
<div class="sub">generated ${esc(info.generatedAt)} · refreshes every 30s · <a href="/info" style="color:#5ac8fa">JSON</a> with <code>Accept: application/json</code></div>
<table><tr><td class="k">ready (/ready)</td><td>${ok(info.ready)}</td></tr>
<tr><td class="k">commit</td><td><code>${esc(info.commit)}</code></td></tr>
<tr><td class="k">image</td><td><code>${esc(info.image)}</code></td></tr>
<tr><td class="k">colour / env</td><td>${esc(info.color)} / ${esc(info.env)}</td></tr>
<tr><td class="k">schema</td><td>${esc(info.schema)} (views: ${esc(info.viewsSchema)})</td></tr>
<tr><td class="k">process started</td><td>${esc(info.process.startedAt)} (up ${esc(info.process.uptimeSec)}s)</td></tr>
<tr><td class="k">graphql</td><td>${esc(info.graphql.inFlight)} / ${esc(info.graphql.maxInFlight)} in flight · ${esc(info.graphql.shed)} shed · ${esc(info.graphql.cacheEntries)} cached</td></tr>
<tr><td class="k">ecs task</td><td>${esc(info.task?.taskId)} · started ${esc(info.task?.startedAt)}</td></tr></table>
<table><tr><th>chain</th><th>id</th><th>indexed</th><th>head</th><th>lag</th><th>age</th><th>fresh (&lt;${info.staleAfterSec}s)</th></tr>${rows}</table>
</body></html>`;
}

export async function infoHandler(c: Context) {
  const info = await buildInfo();
  c.header("Cache-Control", "no-store");
  const wantsHtml = (c.req.header("accept") ?? "").includes("text/html");
  return wantsHtml ? c.html(renderHtml(info), info.healthy ? 200 : 503) : c.json(info, info.healthy ? 200 : 503);
}
