# KairosSwap

**On-chain interest rate swaps.** KairosSwap is a DeFi protocol for trading interest rate movements. Take leveraged positions on rates, hedge interest rate risk, or lock in a fixed yield.

- **Trade** — go long or short interest rate movements with leverage
- **Hedge** — offset variable-rate exposure from lending/borrowing positions
- **Fix** — swap a floating yield for a fixed one

## Repository Layout

This is a pnpm monorepo:

| Package | Description |
|---------|-------------|
| `packages/hardhat` | Solidity contracts (SwapCore, pools, oracles) + Hardhat & Foundry tests |
| `packages/nextjs` | Web app — Next.js 15 / React 19, Tailwind + DaisyUI, wagmi/viem |
| `packages/indexer` | Ponder blockchain indexer exposing a GraphQL API (PostgreSQL) |
| `packages/api` | Express REST API (MySQL) |
| `packages/lambdas` | Oracle & keeper lambdas (rate posting, market data) |

## Running the App

Requires [Node >= 20.18.3](https://nodejs.org/en/download/) and [pnpm](https://pnpm.io/installation).

```bash
pnpm install

# Terminal 1 — local chain
pnpm chain

# Terminal 2 — deploy contracts to the local chain
pnpm deploy

# Terminal 3 — start the web app
pnpm start
```

The app runs at `http://localhost:3000`.

Optionally, run the indexer (`pnpm indexer:dev`, GraphQL at `http://localhost:42069`) and the REST API (`pnpm api:dev`) alongside it.

## Testing

```bash
pnpm test                                    # Hardhat contract tests (Mocha/Chai), from the root

cd packages/hardhat
pnpm test:foundry                            # Foundry/Forge tests
pnpm test:all                                # both
```

## Contributing

- Never push directly to `dev` or `main` — branch (`feat/...`, `fix/...`, `chore/...`) and open a PR.
- CI runs contract tests, Foundry tests, lint, and type checks on every PR; all checks must pass before merging.
- New contract functionality must ship with tests in the same PR.
