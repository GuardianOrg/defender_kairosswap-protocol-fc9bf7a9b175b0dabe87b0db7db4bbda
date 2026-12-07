# Morpho supply index — operating the ratchet

Operating guidance for a Morpho Blue supply stack built on
`contracts/v1.1/oracles/cumulativeIndex/CumulativeIndexSupplyMorpho.sol`. The figures come from
`test-foundry/v1.1/MorphoSupplyRatchet.t.sol`, which re-measures them in CI; when this page and a
test disagree, the test is right.

The stack is:

```
                          ┌─ (reference slot, read directly) ───────────────┐
CumulativeIndexSupplyMorpho ─┤                                              ├─ SwapCore
                          └─ MorphoSupplyBaseRateV1 ─┬─ wrapper (fixed) ────┘
                                                     └─ RawMorphoBaseRateV1 ─ wrapper (floating)
```

**The adapter and the base-rate oracle are leg-bound to each other.** The adapter advertises
`IMorphoSupplyIndexSource` over ERC-165; `MorphoSupplyBaseRateV1` requires it and
`MorphoBaseRateV1` (the borrow oracle) rejects it, so neither can be wired to the other's source.
This replaced an earlier backstop — the borrow oracle's high-water guard used to catch the
mis-wire as a side effect of the supply index rolling back on bad debt, which the ratchet
eliminated.

## What has to be operated, and why

Morpho's supply share ratio is a total-return measure: bad-debt socialization cuts
`totalSupplyAssets` while shares stay outstanding. The adapter reports the interest component only,
by holding its checkpoint through a material decrease and re-anchoring to the post-loss ratio.

The cost is that interest accruing inside the poke interval containing the write-down is netted
against the loss and never recorded. Absent a material loss nothing is discarded — the re-anchor
branch is the only one that drops growth, and it requires a fall past `REBASE_TOLERANCE_WAD`
(1e-6). So this page is about one rare event, not steady-state behaviour.

The discarded span runs from the **last poke before** the write-down to the **first poke after** it:

```
      last poke ────────── loss ────────── next poke
      └─── front half ───┘ └─── back half ───┘
              both are discarded
```

## Keeper: close the back half

A keeper watching Morpho Blue's `Liquidate` event for the market id, firing on
`badDebtAssets > 0`, and calling `adapter.poke()` in response collapses the back half to one
block. The event carries the bad-debt amount directly, so no state diffing is needed.

`poke()` is deliberately unthrottled: `Admin.pokeMinSpacingSec` gates `OraclePokeLib`'s
opportunistic pokes, not direct calls, and `OraclePokeLib` already dedups per block. A keeper can
therefore checkpoint on demand at any cadence. **Do not add a spacing check to `poke()`** — it
would cap every caller at the protocol cadence and remove this mitigation.

The front half is irreducible: the event is unpredictable, so no keeper can poke ahead of it. It is
bounded only by routine cadence, which means the keeper supplements a cadence rather than
replacing one.

## Cadence: bound the front half

Expected front half is half the routine poke interval. At a 4.24% supply rate one hour of interest
is ~4.84 ppm, and the error a swap sees annualises inversely with tenor:

| Tenor | 1h routine | 1h + keeper | 15 min + keeper |
|---|---|---|---|
| 1 day | 17.7 bp | ~8.8 bp | ~2.2 bp |
| 7 days | 2.5 bp | ~1.3 bp | ~0.3 bp |
| 30 days | 0.59 bp | ~0.3 bp | ~0.07 bp |

Only swaps whose term spans the event are affected, and the level shortfall does not compound into
per-swap error: settlement prices off `expiryIndex / entryIndex`, so past events cancel.

Two thresholds worth sizing against:

- **The floating leg's high-water clamp.** `RateIndexLib.update()` clamps a decrease up to the
  last recorded index. Every SwapCore path that records the index pokes this adapter first,
  subject to `Admin.pokeMinSpacingSec`, so at most one spacing window of uncommitted growth can
  be recorded. A write-down inside that window freezes floating accrual until the ratchet
  regrows past the recorded value, roughly the same span again. `pokeMinSpacingSec` only gates
  SwapCore's opportunistic pokes: the adapter's own `poke()` is unthrottled, so a market owner or
  keeper can call it directly at a shorter cadence to shrink this window. This binds on the
  **reference-rate slot only** — see below for why the base-rate slot no longer has this
  exposure.
- **Short tenors.** The 1-day column is the binding case. A 1d market wants tighter cadence than a
  30d market on its own merits, independent of the keeper.

## Base-rate leg: the one-window dip

The base-rate slot reads this adapter through `MorphoSupplyBaseRateV1`'s 24h TWAR, so the
discarded interval shows up as a one-window dip in the quoted fixed rate. Two things damp it
relative to the raw (poke interval / TWAR window) fraction:

- The window is 24h, matching the borrow ring, so a 3600s interval is 1/24 rather than 1/12.
- That oracle blends the trailing average toward the IRM target, so only the tenor's **spot
  weight** carries the dip through to the quote — ~93% at 1 day, ~24% at 30 days.

The dip quotes fixed **low**, which favours `BUY_FIXED` entries opened inside that window. Open
swaps are untouched; their `baseRate` was stored at entry.

`MorphoSupplyBaseRateV1` pokes this adapter inside its own `poke()`, before reading it, so every
value in its ring is a committed checkpoint. That closes the uncommitted-read exposure entirely
on the base-rate leg: its high-water clamp is unreachable rather than merely rare, and the
cadence thresholds above do not apply to it. The reference-rate slot reads the adapter directly
and is still exposed, which is what the cadence sizing is for.

Poke interval and TWAR window must not converge: poking only once per TWAR window nets the whole
window's growth against the loss and quotes 0% for it. Both cases are pinned by tests.

## Deployment

`tasks/deployMorphoBaseRateV1.ts` deploys the supply stack (`CumulativeIndexSupplyMorpho` →
`MorphoSupplyBaseRateV1` → wrappers, plus a `RawMorphoBaseRateV1` twin for the floating side). It
seeds the TWAR ring differently depending on whether the adapter is fresh or reused, and the two
must not be conflated:

- **Fresh** adapter starts unseeded and reports the raw share ratio, so the raw archive
  reconstruction is on-scale. A drawdown inside the seed window is rejected.
- **Reused** adapter is a ratchet over the raw ratio and diverges from it permanently by the
  cumulative loss factor once it has absorbed a write-down. It is re-seeded from
  `getCumulativeIndex()` evaluated at the seed block, on its own scale. Seeding such an adapter
  from a raw value after a 2% loss would invent ~2% of growth inside the window.

## Monitoring

- `SupplyLossAbsorbed` — a material decrease was absorbed. Rare; alert on it, and treat it as the
  signal that a keeper poke should already have fired.
- `IndexCommitted` — routine checkpoint. Absence over a long span means pokes have stopped, and
  the discard window is growing.
- `liveShareRatio()` returns the raw total-return ratio for reconciliation against the index.
