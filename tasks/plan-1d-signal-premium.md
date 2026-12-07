# Plan — signal-keyed 1-day risk premium (Aave mainnet USDC borrow)

> **Delivered.** Phases 0–6 are complete. The methodology, findings, shipped
> parameters and their justification now live in
> `packages/lambdas/pricing_oracle_victory/review/ENGINE_SIGNAL.md`, which is
> maintained; the decisions below are kept as the record of what was planned and
> are NOT updated — several were superseded during the build (the ratchet was
> re-keyed, the payout cap corrected, and the anchor/κ split moved from
> 10bp/(0.5, κ_mom TBD) to 2bp/(0.1, 0.8)).

Implements §6.1 of the "Aave USDC Borrow — 1-Day Test Market" proposal in the Victory
lambda (`packages/lambdas/pricing_oracle_victory`): a second pricing engine keyed on
base-rate signals rather than on distance-to-kink, posting to its own `RiskRateOracle`
with `minRateBoundWad = 0`.

## The model

Three inputs, all in CC:

```
sigRev = base12h − mean72h            # mean reversion; >0 favours BUY_FLOATING
sigMom = spot2h  − base12h            # quote lag;      >0 favours BUY_FIXED

rp_up  = clamp( anchor − κ_rev·sigRev + κ_mom·sigMom , floor_min, ∞ )
rp_lo  = clamp( anchor + κ_rev·sigRev − κ_mom·sigMom , floor_min, ∞ )
rp_lo  = max( rp_lo, min( (r_trailing − (r0 + slope1))⁺ , slope2 ) )   # spike ratchet
```

anchor = 10bp, floor_min = 5bp, κ_rev = 0.5, κ_mom TBD (see Open decisions).

Note the property worth pinning in a test: before any clamp, `rp_up + rp_lo == 2·anchor`
identically. The signal *rotates* the spread; it never widens it. The LP take only grows
where `floor_min` or the ratchet binds.

---

## Blast radius — what production shares

The production 30/60/90/180/365 pricing path is **not modified**. The new engine is a
separate module that imports only already-public pure helpers (`rate_to_cc`,
`cc_to_rate`, `compose_up`, `compose_lo`) and never calls `compute_risk_premium`.
`FLOOR_PREMIUM`, the μ table, `_sided_dispersion`, the re-anchors and the transition
correction are all untouched.

Four shared files are edited, each additively with defaults preserving today's behaviour:

| File | Change | Guard |
|---|---|---|
| `config.py` | optional `variant` in key derivation; per-market posting policy; duplicate-key raise | key derivation byte-identical when `variant` absent — pinned by test |
| `config.json` | one new market row | new row only; existing rows unedited |
| `handler.py` | pass per-market posting policy to `orchestrator.run` | production row resolves to today's globals (5 / 15 / 6) — pinned by test |
| `adapters/aave/adapter.py` | `engine=` kwarg, branch in `compute_quotes` / `fetch_live_state` | default `engine="util_bucket"` = today's path; signal-only reads are inside the branch, so production issues zero extra RPC calls |

One existing test **will fail** until updated, and it is not a false alarm:
`tests/test_contract_compat.py::test_the_posted_tenors_match_the_deployed_buckets_in_order`
groups configured tenor vectors by *network* and asserts every one equals the deployed
buckets. A second mainnet row with `tenors: [1]` legitimately introduces a second vector
on mainnet. The test has to become oracle-aware (market key → its own oracle artifact)
rather than network-aware. Same for the floor/bound and heartbeat tests, which read the
now-per-market floor and heartbeat off globals.

**Proof of no regression:** `tests/fixtures/*.golden.json` and
`tests/fixtures/scenario_matrix.golden.json` are the production engine's pinned outputs.
They must remain byte-unchanged and passing at every step below.

---

## Phase 0 — pin today's behaviour

- [ ] Run the full suite, record the pass count as the baseline.
- [ ] Add `test_production_market_posting_policy_is_unchanged` — the `aave-mainnet-usdc-borrow`
      row resolves to increase=5bp, decrease=15bp, heartbeat=6h *before* the config change lands.
- [ ] Add `test_existing_market_keys_are_stable` — assert the literal key strings for every
      row in `config.json`, so the `variant` change cannot silently rename an `ORACLE_<KEY>`.

## Phase 1 — the model (pure, no I/O)

- [ ] `models/signal_premium.py` — `compute_signal_premium(...)` returning the **same dict
      shape** as `compute_risk_premium` (`up_premium_apy`, `lo_premium_apy`, `composition`,
      `tenor_days`, …) so `Quote.meta`, the Slack card, and the run archive keep working.
      Signal-specific fields (`sig_rev`, `sig_mom`, `ratchet_bound`, `anchor`, `kappas`) go
      alongside.
- [ ] Compose through the existing `compose_up` / `compose_lo`, so basis handling
      (`isCompoundedTenorQuote`) is identical to production and the exact-CC / apy-approx
      fallback behaves the same way.
- [ ] Property tests: pre-clamp sum == 2·anchor; both sides ≥ floor_min; monotone in each
      signal in the right direction; ratchet inert when `r_trailing ≤ r0 + slope1`; ratchet
      capped at slope2.
- [ ] Model-risk test: at 8x, assert the doc's own bound — a quote above `base/(M−1)` makes
      new entries instantly liquidatable — is only reachable via the ratchet, never via the
      κ terms in calm state.

## Phase 2 — the data

`spot2h` and `base12h` are already available (`index_samples` from the utilization walk;
the `getRates` oracle read). Only `mean72h` is new.

- [ ] `data/index_history.py` (new file, so `u_incept_calls` / `decode_u_incept` stay
      byte-identical for production): sample `getReserveData` alone — no
      `getVirtualUnderlyingBalance` — on a fixed grid over **84h**, not 72h.
- [ ] Discrete formulation, not a double integral: on a 3h grid over `[t−84h, t]` (29
      points), `base12h(s_i) = (L(s_i) − L(s_i−12h))·YEAR/Δt_i` with `L = ln(index)`, then
      `mean72h = mean over the 25 points s_i ∈ [t−72h, t]`. 12h is a multiple of the grid
      spacing so every term is on-grid. This is literally "trailing 72h mean of base12h" and
      is exactly reproducible in the backtest.
- [ ] Use each sample's `lastUpdateTimestamp` for `Δt_i`, consistent with
      `realized_cc_from_indices`. Skip grid points where `Δt_i ≤ 0` (no reserve update) and
      fail the tick below a minimum usable count rather than averaging a thin window.
- [ ] Route through the quorum executor at the tick's pinned anchor, like every other
      pricing input. This one is **not** fail-open: it is the pricing input, not a sub-bp
      refinement.
- [ ] Cost: 29 calls/provider/tick × 2 providers, only on the signal market.

## Phase 3 — wiring

- [ ] `config.json`: new row `{market: aave, network: mainnet, asset: usdc, side: borrow,
      variant: "1d", tenors: [1], engine: "signal", active: false}`.
- [ ] `config.py`: `variant` appended to the key when present; raise on duplicate keys;
      pass `engine` through `_market`.
- [ ] `adapters/aave/adapter.py`: `engine` kwarg; `fetch_live_state` fetches index history
      only when `engine == "signal"`; `compute_quotes` branches.
- [ ] `detect_anomalies` reads `quotes[0].meta["x_norm"]` — make the flat-extrapolation
      check engine-aware (it is meaningless for the signal engine, which has no μ-table
      support). The IRM-change and pool-config alerts stay armed for both.
- [ ] `handler.py`: no change needed beyond the posting policy (Phase 4) — `_build_adapter`
      already threads arbitrary per-row fields.

## Phase 4 — per-market posting policy

- [ ] `config.py`: `posting_policy_for(key) -> (increase_bps, decrease_bps, heartbeat_hours)`,
      defaulting to the existing globals; optional `posting` block per row.
- [ ] `handler.py`: pass the per-market values into `orchestrator.run`.
- [ ] Symmetric bars for the 1d market (the asymmetric down-bar holds the premium *high*,
      which on a 10bp anchor means continuing to tax honest users — and it is exactly the
      stale quote the momentum sniper fades).
- [ ] Decide the bar value against gas cost — see Open decisions.

## Phase 5 — contract compatibility

- [ ] `_OURS` becomes a mapping `{deployed artifact → market key}`; the tenor, floor/bound
      and heartbeat tests compare each market against **its own** oracle.
- [ ] New test: the signal engine's floor ≥ the 1d oracle's `minRateBoundWad`, and the
      production floor ≥ the production oracle's — the tie that
      `test_the_floor_and_the_bound_are_the_same_number` records today, kept per-oracle.
- [ ] Add the new oracle's deployment artifact to the pinned set once deployed.

## Phase 6 — calibration & provenance

The incumbent engine ships `calibrate_aave.py`, a committed table with a `content_hash`,
and `test_calibration_provenance.py`. This model gets the same or it is unreproducible
within a month.

- [ ] Commit the panel-extension script (archive-RPC sampling of
      `getReserveNormalizedVariableDebt`) so the backtest regenerates.
- [ ] Commit κ as data (`models/signal_params_aave_mainnet_usdc.json`) with a content hash,
      env-overridable per parameter like `TENOR_MARKUP_*`.
- [ ] Golden fixture pinning quotes across a grid of `(base12h, mean72h, spot2h, IRM)` states.
- [ ] Re-derive κ_rev on the committed panel and confirm 0.5; calibrate κ_mom.

---

## Decisions (settled)

1. **Oracle topology — dedicated 1d `RiskRateOracle`, `tenorBuckets = [86400]`.** Sharing the
   production oracle was rejected: `minRateBoundWad` is a single scalar for all six tenors
   (no per-tenor bound), so making room for a 10bp 1d quote would strip the contract-level
   50bp floor from the launch markets; one oracle also forces one config row and therefore a
   mixed-engine vector with heterogeneous `Quote.meta`; and its natural failure fallback
   (μ-table ~50bp on the 1d bucket) is *worse* than staleness — 104% drag at 8x, every open
   position liquidatable at Δ=0. Separate also costs less gas, since a post writes one bucket
   rather than rewriting five unchanged ones.
2. **`minRateBoundWad = 0`.** Deliberately breaks the floor↔bound tie the production oracle
   holds. Accepted: the bound is only a backstop against the lambda posting wrong-low (engine
   bug, or a bad runtime env override), and the loss it guards — LPs writing the fixed side
   uncompensated — is bounded by a ~$20k pool cap that is mostly protocol-seeded. Two
   compensating guards below.
3. **Ratchet `r_trailing` = `spot2h`.** Fires within ~2h and releases as fast; `base12h` would
   take 12h to engage, by which point most of a 1-day swap is over. Cost: a shorter window is
   cheaper to push — verify against §7's pin arithmetic before launch.
4. **κ_mom shipped raw at 0.25.** `sigMom = spot2h − base12h` has a nonzero unconditional mean
   under trend (a 12h trailing mean lags spot by ~half the window × drift), so this is a
   persistent tax on the trend-following side, not only an anti-sniper term. Accepted for v1;
   de-meaned / vol-normalised `sigMom` is a v2 item with its own backtest.
5. **Posting: 2bp symmetric bars, 2h heartbeat, `maxAgeSec = 6h`.** 2bp ≈ 4% of buyer
   collateral of tracking error at 8x. Symmetric because the production down-bar exists to
   hold premiums conservatively *high*, which here just prolongs the tax and is the stale
   quote a momentum sniper fades. Heartbeat must be *strictly* under `maxAgeSec/2`
   (`test_the_heartbeat_fits_inside_the_deployed_staleness_window`), so 2h/6h, not 2h/4h.
   Expected volume ~15–20 posts/day (≈6–10 drift + 12 heartbeat) at a few dollars/day — the
   drift gate only fires on a 2bp *move*, and the premium's daily travel is ~12bp
   (κ_rev × ~24bp median daily rate move), so this is not a post-every-tick market.
6. **3h grid for the 84h walk** — 29 points, sub-bp vs hourly's 85, and 12h stays a clean
   multiple so every `base12h(sᵢ)` term is on-grid.
7. **No utilization-keyed up-side term in v1** — §7 already argues level-keyed is a flat tax at
   a chronically-at-kink pool and change-keyed is unvalidated. Deferred.

### Guards standing in for the absent contract floor (from decision 2)

- [ ] Reject any env override of the anchor or κ that would drive a quote below `floor_min`:
      warn and fall back to the committed default rather than corrupt the quote, exactly as
      `_tenor_markup` handles a negative/non-finite override today.
- [ ] Assert the asymmetry rather than let the production-style tie test silently not apply:
      for this oracle, `floor_min > minRateBoundWad`, with a comment recording that the tie is
      broken on purpose and why.

## Out of scope

Contract deployment (the 1d `RiskRateOracle` + two `UpgradableSidedPremiumOracle` wrappers),
`createMarket` parameters, keeper cadence, and the frontend notional explainer. This plan
covers the lambda only.

Two constructor params are coupled to the lambda and must not be set independently of it:
`minRateBoundWad` ↔ the engine's `floor_min`, and `maxAgeSec` ↔ the posting heartbeat.
`maxRateChangeWad` must clear a `floor_min` → slope2 ratchet jump (production's 20pp does).
