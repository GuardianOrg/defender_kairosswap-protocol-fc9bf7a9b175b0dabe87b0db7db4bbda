# Morpho blend oracle stack — residual risks & operating requirements

Covers the 3-market blend stack (`CumulativeIndexBorrowMorphoBlend` as `referenceRateOracle`,
`MorphoBaseRateBlendV1`/`RawMorphoBaseRateBlendV1` behind the per-side tenor wrappers) and the
operational rules for any remaining single-market Morpho references. Companion to the contract
NatSpec — this records what was *accepted* and what operations must uphold, not how the code works.

## Accepted residual: member-0 floor crossing hard-fails

The graceful below-floor exit (weight → 0 at the next poke, composite stays valid) covers members
1 and 2 only. If the **deepest** market (member 0, cbBTC/USDC) drops below its exposure floor, the
composite fails closed and the market takes the standard dead-reference wind-down (E606 → grace →
adjudicated fallback → termination). This is deliberate: member 0 is the uncapped anchor that
guarantees the blend always has real depth behind it, and a "graceful" exit of the anchor would
leave the benchmark tracking only capped minority markets.

Exploiting it requires controlling essentially the entire borrow side of cbBTC/USDC (third-party
debt is an unrecoverable donation at the dust floors), roughly 12× the cost of the single-market
variant the blend was built against — and the settlement-tx snapshot rule below defeats it anyway.

Protocol-level closure is a **persistence-gated fallback** (the invalid-oracle state must predate
the settlement transaction, so a same-tx transient repay can never select the fallback). That is a
SwapCore design item for the redeploy, not an oracle-side change.

## Closed: `createMarket` poke-window suppression (fixed at the oracle layer)

`createMarket` pokes an already-initialized reference oracle (stamping the **global** per-oracle
`lastPokes`) without taking a snapshot, and `OraclePokeLib.poke`'s same-timestamp dedup then skips
every later poke of that oracle in the same transaction — including the post-grace settlement
adjudication retry's, on a *different, pre-existing* market sharing the oracle. While the
composite failed closed on a below-floor member until a poke exiled it, that bundle
(`createMarket` + thin-member repay + `makePayment`) forced the extrapolation fallback.

Fixed in the composite (6fe6ba8c): a weighted below-floor capped member no longer invalidates
reads — every read credits it growth 1, the exact term the next poke crystallizes — so validity
is **poke-invariant** and the suppression has nothing to suppress. Regression PoC:
`ZZTransientBlendMemberFloorPokeWindowConsumed.t.sol`.

**Design rule going forward:** a reference oracle's *validity* (not just its value) must be
poke-invariant — SwapCore-initiated pokes are rate-limited and a same-tx `createMarket` can
consume the window without recording a snapshot, so no settlement path may depend on a poke
landing first. Any future oracle that heals only via poke re-opens this class. An optional
SwapCore hardening exists (force the adjudication retry's poke past the dedup) but costs bytes
in size-constrained SwapCore/Utils; enforcing the design rule at oracle review time is the
preferred control.

## Keeper requirements

1. **Poke the blend base oracle at least every `maxLiveGapSec` (24h; 4h cadence target).** Same
   ring-freshness gate as `MorphoBaseRateV1` — reads go invalid past the gap and recover only
   after a poke plus up to one window. Only the compounded parent is poked (the raw twin is a
   view over it).
2. **Poke the composite alongside it, composite first.** The composite never needs pokes for
   *validity* (reads stay valid through a below-floor capped member — see above), but poking
   is what refreshes member weights (start-of-interval sampling) and what crystallizes a
   below-floor member's exile (weight → 0) instead of leaving it read-frozen at growth 1 on a
   stale weight. SwapCore does this ordering automatically on its poke paths
   (supply/withdraw, settlement); the standalone keeper should mirror it.
3. **Snapshot every market within the settlement grace window of each expiry** (one
   `updateMarketRateIndex` any time in `[expiry, expiry + grace]`, default 14d). A snapshot at or
   after expiry makes the extrapolation fallback unreachable for that swap, which neutralizes the
   entire transient-floor attack class — including the member-0 residual — regardless of oracle
   topology.

## Single-market Morpho references (non-blend deployments)

Screen on **borrow-side concentration**, not TVL: the transient-floor attack needs one account to
control ~100% of the reference market's borrow side (others' debt is an unrecoverable donation).
A deep market with one dominant borrower is still disqualifying; a modest market with genuinely
dispersed borrowers is acceptable. Re-screen periodically — concentration drifts.

## Poke gas vs. `OraclePokeLib.POKE_GAS_LIMIT` (500k)

Mainnet-fork, cold-state measurement (Sept 2026, `ZZBlendPokeGasFork.t.sol` probe; constructed in
`setUp`, re-forked before measuring so all Morpho/IRM state is cold):

| Call | Cold gas | Budget share |
|---|---|---|
| `composite.poke()` | 134,018 | 27% |
| `baseOracle.poke()` (cold composite) | 154,077 | 31% |
| ref-then-base sequence (settlement shape) | 134,018 + 84,588 | — |

Comfortable headroom; the exile path does strictly less external work than the healthy path
measured here. Re-measure if a member is added or the stack moves to an L2 with different gas
schedules.
