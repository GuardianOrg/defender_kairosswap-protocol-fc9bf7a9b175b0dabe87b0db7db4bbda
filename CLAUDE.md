# CLAUDE.md - KairosSwap Development Guide

> Context for AI assistants working on KairosSwap. Design is themeable - see ACTIVE THEME below.

## Git Workflow Rules

- **NEVER push directly to `dev` or `main`** — always create a feature branch and open a PR
- All branches should follow the pattern: `feat/...`, `fix/...`, `chore/...`

## AWS Profile

- **All AWS CLI commands MUST use `--profile kairos`** unless explicitly told otherwise
- The kairos AWS profile contains the correct credentials for EC2, secrets, etc.
- EC2 indexer: `98.95.149.27` (us-east-1), key file `~/.ssh/kairos-ec2.pem`

## Project Overview

**KairosSwap** - DeFi protocol for on-chain interest rate swaps.
- Trade interest rate movements with leverage
- Hedge interest rate risk  
- Lock in fixed yields

## Tech Stack (Fixed)

- Scaffold-ETH 2 monorepo
- Next.js 15 + React 19 (App Router)
- Tailwind CSS v4
- DaisyUI 5 component library
- wagmi/viem for wallet connections
- Hardhat + Foundry for smart contracts

## File Structure

```
packages/
├── hardhat/           # Solidity contracts
├── indexer/           # Ponder blockchain indexer (GraphQL, PostgreSQL) — NEW
├── api/               # Express REST API (MySQL, Elastic Beanstalk)
├── mcp/               # MCP server for AI agents (@kairosswap/mcp): stdio bin + hosted at /api/mcp
├── sdk/               # Public TypeScript SDK (@kairosswap/sdk) + React hooks; published to npm on `sdk-v*` tags
└── nextjs/
    ├── app/           # Pages (page.tsx, portfolio/, leaderboard/)
    ├── components/    # React components
    ├── hooks/         # Custom hooks
    ├── utils/         # Helpers
    └── styles/
        └── globals.css
```

### Indexer (`packages/indexer/`)

- Framework: **Ponder** (blockchain event indexer)
- Database: AWS RDS PostgreSQL 16 (`kairos_indexer_dev`, `kairos_indexer_prod`)
- Exposes a **GraphQL API** at port `42069` locally; `/info` reports the running commit, image digest, colour, schema and per-chain lag (HTML for browsers, JSON otherwise), `/ready` and `/status` are Ponder's built-ins
- Deployed to ECS Fargate; queried by the frontend via `NEXT_PUBLIC_INDEXER_URL` (default: `https://idxdev.kairosswap.com/graphql`)
- Key files: `ponder.config.ts` (chains/contracts/database), `ponder.schema.ts` (DB schema), `src/index.ts` (event handlers), `scripts/entrypoint.sh` (schema validation)
- **Blue/green deploys** at two levels. (1) Stack level: two long-lived stacks, `blue` (ECS service `kairos-indexer-prod`) and `green` (`kairos-indexer-dev`), each with its own database — see `packages/indexer/deploy/colors.json` and `packages/indexer/RELEASE.md`. `idx.kairosswap.com` routes to the LIVE colour (SSM `/kairos/indexer/live`), `idxdev.kairosswap.com` to the standby. A push to `dev` deploys to the standby (`.github/workflows/indexer-standby.yml`); a push to `main` promotes by swapping the two ALB host rules (`indexer-promote.yml`) — no build, no re-index, `rollback` swaps back. Each colour's ECS task definition is rendered from `packages/indexer/deploy/taskdef.template.json` (env vars, secret references, roles, health check); promotion requires the running revision to match what `main` renders, so runtime config changes go through the template, never the console. (2) Schema level, inside a stack: each deploy writes to `deploy_<8charsha>` and atomically swaps a stable `views.*` schema once backfill completes; names are validated in the container entrypoint and a deploy with a missing or malformed schema env var fails closed.
- **Old deploy schemas are not auto-pruned.** Run `ponder db prune` against the target database periodically to GC them.
- **What the indexer watches is generated.** `watchlist.generated.ts` lists the listed and retired markets (market alerts fire only for these), the oracles of those markets and of every row in `packages/hardhat/tasks/prodMarkets.config.ts` down to each wrapper's downstream, and the order books' governance and index sources. Rerun `pnpm indexer:watchlist` after changing `market_whitelist.ts`, `prodMarkets.config.ts`, an order book list in `abis/`, or a wrapper's downstream; `pnpm indexer:watchlist:check` runs in CI. Never hand-add an oracle address to an ABI file.
- Address fields stored via `t.text()` are NOT auto-lowercased — be careful with case when querying

## Testing

### Running Tests

From the **project root**:

```bash
pnpm test                   # Hardhat contract tests (Mocha/Chai)
pnpm test:foundry           # Foundry/Forge tests
pnpm test:foundry:verbose   # Forge tests with -vvv trace output
pnpm test:all               # Both Hardhat + Foundry
```

From `packages/hardhat/`:

```bash
pnpm test                   # REPORT_GAS=true hardhat test --network hardhat
pnpm test:foundry           # forge test
pnpm test:foundry:gas       # forge test --gas-report (outputs to .gas-report)
pnpm test:foundry:sizes     # forge build --sizes (outputs to .contract-sizes)
```

### Test Infrastructure by Package

| Package | Framework | Status |
|---------|-----------|--------|
| **hardhat** | Mocha/Chai + Foundry/Forge | 21 test files, active |
| **lambdas** | Per package (crank_oracles, get_swap_market_data, viper_triage: Jest/ts-jest; keeper: node:test via tsx, `npm test`) | Only `keeper/*.test.ts` runs in CI (`lint.yaml`) |
| **nextjs** | None | No tests |
| **api** | None | No tests |
| **mcp** | node:test via tsx | `pnpm mcp:test` (runs in CI with typecheck + bin build) |
| **sdk** | Vitest | `pnpm sdk:test` (runs in CI with typecheck, build + publint/attw) |
| **indexer** | None | No tests |

### Hardhat Test Details

- **Location**: `packages/hardhat/test/` (top-level + `contract/` + `gas/` subdirs)
- **Timeout**: 120 seconds (configured in `hardhat.config.ts` mocha section)
- **Gas reporting**: Enabled via `REPORT_GAS=true` env var
- **Coverage**: `solidity-coverage` installed, run via `coverage` network profile
- **Key test areas**: swap lifecycle, liquidation, pool accounting invariants, slippage protection, early exit, admin controls, oracle adapters, protocol fees

### Foundry Test Details

- **Location**: `packages/hardhat/test/` (shared with Hardhat tests) + Forge-specific files
- **Config**: `packages/hardhat/foundry.toml`
- **Verbose mode**: Use `-vvv` flag for stack traces on failures

### CI/CD (`.github/workflows/lint.yaml`)

On push/PR to `main` or `dev`:
1. Compile contracts, start hardhat node, deploy, run `pnpm test`
2. Separate Foundry job: `forge test -vvv` + gas report
3. Lint: `pnpm hardhat:lint` + `pnpm next:lint` + `pnpm next:check-types`
4. Independent `contract-sizes.yaml` workflow: `pnpm hardhat:size-check` runs `hardhat size-contracts` in strict mode (`CONTRACT_SIZER_STRICT=true`) and fails if any contract exceeds the EIP-170 (24 KiB deployed) / EIP-3860 (48 KiB init) limits. It reports as its own status check, so leaving it off the required-checks list keeps force merge possible.

### Testing Rules

- Always run `pnpm test` after modifying Solidity contracts
- For gas-sensitive changes, compare gas reports before and after
- If adding new contract functionality, add tests in the appropriate `test/` subdirectory
- CI must pass before merging — fix failing tests, don't skip them
- For new Solidity tests, prefer writing Foundry tests (unless the test is a simple addition to an existing Hardhat test)

## Review Guidelines

### Smart Contracts (Solidity)
- Flag any unchecked arithmetic that could overflow/underflow
- Verify access control on all state-changing functions
- Check for reentrancy vulnerabilities
- Ensure events are emitted for all state changes
- Validate that external calls follow checks-effects-interactions pattern
- Flag hardcoded addresses or magic numbers without constants

### Frontend (Next.js / React)
- Use DaisyUI component classes — no raw HTML elements for UI
- Use semantic color classes — never hardcoded hex colors
- Ensure components are mobile responsive
- Check for proper error handling on wallet interactions and contract calls
- Verify wagmi/viem hooks are used correctly (not raw ethers.js or web3.js)

### General
- No secrets, private keys, or API keys in code
- No console.log left in production code
- Prefer editing existing files over creating new ones
- Flag unused imports and dead code
- Ensure TypeScript types are correct — no `any` without justification

---

# 🎨 ACTIVE THEME: Aurora (locked; the only live theme)

**Kairos is on Aurora.** The theme switcher was removed and `<html data-style-theme="aurora">` is pinned in `app/layout.tsx` (see the note in `styles/theme.ts`). `blueprint` and `kairos-v0` are DORMANT: their CSS and components are still on disk but unused. **Never design anything new (site UI, social cards, banners, marketing images, decks) in Blueprint or kairos-v0.** All brand work uses Aurora.

## Theme: `aurora`

### Colors (source of truth: `styles/theme.ts` → `palettes.aurora`, `styles/globals.aurora.css`)
```css
--color-primary: #00ffc8 (teal, dark) / #00C9A7 (light)
--color-accent:  #00d4ff (dark) / #00A3E0 (light)
--color-base-100: #08090E (dark) / #F7F7FA (light)
--color-base-200: #0E1018 (dark) / #EDEDF2 (light)
--color-base-300: #161822 (dark) / #E0E0E8 (light)
--color-success: #34D399 (dark) / #10B981 (light)
--color-warning: #FBBF24 (dark) / #F59E0B (light)
--color-error:   #F87171 (dark) / #EF4444 (light)
gradient: #00ffc8 → #00A3E0 (headline accents, logo)
```

### Style Rules
- **Look:** dark near-black base, soft blurred teal/blue gradient orbs, faint grid + noise, glassy cards (`rgba(255,255,255,0.03)` fill, 8% white border), pill chips
- **Fonts:** Instrument Serif for headlines and the "Kairos" wordmark (italic + teal→blue gradient for the accent phrase), DM Sans for body, Space Mono for data/labels/URLs
- **Wordmark:** hourglass mark (`public/logo.svg`, teal→cyan gradient) + "Kairos" in Instrument Serif
- **CSS file:** `styles/globals.aurora.css`
- **Hero:** `components/heroes/KairosV1Hero.tsx`; page decorations: `components/pageDecorations/AuroraPageDecorations.tsx`
- **Brand reference image:** `public/thumbnail.png` (OG/social card). Match it for any off-site brand asset

## Component Patterns (All Themes)

### Hero Section
```tsx
<section className="hero min-h-[60vh] bg-base-100">
  <div className="hero-content text-center">
    <div className="max-w-2xl">
      <h1 className="text-5xl font-bold">Interest Rate Swaps</h1>
      <p className="py-6 text-base-content/70">
        Trade rates. Hedge risk. Maximize yield.
      </p>
      <div className="flex gap-4 justify-center">
        <button className="btn btn-primary btn-lg">Launch App</button>
        <button className="btn btn-outline btn-lg">Learn More</button>
      </div>
    </div>
  </div>
</section>
```

### Stats Row
```tsx
<div className="stats stats-vertical lg:stats-horizontal shadow bg-base-200 w-full">
  <div className="stat">
    <div className="stat-title">Total Value Locked</div>
    <div className="stat-value text-primary">$4.2M</div>
  </div>
  <div className="stat">
    <div className="stat-title">24h Volume</div>
    <div className="stat-value">$892K</div>
  </div>
  <div className="stat">
    <div className="stat-title">Max APY</div>
    <div className="stat-value text-success">12.5%</div>
  </div>
</div>
```

### Market Card
```tsx
<div className="card bg-base-200 hover:bg-base-300 transition-colors">
  <div className="card-body">
    <div className="flex justify-between items-center">
      <h3 className="card-title">USDC Market</h3>
      <span className="badge badge-primary">Live</span>
    </div>
    <div className="grid grid-cols-2 gap-4 mt-4">
      <div>
        <p className="text-sm text-base-content/60">Fixed Rate</p>
        <p className="text-xl font-bold text-success">8.5%</p>
      </div>
      <div>
        <p className="text-sm text-base-content/60">Variable Rate</p>
        <p className="text-xl font-bold">6.2%</p>
      </div>
    </div>
  </div>
</div>
```

---

## Universal Rules (All Themes)

### ✅ Always
- Use DaisyUI component classes (btn, card, stat, badge)
- Use semantic colors (text-success, text-error, bg-primary)
- Dark mode as default
- Mobile responsive

### ❌ Never
- Hardcode hex colors (use CSS variables)
- Mix component libraries
- Use light mode as default
- Forget hover/focus states

---

## Quick Reference

| Component | Class |
|-----------|-------|
| Button | `btn btn-primary` |
| Card | `card bg-base-200` |
| Stats | `stats` + `stat` |
| Input | `input input-bordered` |
| Badge | `badge badge-{color}` |
| Loading | `loading loading-spinner` |

---

*Theming is locked to Aurora. There is no theme toggle. See `styles/theme.ts` for how to revive switching.*

## Workflow Orchestration

1. Plan Mode Default
- Enter plan mode for ANY non-trivial task (3+ steps or architectural decisions)
- If something goes sideways, STOP and re-plan immediately – don't keep pushing
- Use plan mode for verification steps, not just building
- Write detailed specs upfront to reduce ambiguity

2. Subagent Strategy
- Use subagents liberally to keep main context window clean
- Offload research, exploration, and parallel analysis to subagents
- For complex problems, throw more compute at it via subagents
- One task per subagent for focused execution

3. Self-Improvement Loop
- After ANY correction from the user: update `tasks/lessons .md` with the pattern
- Write rules for yourself that prevent the same mistake
- Ruthlessly iterate on these lessons until mistake rate drops
- Review lessons at session start for relevant project

4. Verification Before Done
- Never mark a task complete without proving it works
- Diff behavior between main and your changes when relevant
- Ask yourself: "Would a staff engineer approve this?"
- Run tests, check logs, demonstrate correctness

5. Demand Elegance (Balanced)
- For non-trivial changes: pause and ask "is there a more elegant way?"
- If a fix feels hacky: "Knowing everything I know now, implement the elegant solution"
- Skip this for simple, obvious fixes – don't over-engineer
- Challenge your own work before presenting it

6. Autonomous Bug Fixing
- When given a bug report: just fix it. Don't ask for hand-holding
- Point at logs, errors, failing tests – then resolve them
- Zero context switching required from the user
- Go fix failing CI tests without being told how

Task Management

1. **Plan First**: Write plan to `tasks/todo .md` with checkable items
2. **Verify Plan**: Check in before starting implementation
3. **Track Progress**: Mark items complete as you go
4. **Explain Changes**: High-level summary at each step
5. **Document Results**: Add review section to `tasks/todo .md`
6. **Capture Lessons**: Update `tasks/lessons .md` after corrections

## Core Principles

- **Simplicity First**: Make every change as simple as possible. Impact minimal code.
- **No Laziness**: Find root causes. No temporary fixes. Senior developer standards.
- **Minimal Impact**: Changes should only touch what's necessary. Avoid introducing bugs.
- **Single Source of Truth**: A config (allowlists, chain lists, addresses, eligibility rules, rates, flags) lives in exactly ONE place, and every use case imports it: the app, lambdas, indexer, API, scripts and tests. Never copy it, hard-code a subset of it, or keep a parallel list "for this one consumer". If a consumer needs a different view, derive it from the source with a helper next to the config. Examples: `packages/nextjs/market_whitelist.ts` (what the app lists), `packages/nextjs/krystals_config.ts` (what earns Krystals, by chain then market).
