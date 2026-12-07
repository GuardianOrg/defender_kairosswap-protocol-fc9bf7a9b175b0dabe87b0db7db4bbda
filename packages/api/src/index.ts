import "dotenv/config";
import cluster from "node:cluster";
import os from "node:os";
import express, { Request, Response, NextFunction } from "express";
import compression from "compression";
import cors from "cors";
import helmet from "helmet";
import { initializeSecrets } from "./config";
import { isPoolExhausted } from "./db";
import swapRatesRouter from "./routes/swapRates";
import termsRouter from "./routes/terms";
import contactRouter from "./routes/contact";
import desiredMarketsRouter from "./routes/desiredMarkets";
import termPreferencesRouter from "./routes/termPreferences";
import referralRouter from "./routes/referral";
import internalRouter from "./routes/internal";
import { slackLogger } from "./util/slackLogger";

const app = express();
const PORT = process.env.PORT || 8080;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

// Client-IP resolution for req.ip (rate limiting, Turnstile remoteip). Express trusts
// exactly this many proxy hops counted outward from the socket, so the value must equal
// the number of proxies in front of Node: one too many and a client can spoof
// X-Forwarded-For past the rate limiter; one too few and req.ip is a proxy address, so
// every user shares a single rate-limit bucket. EB topology as deployed (verified with
// describe-configuration-settings, 2026-09): prod `kairos-api-prod` is LoadBalanced —
// ALB → nginx → Node = 2 hops; dev `kairos-api-dev-si` is SingleInstance — nginx → Node
// = 1 hop. TRUST_PROXY_HOPS overrides the default if the topology changes.
const TRUST_PROXY_HOPS = Number(process.env.TRUST_PROXY_HOPS || (IS_PRODUCTION ? 2 : 1));
if (!Number.isInteger(TRUST_PROXY_HOPS) || TRUST_PROXY_HOPS < 0) {
  throw new Error(`TRUST_PROXY_HOPS must be a non-negative integer, got "${process.env.TRUST_PROXY_HOPS}"`);
}
app.set("trust proxy", TRUST_PROXY_HOPS);

// Security headers
app.use(helmet());

// CORS
app.use(cors({
  origin: [
    "https://kairosswap.com",
    "https://www.kairosswap.com",
    "https://beta.kairosswap.com",
    "https://dev.kairosswap.com",
    "http://localhost:3000",
  ],
}));

// gzip/brotli per Accept-Encoding. The history endpoint returns up to 10k JSON rows on
// every market-page view; compressed it is a small fraction of that on the wire.
app.use(compression());

// Parse JSON bodies (10kb limit to prevent payload abuse)
app.use(express.json({ limit: "10kb" }));

// Terms, contact, desired-market, term-preference and referral responses are per-user and must never be held by a
// shared cache (a cached "valid" would answer every later lookup of that code, and vice versa); /internal ones are
// authenticated and carry wallet data.
app.use(["/terms", "/contact", "/kairos/contact", "/desired-markets", "/term-preferences", "/referral", "/internal"], (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Index — ASCII banner, just for fun
const BANNER = `
    ██╗  ██╗ █████╗ ██╗██████╗  ██████╗ ███████╗
    ██║ ██╔╝██╔══██╗██║██╔══██╗██╔═══██╗██╔════╝
    █████╔╝ ███████║██║██████╔╝██║   ██║███████╗
    ██╔═██╗ ██╔══██║██║██╔══██╗██║   ██║╚════██║
    ██║  ██╗██║  ██║██║██║  ██║╚██████╔╝███████║
    ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝╚═╝  ╚═╝ ╚═════╝ ╚══════╝

    permissionless, onchain: interest rate swaps
                                     PROTOCOL v1
`;

app.get("/", (_req, res) => {
  res.type("text/plain; charset=utf-8").status(200).send(BANNER);
});

// Health check
app.get("/health", (_req, res) => {
  res.status(200).json({ status: "ok" });
});

// Routes
app.use(swapRatesRouter);
app.use(termsRouter);
app.use(contactRouter);
app.use(desiredMarketsRouter);
app.use(termPreferencesRouter);
app.use(referralRouter);
app.use(internalRouter);

// A saturated pool fails a whole burst of requests at once; one Slack warning per
// minute (per worker) is enough signal without turning the burst into Slack spam.
let lastPoolWarnAt = 0;
function warnPoolExhausted(route: string) {
  const now = Date.now();
  if (now - lastPoolWarnAt < 60_000) return;
  lastPoolWarnAt = now;
  slackLogger.warn(`DB pool saturated (wait queue full) — answering 503 on ${route}`);
}

// Error handling middleware
app.use((err: Error, req: Request, res: Response, _next: NextFunction) => {
  const route = `${req.method} ${req.path}`;
  // Routes forward mysql2's queue-overflow error here: the API is busy, not broken, so
  // answer fast with a 503 and a short Retry-After instead of a 500 that alerts as a bug.
  if (isPoolExhausted(err)) {
    warnPoolExhausted(route);
    res.set("Retry-After", "2");
    return res.status(503).json({ error: "Service busy, retry shortly" });
  }
  // body-parser tags malformed or oversized bodies as client errors (400/413). They are
  // mostly scanner traffic (e.g. POST /_bulk) hitting express.json() before routing, so
  // answer with that status and don't alert — a 500 here would page Slack on every probe.
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number" && status >= 400 && status < 500) {
    return res.status(status).json({ error: status === 413 ? "Payload too large" : "Bad request" });
  }
  slackLogger.error(err, route);
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

// Worker count: WEB_CONCURRENCY (Heroku/EB convention) wins when set. Otherwise one
// worker per CPU in production, capped at 2 because the DB pool is per process (N
// workers hold up to N × 15 connections against a shared db.t3.small) and the EB
// instance classes in use have 2 vCPUs anyway, and a single process in dev so tsx
// watch and debuggers behave. 1 means run in-process — no cluster, same as before.
function resolveWorkerCount(): number {
  const fromEnv = process.env.WEB_CONCURRENCY;
  if (fromEnv) {
    const n = Number(fromEnv);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`WEB_CONCURRENCY must be a positive integer, got "${fromEnv}"`);
    }
    return n;
  }
  return IS_PRODUCTION ? Math.min(os.availableParallelism(), 2) : 1;
}

// Start server (one process; in cluster mode this runs in each worker)
async function start() {
  await initializeSecrets();

  const server = app.listen(PORT, () => {
    console.log(`API server running on port ${PORT}`);
    // In cluster mode the primary posts a single "online" message for the whole set.
    if (!cluster.isWorker) slackLogger.startup();
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 31_000;
}

function startPrimary(workerCount: number) {
  console.log(`API primary ${process.pid} forking ${workerCount} workers`);
  for (let i = 0; i < workerCount; i++) cluster.fork();

  cluster.on("exit", (worker, code, signal) => {
    console.error(`API worker ${worker.process.pid} exited (${signal || code}); forking a replacement`);
    // Small delay so a worker that dies on boot (bad secrets, port in use) cannot
    // fork replacements in a hot loop.
    setTimeout(() => cluster.fork(), 1_000);
  });

  slackLogger.startup(`*api* is online (${workerCount} workers).`);
}

const workerCount = resolveWorkerCount();
if (cluster.isPrimary && workerCount > 1) {
  startPrimary(workerCount);
} else {
  start().catch((err) => {
    slackLogger.error(err, "startup");
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}
