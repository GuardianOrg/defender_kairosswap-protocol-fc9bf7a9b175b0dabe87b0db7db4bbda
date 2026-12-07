import net from "net";

/**
 * Trusted client-IP extraction. Single source of truth for every server-side consumer: the RPC
 * token binding (`utils/rpcToken.ts`), the RPC proxy rate limit, the compliance rate limit and the
 * geolocation lookup. There must be exactly ONE derivation — the RPC token is minted in one route
 * and verified in another, so any divergence turns the binding into a coin flip.
 *
 * `X-Forwarded-For` is a comma-separated list that grows left-to-right: each proxy APPENDS the
 * address it directly observed. A hostile client can pre-seed arbitrary values, but only on the
 * LEFT — it cannot append to the right of an entry our own infrastructure added. Trusting the
 * leftmost entry lets an attacker forge a fresh identity per request and sail past any per-IP limit.
 *
 * We therefore scan RIGHT-TO-LEFT and return the first entry that is a routable public address,
 * stepping over trailing non-routable entries (loopback / RFC1918 / CGNAT / link-local). Those
 * trailing entries can only have been appended by our own hops, never by a client: a request that
 * reached us over the public internet was observed by the trust boundary at a public address, so the
 * scan always stops at or before the real client IP. This is the standard algorithm (Rails'
 * `ActionDispatch::RemoteIp`, Express `trust proxy`) and it is deliberately NOT a configurable
 * "trust depth" — a depth set one hop too high silently selects a client-forgeable value.
 *
 * Its important property here is that it does not need to know the hop count. Our front door is AWS
 * Amplify Hosting (CloudFront → the Amplify SSR compute), not an ALB, and the number of hops that
 * append to XFF is a deployment detail that can change under us. Whether CloudFront's append is the
 * last one or an internal hop follows it, this resolves to the same real client address.
 *
 * Verified against production on 2026-08-05: `/api/rpc-token` mints an identical token for
 * `X-Forwarded-For: <anything>`, `<a, b>` and no header at all, i.e. the trust boundary does append
 * and the derived identity is not client-controllable.
 *
 * Residual risk this cannot detect: an intermediate hop that appends a *public* address. That would
 * collapse every caller into one identity (shared rate-limit bucket, transferable RPC token) without
 * any local signal. If the front door is ever changed, re-verify with the probe described above.
 *
 * Returns null when no trustworthy address can be derived. Callers must decide explicitly: an
 * authentication binding MUST fail closed (see `getClientIdentity`), a throttle may share one bucket.
 */
export function getTrustedClientIp(headers: Headers): string | null {
  // Prefer CloudFront's `cloudfront-viewer-address` — it is the address CloudFront observed the
  // request arriving from, set (and overwritten) by CloudFront itself, so it is not client-forgeable
  // at our front door (Amplify Hosting = CloudFront → SSR compute). It is STABLE per client, unlike
  // the X-Forwarded-For walk below: CloudFront's origin-facing egress uses a POOL of public IPs that
  // rotate per request, and CloudFront appends that public egress IP as the rightmost XFF entry. The
  // right-to-left "first public address" scan therefore returns CloudFront's egress IP, not the
  // client's — and because it rotates, the RPC token minted on /api/rpc-token binds to a different
  // value than /api/rpc derives, so the token fails verification on EVERY call (a silent 403 storm on
  // the deployed app; invisible locally, where there is no CloudFront and the identity is "localhost").
  // Using the viewer address makes mint and verify agree on the real client IP.
  const viewer = ipFromViewerAddress(headers.get("cloudfront-viewer-address"));
  if (viewer) return viewer;

  const xff = headers.get("x-forwarded-for");
  if (!xff) return null;

  const parts = xff.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const raw = parts[i].trim();
    if (!raw) continue; // tolerate "a, b," / stray separators

    const ip = normalizeIp(raw);
    // A malformed entry means we are no longer reading addresses our infrastructure wrote, so we
    // must not keep walking left into client-supplied data. Fail closed instead.
    if (!ip) return null;

    if (isInfrastructureHop(ip)) continue;
    return ip;
  }

  return null;
}

/**
 * Parse a `CloudFront-Viewer-Address` value (`<ip>:<port>`) to the bare client IP, or null.
 * IPv4 is `1.2.3.4:53321`; IPv6 is unbracketed with the port after the final colon
 * (`2600:1f18:...:0:53321`). We can't tell a trailing hextet from a port by shape, so we try the
 * port-stripped form first, then the whole string, and accept the first that is a valid IP.
 */
function ipFromViewerAddress(raw: string | null): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (!value) return null;

  const lastColon = value.lastIndexOf(":");
  if (lastColon > 0) {
    const stripped = normalizeIp(value.slice(0, lastColon));
    if (stripped) return stripped;
  }
  return normalizeIp(value);
}

/**
 * The rate-limit / token-binding key: the trusted client IP, with an explicit local-development
 * escape hatch. Local `next dev` has no `X-Forwarded-For` at all; everywhere else a missing
 * address is a broken trust boundary and callers should reject rather than invent an identity.
 *
 * The previous code substituted a literal "unknown" for a missing header in ALL environments, which
 * meant that if XFF ever went away in production every minted RPC token would be bound to the same
 * constant — i.e. a transferable bearer credential for the paid upstream RPC, failing open silently.
 */
export function getClientIdentity(headers: Headers): string | null {
  const ip = getTrustedClientIp(headers);
  if (ip) return ip;
  return process.env.NEXT_PUBLIC_ENV === "localhost" ? "localhost" : null;
}

/** Strip an optional port / IPv6 brackets / zone id, then validate. Returns null if not an IP. */
function normalizeIp(raw: string): string | null {
  let value = raw;

  // "[2001:db8::1]:443" or "[2001:db8::1]"
  const bracketed = value.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) {
    value = bracketed[1];
  } else if (value.split(":").length === 2) {
    // Exactly one colon → "1.2.3.4:5678". Never strip from a bare IPv6 address.
    value = value.slice(0, value.indexOf(":"));
  }

  // IPv6 zone id ("fe80::1%eth0")
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);

  return net.isIP(value) ? value.toLowerCase() : null;
}

/**
 * True for addresses that cannot belong to an internet client, i.e. ones only our own proxy chain
 * could have appended. Skipping these while scanning right-to-left is what makes the extraction
 * independent of the hop count.
 */
function isInfrastructureHop(ip: string): boolean {
  if (net.isIP(ip) === 4) return isInfrastructureHopV4(ip);

  if (ip === "::" || ip === "::1") return true;
  if (/^f[cd]/.test(ip)) return true; // fc00::/7 unique-local
  if (/^fe[89ab]/.test(ip)) return true; // fe80::/10 link-local

  // IPv4-mapped ("::ffff:10.0.0.1")
  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  return mapped ? isInfrastructureHopV4(mapped[1]) : false;
}

function isInfrastructureHopV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || // "this network"
    a === 10 || // RFC1918
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // RFC6598 CGNAT
    (a === 169 && b === 254) || // link-local
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 168) // RFC1918
  );
}
