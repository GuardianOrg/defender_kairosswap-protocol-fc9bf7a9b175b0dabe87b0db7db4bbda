# @kairosswap/mcp

MCP server for [KairosSwap](https://kairosswap.com), the on-chain interest rate swap protocol on Ethereum mainnet. It lets an AI agent find markets, price a swap and get the **unsigned** transactions to open it. The server never holds keys and never sends anything: the agent's own wallet signs.

## Tools

Twelve tools, all read-only (`readOnlyHint`).

| Tool | What it does |
|---|---|
| `list_markets` | Live markets: direction, token, term, leverage, fixed rate, floating rate now, available notional. Filter by `token` or `direction`. |
| `get_market` | Full detail for one market (fees, liquidation and early-exit parameters, pool state). |
| `quote_swap` | Price-only quote for a notional: fixed rate, fees, exact `totalIn`, `maxLoss` / `maxGain` / `maxReturn`, warnings. No account needed. |
| `build_open_swap` | Unsigned transactions to open the swap for `account`, in order: only the approvals needed (including USDT's `approve(0)` reset), then `buySwap` with slippage bounds. The account is wallet-screened first. Refuses quotes that would revert. |
| `get_contracts` | Contract addresses and roles; ABIs on request. |
| `get_positions` | An account's open swaps with value, unrealized P&L, time to maturity, liquidation health (`risk`, `liquidationSide`) and available actions. Cursor-paged. `swapIds` reads specific swaps on-chain when the indexer is behind. |
| `get_position_health` | One swap's state, value, collateral used by the accrued loss, cushion before liquidation and gain-cap usage. |
| `build_early_exit` | Unsigned `exitSwapEarly` with a minimum payout under a conservative estimate, simulated from the owner. E415 returns `blockingSwapIds` to settle first. Not screened: exits only return the owner's funds. |
| `build_settle` | Unsigned, permissionless `makePayment` for matured swaps; ids not yet matured or already settled come back as `skipped`. |
| `list_loan_options` | Fixed-rate Aave loan assets, terms, indicative fixed rates, Aave's variable APR, and accepted collateral with LTV / liquidation threshold. |
| `quote_fixed_rate_loan` | Prices a loan: fixed rate, notional solved so the whole new debt is hedged, borrowed / received, protection band, and with `account` (or collateral, for a new loan) the Aave health factor after and suggested collateral per risk preset. `mode: "hedge"` fixes existing Aave debt; its health figures need `account`. |
| `build_fixed_rate_loan` | Unsigned collateral `approve` and Aave `approveDelegation` (only if needed), then `openFixedRateLoan`. On-chain approvals instead of EIP-712 signatures, so it works for any wallet. Wallet-screened; refuses unsafe loans (HF < 1.01, over LTV). |

Every tool wraps the public API (`/api/public/*`, spec at https://kairosswap.com/api/public/openapi.json), so MCP, API and in-app quotes always agree.

## Connect

**Remote (hosted, nothing to install):** `https://kairosswap.com/api/mcp` (Streamable HTTP, stateless). It goes live once this package reaches `main`; `dev` deploys serve it at `https://dev.kairosswap.com/api/mcp`.

```bash
# Claude Code
claude mcp add --transport http kairosswap https://kairosswap.com/api/mcp
```

Claude (claude.ai / Desktop): Settings → Connectors → Add custom connector → `https://kairosswap.com/api/mcp`.

```json
// Cursor / other clients (mcp.json)
{ "mcpServers": { "kairosswap": { "url": "https://kairosswap.com/api/mcp" } } }
```

Clients that only speak stdio can bridge the remote endpoint: `npx mcp-remote https://kairosswap.com/api/mcp`.

Agent-facing docs point here: `llms.txt` ("How to connect", "MCP server"), `llms-full.txt` and the OpenAPI description all lead with this endpoint.

**Local (stdio):** not published to npm yet (phase 3). From this repo:

```bash
pnpm mcp:build
claude mcp add kairosswap -- node /path/to/protocol/packages/mcp/dist/stdio.js
```

`KAIROS_API_URL` points the stdio server at another deploy, e.g. `http://localhost:3000` to test against a local app.

## Guardrails

- Only listed markets; retired and unlisted ones are refused by the API.
- Slippage bounds are always filled (tolerances capped at 1,000 bps).
- `build_open_swap` requires `account`, so calldata is bound to the signer, and the API TRM-screens that account (`403 ACCOUNT_BLOCKED`, fail-closed `503`).
- On the hosted endpoint, the tools call the API handlers in-process with the caller's own headers, so per-IP limits (60/min, 10/min with `account`) and screening apply to the real caller.
- Not available to US persons or restricted territories: see https://kairosswap.com/terms.

## Develop

```bash
pnpm mcp:check-types
pnpm mcp:test      # node:test via tsx: real MCP client over the in-memory transport, API stubbed
pnpm mcp:build     # esbuild → dist/stdio.js
```

The package is consumed by `packages/nextjs` as TypeScript source (`transpilePackages`). The Next app depends only on this package, never on the MCP SDK directly, so the SDK's zod 4 stays out of the app's dependency graph.

Roadmap: `tasks/plan-agent-mcp-server.md`.
