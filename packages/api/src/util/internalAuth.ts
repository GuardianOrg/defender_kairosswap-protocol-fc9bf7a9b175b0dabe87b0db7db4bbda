import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Shared-secret gate for server-to-server routes (`/internal/*`). The caller sends
 * `Authorization: Bearer <INTERNAL_API_KEY>`; today that is the Next.js SSR runtime, which holds
 * the same value as KAIROS_API_INTERNAL_KEY (server-only, never NEXT_PUBLIC_).
 *
 * The key comes from the environment or, when unset there, from the `kairos/api/{env}` secret
 * (initializeSecrets in config.ts fills it at startup), so it is read per request rather than at
 * import time. Fails closed: with no key, or one too short to be a real secret, every request is
 * a 503 — the route is not configured, which is not the caller's fault — and nothing behind the
 * gate runs. Generate one with `openssl rand -hex 32`.
 */
export const INTERNAL_API_KEY_ENV = "INTERNAL_API_KEY";
export const MIN_INTERNAL_API_KEY_LENGTH = 32;

// Comparing fixed-length digests lets timingSafeEqual run on equal-length buffers (it throws
// otherwise) and keeps the comparison time independent of the presented key's length.
const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

// RFC 7235: the auth scheme is case-insensitive. The credential is one token (no spaces).
const BEARER = /^bearer +(\S+)$/i;

export function requireInternalKey(req: Request, res: Response, next: NextFunction): void {
  const key = process.env[INTERNAL_API_KEY_ENV];
  if (!key || key.length < MIN_INTERNAL_API_KEY_LENGTH) {
    res.status(503).json({ error: "Not configured" });
    return;
  }
  const presented = BEARER.exec(req.get("authorization") ?? "")?.[1];
  // Always compare, so a missing header costs the same as a wrong one.
  const matches = timingSafeEqual(digest(presented ?? ""), digest(key));
  if (presented === undefined || !matches) {
    res.set("WWW-Authenticate", "Bearer").status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}
