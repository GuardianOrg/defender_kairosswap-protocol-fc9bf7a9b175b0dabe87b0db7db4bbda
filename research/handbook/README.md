# KairosSwap Pricing Handbook

> Distilled, shareable knowledge behind the pricing models — the *decided* layer on top of the
> `research/` lab. Written to be read, challenged, and revised by the team.
>
> **Status:** scaffold — being written. Nothing here is authoritative until a section is marked complete.

This handbook is the decided layer: the assumptions, decisions, and limitations behind the
pricing models, written down so they can be challenged and revised — not the trial-and-error
trail that produced them (that stays in the lab; [research/CLAUDE.md](../CLAUDE.md) draws
the lab-vs-spec line). It is written for a reader six months from now — including us — who
needs to know what the models do, why, and what would change our minds.

## How to read this

Start with [shared/overview.md](shared/overview.md) — the frame everything else assumes:
what we price, the goals and their priority order, how models are judged, and the rate
conventions. Then go to the market you care about under `protocols/`: `protocol.md` for how
the underlying market works, `data.md` for its datasets, `methodology.md` for how we price
it, `decisions.md` for what we chose and when to reopen it. `shared/` holds only what is
cross-market *and* decided; everything model-specific lives at the market leaf, even where
two markets currently look similar.

## Index

### Shared (protocol-agnostic — only what is cross-market AND decided)
- [Overview](shared/overview.md) — the frame: what we price, what we are, how we judge, conventions, scope
- [Kairos Architecture](shared/architecture.md) — pointer map: contracts, lambdas, data flow, controls inventory

### Protocols (the working docs — one leaf per market)
- **Aave** → Mainnet → [USDC](protocols/aave/mainnet/usdc/) — [protocol](protocols/aave/mainnet/usdc/protocol.md) · [data](protocols/aave/mainnet/usdc/data.md) · [methodology](protocols/aave/mainnet/usdc/methodology.md) · [decisions](protocols/aave/mainnet/usdc/decisions.md)
- **Morpho** → Mainnet → [cbBTC/USDC](protocols/morpho/mainnet/cbbtc-usdc/) — [protocol](protocols/morpho/mainnet/cbbtc-usdc/protocol.md) · [data](protocols/morpho/mainnet/cbbtc-usdc/data.md) · [methodology](protocols/morpho/mainnet/cbbtc-usdc/methodology.md) · [decisions](protocols/morpho/mainnet/cbbtc-usdc/decisions.md)

## Structure

```
handbook/
├── shared/
│   ├── overview.md              the frame (+ how we judge, definitions & conventions)
│   └── architecture.md          pointer map + controls inventory
└── protocols/<protocol>/<chain>/<market>/
    ├── protocol.md              addresses, IRM mechanics + params, verification
    ├── data.md                  validated datasets, ranges, caveats, EDA
    ├── methodology.md           THIS market's model construction & calibration
    └── decisions.md             decision register (incl. Proposed gates/rollout)
```

<!-- A shared methodology gets extracted only if/when multiple markets' constructions
     demonstrably converge — same promote-don't-merge rule as the code. -->

<!-- Adding a new market = new leaf under protocols/. Nothing else moves. -->
