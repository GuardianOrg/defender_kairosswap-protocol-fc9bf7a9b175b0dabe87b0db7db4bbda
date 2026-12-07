/**
 * Standalone regression guard for trusted client-IP extraction. No test framework is configured in
 * this package, so this runs directly via tsx: `pnpm test:ip` (from packages/nextjs) or
 * `pnpm --filter @se-2/nextjs test:ip`. Exits non-zero on the first mismatch so it's CI-usable.
 *
 * This value keys both rate limiters AND the RPC token binding, so the security-relevant property
 * under test is: a client can never make us select a value it supplied, no matter how it pads
 * `X-Forwarded-For` — and the extraction stays correct whether our trust boundary appends one hop
 * or several.
 */
import { getClientIdentity, getTrustedClientIp } from "./trustedClientIp";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

const ipFor = (xff: string | null) => getTrustedClientIp(new Headers(xff === null ? {} : { "x-forwarded-for": xff }));

console.log("--- basic extraction ---");
eq("no header", ipFor(null), null);
eq("empty header", ipFor(""), null);
eq("single entry", ipFor("203.0.113.7"), "203.0.113.7");
eq("whitespace tolerated", ipFor("  203.0.113.7  "), "203.0.113.7");
eq("trailing separator", ipFor("203.0.113.7,"), "203.0.113.7");

console.log("\n--- spoofing: the client owns the LEFT, never the right ---");
// One appended hop (client IP appended by the trust boundary).
eq("client pads one value", ipFor("8.8.8.8, 203.0.113.7"), "203.0.113.7");
eq("client pads many values", ipFor("8.8.8.8, 1.1.1.1, 9.9.9.9, 203.0.113.7"), "203.0.113.7");
// Two appended hops: a private internal address follows the real client IP. The extraction must
// step over it and still land on the client, NOT on the padded value.
eq("internal hop after client", ipFor("8.8.8.8, 203.0.113.7, 10.0.0.4"), "203.0.113.7");
eq("several internal hops", ipFor("8.8.8.8, 203.0.113.7, 10.0.0.4, 172.16.3.9, 192.168.1.1"), "203.0.113.7");
// A client that pads with private addresses cannot make us walk left past its own observed address.
eq("client pads private values", ipFor("10.0.0.1, 192.168.0.1, 203.0.113.7"), "203.0.113.7");
eq("client pads private, internal hop after", ipFor("10.0.0.1, 203.0.113.7, 127.0.0.1"), "203.0.113.7");

console.log("\n--- malformed entries fail closed (never walk left into client data) ---");
eq("garbage rightmost", ipFor("8.8.8.8, not-an-ip"), null);
eq("hostname rightmost", ipFor("8.8.8.8, evil.example.com"), null);
eq("path-traversal payload", ipFor("../../v1/keys"), null);
eq("fragment payload", ipFor("1.1.1.1#"), null);
eq("octet out of range", ipFor("999.1.1.1"), null);

console.log("\n--- normalisation ---");
eq("ipv4 with port", ipFor("203.0.113.7:41234"), "203.0.113.7");
eq("ipv6 bare", ipFor("2001:db8::1"), "2001:db8::1");
eq("ipv6 bracketed", ipFor("[2001:db8::1]"), "2001:db8::1");
eq("ipv6 bracketed with port", ipFor("[2001:db8::1]:443"), "2001:db8::1");
eq("ipv6 uppercase normalised", ipFor("2001:DB8::1"), "2001:db8::1");
eq("ipv6 zone id stripped", ipFor("fe80::1%eth0, 2001:db8::5"), "2001:db8::5");

console.log("\n--- infrastructure hops skipped ---");
eq("ipv6 loopback hop", ipFor("203.0.113.7, ::1"), "203.0.113.7");
eq("ipv6 unique-local hop", ipFor("203.0.113.7, fd00::1"), "203.0.113.7");
eq("ipv6 link-local hop", ipFor("203.0.113.7, fe80::1"), "203.0.113.7");
eq("ipv4-mapped private hop", ipFor("203.0.113.7, ::ffff:10.0.0.9"), "203.0.113.7");
eq("cgnat hop", ipFor("203.0.113.7, 100.64.0.1"), "203.0.113.7");
eq("100.128.x is public, not cgnat", ipFor("203.0.113.7, 100.128.0.1"), "100.128.0.1");
eq("172.15 is public, not rfc1918", ipFor("203.0.113.7, 172.15.0.1"), "172.15.0.1");
eq("172.32 is public, not rfc1918", ipFor("203.0.113.7, 172.32.0.1"), "172.32.0.1");
eq("only internal hops", ipFor("10.0.0.1, 127.0.0.1"), null);

console.log("\n--- getClientIdentity: fail closed off localhost ---");
const withEnv = (value: string | undefined, fn: () => void) => {
  const previous = process.env.NEXT_PUBLIC_ENV;
  if (value === undefined) delete process.env.NEXT_PUBLIC_ENV;
  else process.env.NEXT_PUBLIC_ENV = value;
  try {
    fn();
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_ENV;
    else process.env.NEXT_PUBLIC_ENV = previous;
  }
};

withEnv("production", () => {
  eq("prod, no header → null (no shared identity)", getClientIdentity(new Headers()), null);
  eq("prod, valid header", getClientIdentity(new Headers({ "x-forwarded-for": "203.0.113.7" })), "203.0.113.7");
  eq("prod, garbage header → null", getClientIdentity(new Headers({ "x-forwarded-for": "nope" })), null);
});
withEnv("localhost", () => {
  eq("localhost, no header → dev identity", getClientIdentity(new Headers()), "localhost");
  eq(
    "localhost, real header still wins",
    getClientIdentity(new Headers({ "x-forwarded-for": "203.0.113.7" })),
    "203.0.113.7",
  );
});

console.log("\n--- CloudFront viewer-address wins over a rotating public egress hop ---");
const viewer = (addr: string | null, xff?: string) =>
  getTrustedClientIp(
    new Headers({
      ...(addr === null ? {} : { "cloudfront-viewer-address": addr }),
      ...(xff ? { "x-forwarded-for": xff } : {}),
    }),
  );
// The deployed failure this guards: CloudFront appends its own PUBLIC egress IP as the rightmost XFF
// entry, and that IP rotates per request. Without the viewer-address, mint and verify derive
// different values from XFF and the IP-bound RPC token 403s on every call.
eq("xff-only picks CloudFront egress (the bug)", ipFor("203.0.113.7, 130.176.1.9"), "130.176.1.9");
eq("viewer-address overrides that egress hop", viewer("203.0.113.7:53321", "203.0.113.7, 130.176.1.9"), "203.0.113.7");
eq(
  "viewer-address is stable across a different rotated egress",
  viewer("203.0.113.7:41002", "203.0.113.7, 130.176.44.200"),
  "203.0.113.7",
);
eq("viewer ipv4 strips port", viewer("198.51.100.23:12345"), "198.51.100.23");
eq("viewer ipv6 strips trailing port", viewer("2600:1f18:abcd:1234:0:0:0:1:44833"), "2600:1f18:abcd:1234:0:0:0:1");
eq("viewer ipv6 no port still parses", viewer("2001:db8::1"), "2001:db8::1");
eq("viewer garbage → falls back to xff", viewer("nonsense", "203.0.113.7"), "203.0.113.7");
eq("viewer absent → xff walk unchanged", viewer(null, "8.8.8.8, 203.0.113.7"), "203.0.113.7");

console.log(`\n${failures === 0 ? "ALL PASSED" : failures + " FAILED"}`);
process.exit(failures === 0 ? 0 : 1);
