# Plan: Kairos MCP server (agent tools)

Status: planned, not started. Builds on the public agent API shipped in `packages/nextjs/app/api/public/`
(`markets`, `quote`, `contracts`, `openapi.json`) and the rewritten `public/llms.txt`.

## Goal

Let any MCP-capable agent (Claude, Cursor, ChatGPT connectors, agent frameworks) discover Kairos, price a
trade, and get **unsigned** transactions for it, in a handful of well-described tool calls. The server never
holds keys and never sends transactions: it returns calldata the agent's own wallet signs.

## Shape

- **One package, two transports.** `packages/mcp/` (TypeScript, `@modelcontextprotocol/sdk`):
  - **Remote (primary):** Streamable HTTP at `https://kairosswap.com/api/mcp`, served by a Next.js route that
    mounts the same server. Remote MCP is what Claude/ChatGPT connectors and registries expect; there's nothing
    to install.
  - **Local:** `npx @kairosswap/mcp` over stdio, for desktop clients and self-hosters. Optional
    `KAIROS_RPC_URL` makes it verify quotes on-chain itself instead of trusting our API.
- **Tools are thin wrappers over `/api/public/*`.** One source of truth for pricing (`utils/agentApi/`), so an
  MCP quote, an API quote and an in-app quote can't drift. New logic goes into the API first, then gets
  wrapped by a tool.
- Every tool is read-only (`readOnlyHint: true`): building calldata changes nothing on-chain.

## Tools

| Tool | Backed by | Status |
|---|---|---|
| `list_markets(chainId?)` | `GET /api/public/markets` | API exists |
| `get_market(marketId)` | `/markets`, filtered | API exists |
| `quote_swap(marketId, notional, account?, slippage?)` | `GET /api/public/quote` | API exists |
| `build_open_swap(marketId, notional, account, slippage?)` | `/quote` → `transactions[]` with calldata | API exists |
| `get_contracts(chainId?)` | `GET /api/public/contracts` | API exists |
| `get_positions(account)` | **new** `GET /api/public/positions?account=`: indexer `swapss` + on-chain `getSwapNetAmount` | to build |
| `get_position_health(swapId)` | **new** `GET /api/public/positions/{swapId}`: net value, collateral, distance to liquidation, time to maturity | to build |
| `build_early_exit(swapId, account, minExitAmount?)` | **new** `GET /api/public/build/exit`: previews payout, sets `minExitAmount` from tolerance | to build |
| `build_settle(swapIds[])` | **new** `GET /api/public/build/settle`: `makePayment`, mature swaps only | to build |
| `quote_fixed_rate_loan(asset, amount, termDays, collateral?)` | **new** `GET /api/public/loan-quote`: reuses `utils/fixedRateLoan/quote.ts` | to build, phase 2 |
| `build_fixed_rate_loan(...)` | router `openFixedRateLoan`; needs Aave credit delegation + collateral permit signatures | phase 2 |
| LP tools (`quote_supply`, `build_supply`, `build_withdraw`) | `Views.previewSupply` / `previewWithdraw` | phase 3, if wanted |

Tool descriptions carry the same guardrails as `llms.txt`: listed markets only, max loss = `totalIn`,
liquidation trigger, US/restricted-territory exclusion, and "never submit with disabled bounds".

## Guardrails in the server

- Refuse unlisted/retired markets (already enforced by `/quote`).
- Always fill slippage bounds; cap tolerances at 1,000 bps (as the API does).
- Surface `executable: false` + `warnings` prominently; `build_*` refuses when warnings are present.
- `build_*` requires `account`, so calldata is bound to the signer and the signer is TRM-screened.
- Rate limit per IP on the remote server (shares the API limiter), plus a per-session limit.

## Phases

### Phase 1: read + open (about 2–3 days)
- [x] Scaffold `packages/mcp/` (SDK 1.30.1, zod 4 schemas, `src/server.ts`, one `ApiClient` interface with
      an HTTP implementation for stdio and an in-process one for the hosted route).
- [x] Tools: `list_markets`, `get_market`, `quote_swap`, `build_open_swap`, `get_contracts`.
- [x] Remote transport route `app/api/mcp/route.ts` (Streamable HTTP, stateless, JSON; GET/DELETE 405).
      Tools call the `/api/public` handlers in-process with the caller's headers, so limits and TRM
      screening key on the real caller.
- [x] stdio bin (`kairos-mcp`, esbuild → `dist/stdio.js`). `npx` waits for the npm publish in phase 3.
- [x] Tests: real MCP client over the in-memory transport + raw JSON-RPC over HTTP (`pnpm mcp:test`);
      CI runs typecheck, tests and the bin build.
- [ ] Manual check in MCP Inspector and Claude Desktop against the dev deploy
      (`https://dev.kairosswap.com/api/mcp`), then mainnet once on `main`.

### Phase 2a: manage positions (shipped with phase 1, PR #1450)
- [x] API: `/api/public/positions` (indexer list + on-chain enrichment; `swapIds` bypasses the indexer),
      `/position?swapId=`, `/build-exit`, `/build-settle`. Query params rather than path segments keep the
      MCP `ApiClient` to one shape.
- [x] Tools: `get_positions`, `get_position_health`, `build_early_exit`, `build_settle`.
- [x] Exit floor from `getBuyerSettlementValue` (conservative while open, so ≤ the exit's payout), and the
      exit simulated from the owner; E415 returns `blockingSwapIds` (indexer: same market, open, matured).
- [x] Settle: only matured ids are built; the rest come back as `skipped`; simulated before returning.
- [ ] Fork test: open → health → exit/settle round-trip on an anvil mainnet fork (needs a mainnet RPC;
      the dev sandbox had none).

### Phase 2b: fixed-rate loans (shipped in PR #1450)
- [x] API: `/api/public/loan-options`, `/loan-quote`, `/build-loan` (mainnet: the router is mainnet-only).
      The quote reuses the app's math (`utils/aave/math.ts`: `hedgedNotional` solve, `positionAfter`,
      `requiredCollateralTokens`, `protectionBand`) and prices every swap through the shared `priceSwap`
      (`utils/agentApi/pricing.ts`, also behind `/quote`), so a loan's swap is priced like any other.
- [x] Tools: `list_loan_options`, `quote_fixed_rate_loan`, `build_fixed_rate_loan` (server 0.3.0).
- [x] **Authorization by transactions, not EIP-712** (changed from the earlier sketch). `build-loan` returns
      the collateral `approve` and Aave `approveDelegation` only if still needed, then `openFixedRateLoan`
      with empty signatures; the router then checks the allowances (the app's smart-wallet path). It works
      for every wallet type and keeps every tool's output a plain transaction list.
- [x] minHealthFactor = 97% of the projected health factor, floored at 1.01 (as the app). Blocking
      warnings: health factor < 1.01, over Aave LTV, collateral balance, Aave reserve unavailable, swap
      preflight (liquidity, minimum). TRM-screened, since it opens a position.
- [x] The router call is simulated when no approval is pending; otherwise `simulated: false` and the
      agent builds again after the approvals confirm.
- [ ] Fork test: approve → delegate → openFixedRateLoan on an anvil mainnet fork (with the 2a round-trip).

### Phase 3: distribution (about 1–2 days, mostly listings)
- [ ] Publish `@kairosswap/mcp` to npm.
- [ ] `server.json` + publish to the official MCP Registry (`io.github.kairosswap/kairos-mcp`).
- [ ] List on Smithery, mcp.so and Glama; link from `llms.txt`, `/learn` and docs.kairosswap.com.
- [ ] Add `/.well-known/mcp.json`, pointing at the remote endpoint, for discovery.
- [ ] Coinbase AgentKit action provider and an ElizaOS plugin as thin wrappers over the same API.
- [ ] Tag MCP/API traffic (`client` param or User-Agent) through `/api/kx/track` to measure agent volume.

## Decisions needed before Phase 1

1. ~~**Compliance gating.**~~ **Decided: TRM-screen the account.** `/api/public/quote` screens `account` with
   the app's own rules (`utils/trmScreening.ts`, shared with `/api/compliance`) before returning calldata.
   It fails closed and caches verdicts per address, with a 10/min/IP budget on screened requests.
   Every `build_*` tool inherits this by requiring `account`; new `build` endpoints must call
   `screenAgentAccount` the same way.
2. **Hosting.** Serve the remote MCP from the Next.js app (simplest; shares limiter and env) or as its own
   service. Recommendation: Next.js route first.
3. **Scope of LP tools** (phase 3): include or leave to the app?
4. **npm scope / registry namespace:** `@kairosswap/mcp`, `io.github.kairosswap/kairos-mcp`.

## Phase 2 decisions (made)

1. **Blocked wallets can exit and settle.** Screening applies to opening only (`/quote` with `account`, and
   `build_fixed_rate_loan` in 2b). Refusing an exit would trap the owner's funds, and settlement is
   permissionless anyway.
2. **Loans split out** as 2b (now shipped): the signature flow and Aave health-factor handling were the riskiest part; on-chain approvals replaced the signature flow.
3. **Positions come from the indexer**, with `swapIds` as the on-chain fallback when it is down or behind.

