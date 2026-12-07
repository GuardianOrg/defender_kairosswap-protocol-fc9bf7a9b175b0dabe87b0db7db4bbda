import crypto from "crypto";

export const TOKEN_TTL_S = 300; // 5 minutes

// The client IP is derived by `utils/trustedClientIp.ts` — the single source of truth shared by the
// mint route and the proxy route. Both MUST derive it identically or the binding below is a coin
// flip, which is why this module no longer carries its own copy of that logic.

export function generateRpcToken(clientIp: string): string | null {
  const secret = process.env.RPC_PROXY_SECRET;
  if (!secret) return null;
  const expires = Math.floor(Date.now() / 1000) + TOKEN_TTL_S;
  // Bind the token to the true client IP. The IP is NOT stored in the token
  // itself — it is mixed into the HMAC input, so a token minted for one IP
  // fails verification when replayed from another.
  const payload = `${expires}.${clientIp}`;
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
  return `${expires}.${sig}`;
}

export function verifyRpcToken(token: string, clientIp: string): boolean {
  const secret = process.env.RPC_PROXY_SECRET;
  if (!secret) return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;

  const [expiresStr, sig] = parts;
  const expires = parseInt(expiresStr, 10);
  if (isNaN(expires) || expires < Math.floor(Date.now() / 1000)) return false;

  const expected = crypto.createHmac("sha256", secret).update(`${expiresStr}.${clientIp}`).digest("hex");
  if (sig.length !== expected.length || !/^[0-9a-f]+$/.test(sig)) return false;
  return crypto.timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expected, "hex"));
}
