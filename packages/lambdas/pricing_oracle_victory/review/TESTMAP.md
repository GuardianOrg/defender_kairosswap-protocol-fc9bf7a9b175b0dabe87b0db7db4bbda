# Test map — what fires when you break something

> **The question this answers:** *I changed X. Which test tells me if I broke it?*
>
> 555 test functions across 34 files (2,426 cases once parametrised). That number is
> the wrong thing to look at. The suite is two layers doing two different jobs, and
> only one of them is the instrument you reach for when changing the code.

## Layer 1 — the four instruments

These are what you run when you change something. Each covers a whole surface, and
each fails with a message that names the specific thing that moved.

| instrument | file | what it is | fails when |
|---|---|---|---|
| **Scenario matrix** | `test_scenario_matrix.py` | Every posted number — 6 tenors × 2 sides × 24 states — snapshotted as one table | any pricing change; the diff names the cell and the size of the move |
| **Golden** | `test_golden.py` | One real recorded mainnet tick per market, replayed offline through the real adapter | any pipeline change: reads, decoding, composition, the fallback ladder |
| **Contract compat** | `test_contract_compat.py` | The posted curve checked against the *deployed* oracle's constructor args | a contract parameter, tenor set, or signer threshold drifts from what we assume |
| **Preflight** | `scripts/preflight.py` (+ `test_preflight.py`) | The environment a live post needs, as code | an address, flag, or on-chain parameter is missing or inconsistent — before a deploy, not after |

**Start here.** A change that leaves all four green has not altered any posted number,
any read path, any contract assumption, or any deployment requirement.

The matrix is the one to understand. It is a committed JSON snapshot, so a pricing
change produces a *diff*, not a pass/fail: you see which of the 288 numbers moved, in
which state, by how many basis points. Regenerate deliberately with `UPDATE_GOLDEN=1`
and the diff becomes the change's own description.

## Layer 2 — the record

The other 30 files. Each is a bug someone found, pinned so it cannot come back. They
are not the instrument; they are the reason the instrument can be trusted.

Grouped by what they defend:

### The rate conventions — the bug class that shipped five times

| file | fns | defends |
|---|---|---|
| `test_base_quote_basis.py` | 8 | which basis a posted delta is in, per side of a market pair |
| `test_cc_composition.py` | 12 | exact-CC composition on the Aave optional base-rate path |
| `test_irm_transition.py` | 28 | a curve change *inside* the baseRate averaging window |

A convention error is the one class that makes every downstream number silently
wrong — invisible at 4% rates, hundreds of basis points at 50%. These pin the basis
at every boundary it crosses.

### The state input

| file | fns | defends |
|---|---|---|
| `test_twar_implied_util.py` | 17 | the implied inception state (Aave) — Jensen's gap on a kinked curve |
| `test_morpho_implied_state.py` | 18 | the same fix, one protocol later |
| `test_index_reconstruction.py` | 12 | the fallback TWAR rebuilt from Aave's own indices |

### The engines

| file | fns | defends |
|---|---|---|
| `test_risk_premium_invariants.py` | 13 | the properties that must hold everywhere, not at sampled points |
| `test_risk_premium_smoothing.py` | 12 | the smoothed lookup |
| `test_supply_premium.py` | 14 | the supply-side engine |
| `test_supply_regime_wedge.py` | 8 | the governance wedge and the reserve factor inside it |
| `test_regime_premium.py` | 8 | the wedge calibration |
| `test_long_tenor_pricing.py` | 9 | the prior-priced 180/365 contract |
| `test_morpho_quote.py` | 22 | the Morpho quote path end to end |

### The calibration artifacts

| file | fns | defends |
|---|---|---|
| `test_pool_premium_table.py` | 13 | schema, side selection, hash integrity |
| `test_calibration_provenance.py` | 5 | a table records what data produced it |

### The settlement gate

| file | fns | defends |
|---|---|---|
| `test_settlement_gate.py` | 42 | the surcharge formula |
| `test_settlement_wiring.py` | 74 | the wiring, the config validation, the pool reads |

### Read integrity — where fail-open vs fail-closed is decided

| file | fns | defends |
|---|---|---|
| `test_quorum.py` | 48 | the RPC quorum primitive |
| `test_quorum_mode.py` | 6 | how strictness is chosen per tick |
| `test_morpho_quorum.py` | 13 | quorum-driven Morpho reads |
| `test_poster_quorum.py` | 17 | the post-path reads: drift gate and clamp |
| `test_aave_pool_watch.py` | 6 | pool/reserve config drift |

### Posting and signing

| file | fns | defends |
|---|---|---|
| `test_posting_policy.py` | 18 | the drift/heartbeat decision |
| `test_rate_limit_clamp.py` | 19 | the clamp mirroring the contract's own guards |
| `test_poster_decode.py` | 10 | revert decoding — which failures are permanent |
| `test_signing_against_contract.py` | 8 | the signature bytes the contract will recover |
| `test_observed_at_digest.py` | 1 | the digest against an independent EIP-712 encoder |
| `test_archive.py` | 6 | the forensic record |

### The framework

| file | fns | defends |
|---|---|---|
| `test_multi_market.py` | 42 | config selection, adapter dispatch, alert paging |
| `test_anomaly.py` | 14 | the pure anomaly detectors |

## If you change… run…

| you change | the test that fires first |
|---|---|
| a premium formula, a table, a coefficient | **scenario matrix** — names the cell |
| a read path, a decoder, a fallback | **golden** — replays a real tick |
| a rate basis anywhere | `test_base_quote_basis.py`, then the matrix |
| the settlement gate | `test_settlement_wiring.py` (config fails at import) |
| the posting cadence or clamp | `test_posting_policy.py`, `test_rate_limit_clamp.py` |
| a contract, or its deployment parameters | `test_contract_compat.py` |
| an address, env var, or flag | `scripts/preflight.py --live` |

## Known state, honestly

**Triage is pending and deliberately scheduled after the walkthrough.** Some of the
30 record files pin behaviour that has since changed, and some pin the same property
twice from different angles. That is what an iterating research codebase leaves
behind.

It is *safe* to triage now, which was not true a week ago: the matrix and the golden
did not exist, so there was nothing to prove behaviour unchanged against. It is not
*urgent*, because a redundant test costs seconds of CI and a deleted-too-early test
costs a regression nobody catches.

The rule when it happens: **mark every function keep / redundant / encodes-an-assumption-we-changed
first; delete only at the end; the matrix and golden must be byte-identical across
the whole operation.**
