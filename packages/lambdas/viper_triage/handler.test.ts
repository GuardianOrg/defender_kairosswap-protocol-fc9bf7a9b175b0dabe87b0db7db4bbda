import { handle, type Deps } from "./viper_triage";
import type { TriageMap } from "./src/store";

// In-memory store: transact applies the mutation synchronously (no S3, no conflicts).
class FakeStore {
  map: TriageMap = {};
  async getAll() {
    return this.map;
  }
  async transact<T>(fn: (m: TriageMap) => T): Promise<T> {
    return fn(this.map);
  }
}

function deps(tokens: Record<string, string> = { tok: "Vince" }): Deps & { store: FakeStore } {
  const store = new FakeStore();
  const d = {
    resolver: { resolve: async (t: string) => tokens[t] ?? null },
    store,
    now: () => "T0",
    allowedOrigins: ["https://viper.kairosswap.com"],
  };
  return d as unknown as Deps & { store: FakeStore };
}

function ev(method: string, path: string, opts: { token?: string; body?: unknown; origin?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token) headers["authorization"] = `Bearer ${opts.token}`;
  if (opts.origin) headers["origin"] = opts.origin;
  return {
    requestContext: { http: { method } },
    rawPath: path,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  };
}

const parse = (r: { body: string }) => JSON.parse(r.body);

describe("login", () => {
  it("returns the name for a valid bearer token, 401 otherwise", async () => {
    const d = deps();
    const ok = await handle(ev("POST", "/login", { token: "tok" }), d);
    expect(ok.statusCode).toBe(200);
    expect(parse(ok).name).toBe("Vince");

    expect((await handle(ev("POST", "/login", { token: "nope" }), d)).statusCode).toBe(401);
    expect((await handle(ev("POST", "/login"), d)).statusCode).toBe(401); // no token at all
  });
});

describe("auth gate", () => {
  it("rejects triage reads without a valid token", async () => {
    const d = deps();
    expect((await handle(ev("GET", "/triage"), d)).statusCode).toBe(401);
    expect((await handle(ev("GET", "/triage", { token: "bad" }), d)).statusCode).toBe(401);
    expect((await handle(ev("GET", "/triage", { token: "tok" }), d)).statusCode).toBe(200);
  });

  it("rejects EVERY write route without a valid token — and performs no mutation", async () => {
    const noTok = deps();
    const badTok = deps();
    for (const d of [noTok, badTok]) {
      const token = d === badTok ? "bad" : undefined;
      expect((await handle(ev("POST", "/triage/VIP-1", { token, body: { status: "resolved" } }), d)).statusCode).toBe(401);
      expect((await handle(ev("POST", "/triage/VIP-1/comments", { token, body: { text: "x" } }), d)).statusCode).toBe(401);
      expect(d.store.map).toEqual({}); // nothing was written
    }
  });

  it("accepts the Authorization header case-insensitively (name + scheme)", async () => {
    const d = deps();
    const e = { requestContext: { http: { method: "GET" } }, rawPath: "/triage", headers: { Authorization: "bearer tok" }, body: undefined };
    expect((await handle(e, d)).statusCode).toBe(200);
  });
});

describe("triage writes", () => {
  it("sets status and attributes `by` from the token, not the client", async () => {
    const d = deps();
    const r = await handle(
      ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "resolved", by: "attacker", author: "attacker" } }),
      d,
    );
    expect(r.statusCode).toBe(200);
    expect(parse(r).entry.by).toBe("Vince"); // server-side attribution wins
    expect(d.store.map["VIP-1"].status).toBe("resolved");
  });

  it("records an attributed comment alongside a status change", async () => {
    const d = deps();
    await handle(ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "accepted", comment: "wont fix" } }), d);
    const c = d.store.map["VIP-1"].comments!;
    expect(c).toHaveLength(1);
    expect(c[0]).toEqual({ author: "Vince", text: "wont fix", at: "T0" });
  });

  it("reopening preserves existing comments (does not delete the entry)", async () => {
    const d = deps();
    await handle(ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "resolved", comment: "fixed" } }), d);
    await handle(ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "open" } }), d);
    expect(d.store.map["VIP-1"].status).toBe("open");
    expect(d.store.map["VIP-1"].comments).toHaveLength(1);
  });

  it("deletes the entry when reopened with no comments and no prLink", async () => {
    const d = deps();
    await handle(ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "resolved" } }), d);
    await handle(ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "open" } }), d);
    expect(d.store.map["VIP-1"]).toBeUndefined();
  });

  it("rejects an invalid status or issue id", async () => {
    const d = deps();
    expect((await handle(ev("POST", "/triage/VIP-1", { token: "tok", body: { status: "nuke" } }), d)).statusCode).toBe(400);
    expect((await handle(ev("POST", "/triage/..%2Fetc", { token: "tok", body: { status: "open" } }), d)).statusCode).toBe(400);
  });

  it("400s malformed percent-encoding in the id instead of throwing a 500", async () => {
    const d = deps();
    // %E0%A4%A is truncated UTF-8 → decodeURIComponent throws URIError.
    const r = await handle(ev("POST", "/triage/%E0%A4%A", { token: "tok", body: { status: "open" } }), d);
    expect(r.statusCode).toBe(400);
  });

  it("appends comments via the comments route", async () => {
    const d = deps({ tok: "Vince", tok2: "Alice" });
    await handle(ev("POST", "/triage/VIP-1/comments", { token: "tok", body: { text: "look here" } }), d);
    await handle(ev("POST", "/triage/VIP-1/comments", { token: "tok2", body: { text: "agreed" } }), d);
    const c = d.store.map["VIP-1"].comments!;
    expect(c.map(x => x.author)).toEqual(["Vince", "Alice"]);
  });
});

describe("misc", () => {
  it("404s an unknown route", async () => {
    expect((await handle(ev("GET", "/nope", { token: "tok" }), deps())).statusCode).toBe(404);
  });
  it("401s an oversized body with no token (auth gate runs first)", async () => {
    const big = { requestContext: { http: { method: "POST" } }, rawPath: "/triage/VIP-1", headers: {}, body: "x".repeat(40000) };
    expect((await handle(big, deps())).statusCode).toBe(401);
  });
  it("400s an oversized body once authenticated", async () => {
    const big = {
      requestContext: { http: { method: "POST" } },
      rawPath: "/triage/VIP-1",
      headers: { authorization: "Bearer tok" },
      body: "x".repeat(40000),
    };
    expect((await handle(big, deps())).statusCode).toBe(400);
  });
});

describe("CORS", () => {
  it("answers OPTIONS preflight with 204 and CORS headers for an allowed origin", async () => {
    const r = await handle(ev("OPTIONS", "/triage", { origin: "https://viper.kairosswap.com" }), deps());
    expect(r.statusCode).toBe(204);
    expect(r.headers["Access-Control-Allow-Origin"]).toBe("https://viper.kairosswap.com");
    expect(r.headers["Access-Control-Allow-Headers"]).toContain("authorization");
  });
  it("reflects the allowed origin on real responses", async () => {
    const r = await handle(ev("POST", "/login", { origin: "https://viper.kairosswap.com", token: "tok" }), deps());
    expect(r.headers["Access-Control-Allow-Origin"]).toBe("https://viper.kairosswap.com");
  });
  it("omits CORS headers for a disallowed origin", async () => {
    const r = await handle(ev("POST", "/login", { origin: "https://evil.example", token: "tok" }), deps());
    expect(r.headers["Access-Control-Allow-Origin"]).toBeUndefined();
  });
});
