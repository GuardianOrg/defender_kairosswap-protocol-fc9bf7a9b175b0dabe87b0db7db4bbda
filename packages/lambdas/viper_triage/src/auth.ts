/**
 * Per-user token auth. A Secrets Manager secret holds a JSON map of token → display name;
 * a valid token both authenticates the request and supplies the attribution name written
 * onto triage changes and comments (the client never supplies its own author).
 *
 * The secret is cached with a short TTL (NOT the shared forever-cache) so revoking a token
 * — by editing the secret — takes effect on warm containers within minutes.
 */

import { SecretsManagerClient, GetSecretValueCommand } from "@aws-sdk/client-secrets-manager";

const REGION = "us-east-1";
const TTL_MS = 5 * 60 * 1000;

export interface TokenResolver {
  /** Return the display name for a token, or null if unknown/revoked. */
  resolve(token: string): Promise<string | null>;
}

interface Cache {
  tokens: Record<string, string>;
  at: number;
}

/**
 * The secret's `TOKENS` field is a JSON string: `{"<token>":"<displayName>", ...}`.
 * (Secrets Manager values are flat string maps, hence the nested JSON.)
 */
function parseTokens(secretString: string): Record<string, string> {
  const outer = JSON.parse(secretString) as Record<string, unknown>;
  const raw = outer.TOKENS;
  if (typeof raw !== "string") throw new Error("secret missing TOKENS string field");
  const map = JSON.parse(raw) as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) if (typeof v === "string") out[k] = v;
  return out;
}

export function createTokenResolver(secretName: string, now: () => number = Date.now): TokenResolver {
  const client = new SecretsManagerClient({ region: REGION });
  let cache: Cache | null = null;

  async function load(): Promise<Record<string, string>> {
    if (cache && now() - cache.at < TTL_MS) return cache.tokens;
    const res = await client.send(new GetSecretValueCommand({ SecretId: secretName }));
    if (!res.SecretString) throw new Error(`secret ${secretName} has no string value`);
    cache = { tokens: parseTokens(res.SecretString), at: now() };
    return cache.tokens;
  }

  return {
    async resolve(token: string): Promise<string | null> {
      if (!token) return null;
      const tokens = await load();
      // Only accept own enumerable string properties. Indexing a plain object
      // with an inherited prototype key ("constructor", "__proto__", "toString",
      // "hasOwnProperty", "valueOf", ...) would otherwise return a truthy inherited
      // value and authenticate an unknown token — a full auth bypass.
      if (!Object.prototype.hasOwnProperty.call(tokens, token)) return null;
      const name = tokens[token];
      return typeof name === "string" ? name : null;
    },
  };
}
