import { db } from "ponder:api";
import schema from "ponder:schema";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { graphql } from "ponder";
import { graphqlGuard } from "./graphqlGuard";
import { infoHandler } from "./info";

/**
 * Browser origin allowlist.
 *
 * Allowed: kairosswap.com (and any subdomain — www, dev, beta, …), the Rocko
 * app (rocko.co and any subdomain), which reads a wallet's swaps for its
 * fixed-rate loan feature, plus localhost / 127.0.0.1 for local development
 * on any port.
 *
 * Requests with no Origin header (server-to-server: keeper lambda, ALB
 * health checks, curl) pass through — this is a browser-CORS policy, not
 * a network ACL.
 */
function isAllowedOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname;
    return (
      host === "kairosswap.com" ||
      host.endsWith(".kairosswap.com") ||
      host === "rocko.co" ||
      host.endsWith(".rocko.co") ||
      host === "localhost" ||
      host === "127.0.0.1"
    );
  } catch {
    return false;
  }
}

const app = new Hono();

app.use(
  "*",
  cors({
    origin: origin => (origin && isAllowedOrigin(origin) ? origin : null),
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type"],
    maxAge: 86400,
  }),
);

app.use("*", async (c, next) => {
  const origin = c.req.header("origin");
  if (origin && !isAllowedOrigin(origin)) {
    return c.text("Forbidden", 403);
  }
  await next();
});

// No `/sql/*` (`client({ db, schema })`) mount: that is an arbitrary read-only
// SQL + SSE live-query surface, and nothing in the repo consumes it — the
// frontend and keeper only speak GraphQL. Keep the public surface to GraphQL.

// Per-operation ceilings (graphql-armor plugins inside Ponder's middleware).
// Ponder's defaults (1000 tokens / depth 100 / 30 aliases) are sized for
// arbitrary consumers; ours are known. Observed maxima across
// packages/nextjs/hooks/*.ts, app/tools/**, and lambdas/keeper/indexer_client.ts:
// depth 3 (`{ entity { items { field } } }`), 4 aliases (useRealizedAPY), 144
// lexer tokens fixed — plus ~1 token per id in a `marketId_in: [...]` list, so
// 400 tokens still leaves room for a few hundred market ids on one page.
// Aliases get 2x headroom too: a new account-anchored hook that batches a few
// more entities should not be a production incident.
const GRAPHQL_LIMITS = { maxOperationTokens: 400, maxOperationDepth: 6, maxOperationAliases: 8 };

// Deploy identity + health for humans and the release pipeline (commit, image digest, colour,
// schema, per-chain lag). Registered before the GraphQL mounts.
app.get("/info", infoHandler);

app.use("/", graphqlGuard, graphql({ db, schema }, GRAPHQL_LIMITS));
app.use("/graphql", graphqlGuard, graphql({ db, schema }, GRAPHQL_LIMITS));

export default app;
