# Frontend Security Audit Report

**Scope:** `packages/nextjs/` (Next.js 15 + React 19 frontend)
**Date:** 2026-04-03
**Reviewer:** Claude (automated, top-level security review)
**Severity Scale:** Critical > High > Medium > Low > Informational

---

## Executive Summary

11 actionable findings identified across the frontend codebase:
- **2 Critical** — GraphQL injection, ineffective CSP
- **4 High** — Origin check bypass, fail-open compliance, cache tampering, CSP kill-switch
- **5 Medium** — Unauthenticated RPC tokens, rate limiter bypass, memory exhaustion DoS, race condition, console.log leaks

Geographic restriction findings (VULN-002, VULN-008, VULN-012, VULN-015) are excluded — handled at the firewall layer.

The codebase demonstrates several strong security patterns (HMAC timing-safe comparison, RPC method allowlisting, no `dangerouslySetInnerHTML`, proper `.env` gitignore). The critical issues center on client-side-only enforcement of compliance controls and a GraphQL injection vector.

---

## Critical Findings

### VULN-001: GraphQL Injection via String Interpolation

| Field | Value |
|-------|-------|
| **Severity** | Critical |
| **Category** | Injection (OWASP A03) |
| **Location** | `hooks/useIndexer.ts:153-162, 257-265, 339-347` |
| **Confidence** | High |

**Description:**
All three data hooks (`useSwaps`, `useLpEvents`, `useLiquidations`) build GraphQL `where` clauses by interpolating user-controlled strings directly into the query body. The `marketId` parameter originates from URL route params at `app/market/[marketId]/page.tsx`.

**Vulnerable Code:**
```typescript
// hooks/useIndexer.ts:153-162
const whereClause = [
  chain ? `chain: "${chain.toLowerCase()}"` : "",
  buyer ? `buyer: "${buyer.toLowerCase()}"` : "",
  status ? `status: "${status}"` : "",
  marketId ? `marketId: "${marketId}"` : "",
]
  .filter(Boolean)
  .join(", ");
```

**Attack Vector:**
A crafted URL like `/market/foo") { items { id } } __schema { types { name } } #` injects arbitrary GraphQL, enabling:
- Full data exfiltration (all swaps, LP events, liquidations for any address)
- Schema introspection
- Denial of service via expensive queries

**Remediation:**
Use the existing `variables` parameter in `queryIndexer` (already supported at line 95-103) instead of string interpolation.

---

### VULN-003: CSP Provides Near-Zero XSS Protection

| Field | Value |
|-------|-------|
| **Severity** | Critical |
| **Category** | Security Misconfiguration (OWASP A05) |
| **Location** | `next.config.ts:42-43` |
| **Confidence** | High |

**Description:**
The Content-Security-Policy `script-src` directive includes both `'unsafe-eval'` and `'unsafe-inline'`, which together neutralize CSP's XSS mitigation entirely. Any injection vector (e.g., VULN-001) becomes full code execution.

**Current CSP script-src:**
```
script-src 'self' 'unsafe-eval' 'unsafe-inline' https://kairosswap.com https://*.formo.so
```

**Remediation:**
Remove `'unsafe-inline'` at minimum. Investigate if `'unsafe-eval'` can be narrowed to `'wasm-unsafe-eval'`. Longer-term: migrate to nonce-based CSP with `'strict-dynamic'`.

---

## High Findings

### VULN-004: Origin Check Bypass on Compliance Endpoint

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Category** | Broken Access Control (OWASP A01) |
| **Location** | `app/api/compliance/route.ts:199-204` |
| **Confidence** | High |

**Description:**
The origin check uses `.includes("kairosswap.com")`, which is bypassable by registering `kairosswap.com.evil.com` or `evil-kairosswap.com`.

**Vulnerable Code:**
```typescript
if (!origin?.includes("kairosswap.com")) {
  return Response.json({ error: "Forbidden" }, { status: 403 });
}
```

**Remediation:**
Parse origin as URL and check hostname with exact match or `.endsWith()`.

---

### VULN-005: Compliance Screening Fails Open on All Error Paths

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Category** | Security Misconfiguration (OWASP A05) |
| **Location** | `app/api/compliance/route.ts:220,252,298`, `utils/addressValidator.ts:77-93`, `hooks/useWalletScreening.ts:51-54` |
| **Confidence** | High |

**Description:**
Three layers of fail-open behavior: missing API key returns `compliant: true`, TRM API failure returns `compliant: true`, any exception returns `compliant: true`. A sanctioned wallet passes screening during any API degradation.

**Remediation:**
- Return `compliant: false` when API key is not configured
- Return a distinct `"unavailable"` status when TRM is down; have the client block transactions during outages
- Add alerting/monitoring for fail-open events

---

### VULN-006: sessionStorage Compliance Cache Tampering

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Category** | Broken Access Control (OWASP A01) |
| **Location** | `hooks/useWalletScreening.ts:28-38` |
| **Confidence** | High |

**Description:**
Screening results are cached in sessionStorage under `wallet_screen_{address}`. The hook trusts cached values without integrity verification.

**Attack Vector:**
```javascript
sessionStorage.setItem("wallet_screen_0xSANCTIONED", '{"compliant":true}');
```

**Remediation:**
Remove client-side caching entirely (compliance checks should run fresh each session), or sign cached values with an HMAC from the server.

---

### VULN-007: CSP Kill-Switch Exposed via `NEXT_PUBLIC_` Prefix

| Field | Value |
|-------|-------|
| **Severity** | High |
| **Category** | Security Misconfiguration (OWASP A05) |
| **Location** | `next.config.ts:3, 87` |
| **Confidence** | High |

**Description:**
`NEXT_PUBLIC_FLAG_TURN_OFF_CSP` disables all CSP headers when `"true"`. The `NEXT_PUBLIC_` prefix embeds the flag in client bundles and is unnecessary since it's only read in `next.config.ts`.

**Remediation:**
Rename to `FLAG_TURN_OFF_CSP` (drop `NEXT_PUBLIC_` prefix). Add build-time assertion for production.

---

## Medium Findings

### VULN-009: RPC Token Endpoint Unauthenticated + Token Replay

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Category** | Broken Authentication (OWASP A07) |
| **Location** | `app/api/rpc-token/route.ts`, `utils/rpcToken.ts:6-12` |
| **Confidence** | High |

**Description:**
`/api/rpc-token` has no authentication, origin check, or rate limiting. Tokens contain only an expiration timestamp (no nonce, IP binding, or session). Anyone can call the endpoint and proxy RPC calls through paid infrastructure for 5 minutes.

**Remediation:**
Add origin checking to `/api/rpc-token`. Consider binding tokens to requester IP.

---

### VULN-010: Rate Limiter Bypassed via X-Forwarded-For Spoofing

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Category** | Security Misconfiguration (OWASP A05) |
| **Location** | `app/api/rpc/[chainId]/route.ts:70-71` |
| **Confidence** | High |

**Description:**
Rate limiter keys on the first value of `x-forwarded-for`, which is attacker-controlled unless the reverse proxy strips/overwrites it.

**Remediation:**
Use a trusted header set by infrastructure, or fall back to a more reliable IP extraction method.

---

### VULN-011: In-Memory Rate Limiter Memory Exhaustion

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Category** | Denial of Service |
| **Location** | `app/api/rpc/[chainId]/route.ts:39-57` |
| **Confidence** | Medium |

**Description:**
Cleanup runs every 60s but rate windows are 10s. Attacker spoofing random `x-forwarded-for` values inserts thousands of Map entries per minute. Unbounded memory growth possible.

**Remediation:**
Cap the Map size with LRU eviction, or reduce cleanup interval to match the rate window.

---

### VULN-013: Race Condition — Wallet Usable Before Screening Completes

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Category** | Race Condition |
| **Location** | `hooks/useWalletScreening.ts:19-58` |
| **Confidence** | Medium |

**Description:**
Screening runs in a `useEffect` after wallet connects. The wallet is fully usable during the API call (up to 10 seconds). Transactions submitted before `disconnect()` cannot be reverted.

**Remediation:**
Add a `screeningInProgress` state. Expose from the hook so consuming components can disable transaction buttons until screening resolves.

---

### VULN-014: 180+ console.log Statements Leak Data in Production

| Field | Value |
|-------|-------|
| **Severity** | Medium |
| **Category** | Information Disclosure (OWASP A01) |
| **Location** | Multiple files (portfolio, leaderboard, indexer hooks, referral, compliance) |
| **Confidence** | High |

**Description:**
Wallet addresses, collateral balances, P/L data, referral IDs, and compliance results are logged to the browser console in production.

**Remediation:**
Add a webpack/compiler transform to strip console statements in production builds.

---

## Positive Observations

- No `dangerouslySetInnerHTML`, `innerHTML`, `eval()`, or `document.cookie` usage
- HMAC token verification uses `crypto.timingSafeEqual` (timing-safe)
- RPC proxy has a well-designed read-only method allowlist
- Blog/careers slugs validated with regex + path traversal protection
- Referral IDs properly validated (`/^[0-9a-zA-Z]{8}$/`) with self-referral prevention
- `.env` files properly gitignored; server secrets use non-`NEXT_PUBLIC_` prefix
- `X-Frame-Options: DENY` + `frame-ancestors: 'none'` prevent clickjacking
- HSTS configured with 2-year max-age + includeSubDomains + preload
- `react-markdown` used safely without `rehype-raw` plugin
- No external `<script>` tags loading third-party JavaScript at runtime
- CORS uses static origin mapping (not dynamic reflection)
