/**
 * requireInternalKey (util/internalAuth): the gate in front of /internal/* routes. Runs directly
 * via tsx as part of `pnpm --filter @se-2/api test`; exits non-zero on any failure.
 */
import type { NextFunction, Request, Response } from "express";
import { INTERNAL_API_KEY_ENV, MIN_INTERNAL_API_KEY_LENGTH, requireInternalKey } from "./internalAuth";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

type Outcome = { status: number | null; body: unknown; headers: Record<string, string>; nextCalled: boolean };

/** Runs the middleware with `key` configured (undefined = unset) and the given Authorization header. */
function run(key: string | undefined, authorization?: string): Outcome {
  if (key === undefined) delete process.env[INTERNAL_API_KEY_ENV];
  else process.env[INTERNAL_API_KEY_ENV] = key;

  const outcome: Outcome = { status: null, body: undefined, headers: {}, nextCalled: false };
  const req = {
    get: (name: string) => (name.toLowerCase() === "authorization" ? authorization : undefined),
  } as unknown as Request;
  const res = {
    set(name: string, value: string) {
      outcome.headers[name] = value;
      return this;
    },
    status(code: number) {
      outcome.status = code;
      return this;
    },
    json(body: unknown) {
      outcome.body = body;
      return this;
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    outcome.nextCalled = true;
  };
  requireInternalKey(req, res, next);
  return outcome;
}

const KEY = "a".repeat(32) + "0123456789abcdef0123456789abcdef"; // 64 chars, like `openssl rand -hex 32`
const notConfigured = { status: 503, body: { error: "Not configured" }, nextCalled: false };
const unauthorized = { status: 401, body: { error: "Unauthorized" }, nextCalled: false };
const pick = (o: Outcome) => ({ status: o.status, body: o.body, nextCalled: o.nextCalled });

eq("no key configured → 503", pick(run(undefined, `Bearer ${KEY}`)), notConfigured);
eq("empty key → 503", pick(run("", "Bearer ")), notConfigured);
eq(
  `key shorter than ${MIN_INTERNAL_API_KEY_LENGTH} chars → 503, even when presented`,
  pick(run("x".repeat(MIN_INTERNAL_API_KEY_LENGTH - 1), `Bearer ${"x".repeat(MIN_INTERNAL_API_KEY_LENGTH - 1)}`)),
  notConfigured,
);

eq("missing Authorization → 401", pick(run(KEY)), unauthorized);
eq("wrong key → 401", pick(run(KEY, `Bearer ${KEY.slice(0, -1)}b`)), unauthorized);
eq("key as a prefix of the presented one → 401", pick(run(KEY, `Bearer ${KEY}x`)), unauthorized);
eq("bare key without the Bearer scheme → 401", pick(run(KEY, KEY)), unauthorized);
eq("other scheme → 401", pick(run(KEY, `Basic ${KEY}`)), unauthorized);
eq("empty bearer → 401", pick(run(KEY, "Bearer ")), unauthorized);
eq("401 carries WWW-Authenticate: Bearer", run(KEY, "Bearer nope").headers["WWW-Authenticate"], "Bearer");

eq("right key → next()", pick(run(KEY, `Bearer ${KEY}`)), { status: null, body: undefined, nextCalled: true });
eq("scheme is case-insensitive → next()", run(KEY, `bearer ${KEY}`).nextCalled, true);
eq(
  `key of exactly ${MIN_INTERNAL_API_KEY_LENGTH} chars → next()`,
  run("k".repeat(MIN_INTERNAL_API_KEY_LENGTH), `Bearer ${"k".repeat(MIN_INTERNAL_API_KEY_LENGTH)}`).nextCalled,
  true,
);

delete process.env[INTERNAL_API_KEY_ENV];

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall internal auth checks passed");
