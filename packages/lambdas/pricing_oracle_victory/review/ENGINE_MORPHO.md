# The Morpho engine — how a premium is built

> Counterpart to `ENGINE_AAVE.md`. Read that one first if you have not: this
> document leans on it constantly, because the fastest way to understand Morpho
> is to see where it departs from Aave.

Feed: Morpho Blue **cbBTC/USDC**, borrow side, six tenors, two sides = 12 of the
36 numbers.

Everything below is at a live-ish state: `rateAtTarget` = 4.13% CC, target
utilization 90%, current utilization 90.42%.

---

## 1. What the premium is

Identical contract to Aave. The pool quotes a fixed rate against a floating leg:

```
offer = baseRate + up      the fixed rate a BUY_FIXED buyer pays
bid   = baseRate − lo      the fixed rate a BUY_FLOATING buyer receives
```

We compute an **offer** and a **bid**. The contract only accepts a premium, so we
post the differences. That subtraction matters more here than on Aave — see §8.

**Judge the offer and the bid, never the premium alone.** Same rule as Aave, and
on Morpho it is not optional: the benchmark carries a forecast, so the premium is
a residual and is not interpretable on its own.

---

## 2. The one structural difference everything follows from

**Aave: the curve stands still and utilization moves along it.**
**Morpho: utilization moves along the curve *and the curve slides underneath it*.**

```
rate = rateAtTarget × f(err)
```

`f` is the shape — 3× steep above target, 0.75× below. `err` is the normalised
distance from the 90% target, so `f` is a kinked line just like Aave's IRM.

But **`rateAtTarget` is not a constant.** It ratchets continuously under its own
law:

```
d(ln rateAtTarget)/dt = λ · err        λ = 50 / year
```

Utilization above target pushes the whole curve up; below, it pulls it down.
Nobody triggers this — it is the mechanism, running every block.

On Aave a curve change is a governance event: rare, detectable, and handled by
`models/irm_transition.py`. On Morpho it is happening all the time. **Two moving
parts instead of one**, and every real difference below follows from that.

### How steep is the kink, really

Worth stating precisely, because the obvious reading is wrong. In `err` space
the slope ratio is only `(C−1)/(1−1/C) = 3 / 0.75 =` **4×**, which looks gentle
next to Aave's 28.8×.

But `err` is normalised by `(1 − 0.90) = 0.10` above target and `0.90` below —
another **9×**. In utilization space:

```
d f/du above target = 30.0        below = 0.833        ratio = 36×
```

**Steeper than Aave.** Every "small move in utilization, large move in rate"
argument from the Aave doc applies here with more force, not less.

---

## 3. The state coordinate

```
err = (u − 0.90) / 0.10     above target
    = (u − 0.90) / 0.90     below target
```

Same construction as Aave's `x_norm`, same reason: it normalises the two sides so
history survives, and `err = 0` is the kink from both directions.

Morpho's target is fixed at 0.90 by `ConstantsLib`, so unlike Aave there is no
`U*` migration to survive.

---

## 4. The table — and why it forecasts something different

`models/mu_table_morpho_cbbtc_usdc.json`, schema
`morpho_risk_premium_decomposed_cc_v3`.

**Aave's μ table** answers *"how far will utilization move?"* and then converts
that to a rate through the fixed curve.

That cannot work here, because the curve underneath also moves. So **Morpho's
table forecasts the rate directly**:

> From this state, where does the **realized average rate** over the next T land,
> relative to **today's spot rate**?

Measured in multiples of `rateAtTarget`, which makes it dimensionless — a table
fitted at a 4% anchor prices correctly at 12%. That scale-freedom is the same
property Aave gets from working in utilization units.

At 90 days:

| bucket (err) | p05 (down) | p95 (up) | n_eff |
|---|---|---|---|
| `[-50,-20)` | −0.2616 | +0.7233 | 4 |
| `[-20,-5)` | −0.3616 | +0.6238 | 25 |
| `[-5,0)` | −0.4120 | +0.5726 | 65 |
| `[0,+5)` | −0.5032 | +0.4872 | 79 |
| `[+5,+20)` | −0.7345 | +0.3331 | 44 |
| `[+20,+50)` | −1.1043 | −0.0519 | 8 |
| `>+50` | −1.7224 | −0.6700 | 0 |

Read the middle row: *from just below target, in the worst 5% of histories, the
90-day average rate landed 0.57 × rateAtTarget above spot.*

Note the p95 column **falls** as the state rises and goes **negative** above
`+20`. That is the empirical record saying the rate reverts from stressed states.
What the model does with that is §6.

### Interpolation

Cells are interpolated linearly in `err` between eight bucket anchors, so the
quote is continuous — no step at a bucket boundary. Same treatment as Aave.

---

## 5. The quote

```
offer_cc = max(base_cc,  rate_cc + tgt_cc · max(0, pf_p95))
bid_cc   = min(base_cc,  rate_cc + tgt_cc · min(0, pf_p05))
```

One construction, mirrored. Everything is assembled in continuously-compounded
per-year rates and converted to the charged basis exactly once per side, because
`ln(settlement index ratio) ≡ ∫ rate_cc dt` and the IRM is linear in CC — so CC
is the space where the anchor-scaled table transfers across rate levels exactly.

**Worked example**, live state, 90 days:

```
u = 90.42%   →   err = +0.042   →   spot rate = 4.650%

offer = 4.650% + 4.13% × (+0.487)  =  6.607%
bid   = 4.650% + 4.13% × (−0.503)  =  2.246%

baseRate(90d) = 4.194%          ← read from the oracle

up = 6.607 − 4.194 = 2.414%
lo = 4.194 − 2.246 = 1.932%
```

---

## 6. The two guards

### Sign gates — `max(0, ·)` and `min(0, ·)`

The offer may only be pushed **up**; the bid may only be pushed **down**. Neither
side may be narrowed by a reversion forecast.

This is load-bearing exactly where the table's p95 goes negative. At `u = 0.99`
the 90d `pf_p95` is −0.67 — history says the rate falls from there — and an
ungated construction would quote a fixed rate **below the floating rate the LP is
already paying**. The gate refuses, and the offer floors at spot.

The invariant it buys: `offer_cc ≥ rate_cc ≥ bid_cc` in every state. Neither side
ever quotes across the rate the pool is currently paying or receiving.

### The kink anchor (called the manipulation cap until 2026-10)

Walking the pool to target must never buy a better quote than being at target:

```
above target:  bid_cc   ≤ tgt_cc · (1 + pf_p05|err=0)
below target:  offer_cc ≥ tgt_cc · (1 + pf_p95|err=0)
```

Same job as Aave's kink re-anchor, and the same reasoning: utilization is
manipulable within a block, the anchor is not.

Note it clamps to **the quote we would post at the anchor state**, not to the bare
anchor rate. Clamping to bare `tgt_cc` handed the entire premium back to anyone
who walked the pool to target — about **148bp at 30d**.

### The thin-data ramp — bid side only (RETIRED 2026-10)

Away from the kink the bid used to blend toward
`min(rate_cc, tgt_cc, base_cc) − dispersion`, ramping in with `|err|` and fully
taking over at `|err| ≥ 0.35`. It existed because the calibrated band is thin at
the edges, and it was an inherited asymmetry with no offer counterpart (§11).

Retired with the premium reduction: above the kink the kink anchor already caps
the bid from a populated cell, below it the ramp only withheld the median
reversion the sign gate withholds anyway. On the every-state scorecard it moved
the bid by 2.5 bp and the bid breach rate by 0.3 pp. The two bid shelves in §8
below are from before its retirement; the second shelf is gone.

---

## 7. The state we feed it

Since session 7, the premium keys off the **implied** state, never the 24h
sampled mean utilization. Since 2026-11 the borrow side recovers that state
from the **cumulative borrow index** at the anchor (`_index_state`: the 24h
index-ratio TWAR over the window that actually elapsed, divided by the anchor
projected to the block, solved for err with the anchor-drift correction), the
same read the supply side and the benchmark make and the same coordinate the
calibrator files windows under. The inversion of the published quotes described
below is kept as a **cross-check**, logged when the two states differ by more
than 0.5pp, never priced. The reason is the blend ring: it interpolates its far
boundary between stored samples, so its quote carries that interpolation error
and undoing the blend divides it by `w(T)` (the amplification table below). A
state recovered from the ring moved the center and the cell by the ring's error
on the day the boundary crossed a spike; the index has no such term, and since
the posted premium is the quote minus that same ring number, the ring's error at
the post cancels in the buyer's all-in rate. What remains, the strike's move
until the next post, is the `ring_error` width (§8). Aave's mapped tenors took
the same route in #1518.

The reason is the same as Aave's — `mean(rate(u)) ≠ rate(mean(u))` on a kinked
curve, and the gap opens precisely when a level is held for *part* of a window,
which is a control an attacker exercises and an honest market does not. Measured
on windows built to have the *same mean utilization* as a steady 0.904 pool:

| window | sampled | implied | 90d offer |
|---|---|---|---|
| 6h @0.97, 18h @0.883 | 0.9048 | 0.9171 | **−60bp** |
| 6h @0.80, 18h @0.9389 | 0.9042 | 0.9285 | **−113bp** |
| 12h @0.99, 12h @0.82 | 0.9050 | 0.9439 | **−263bp** |

Always in the underpricing direction, and the shape costs nothing to build.

### Recovering it is three steps, all algebra

Morpho's inversion is one step longer than Aave's, because the published quote is
not a realized rate — it is a *forecast* (§8):

```
1. undo the blend:   spot = (published − (1−w)·target) / w
2. undo the curve:   f = spot / target,  then err from f
3. undo the scale:   utilization from err
```

**All six tenors carry the same spot rate**, so each inverts on its own and they
cross-check each other. But step 1 divides by `w(T)`, so a reading error is
amplified by `1/w`:

| tenor | 1d | 30d | 60d | 90d | 180d | 365d |
|---|---|---|---|---|---|---|
| amplification | 1.1× | 4.2× | 8.2× | 12.3× | 24.7× | 50× |

Inverse-variance weights (∝ `w²`) put ~92% of the answer on 1d while keeping the
other five as a health check. The agreement check runs in **published** space —
rebuild each quote from the single recovered spot and compare — because a
threshold on recovered spots would be dominated by 365d's 50× amplification and
fire constantly.

**The IRM clamp.** `ccBlend` is clamped to `target · [1/C, C]`. That looked like
it would make the inversion ill-posed, but the blend is a weighted average of
`rate_cc` and `tgt_cc`, both already inside those bounds, so it cannot saturate on
clean data. A clamped tenor carries no recoverable spot and is skipped;
all-clamped refuses.

**The anchor correction — Morpho needs it, Aave does not.** Dividing by *today's*
`rateAtTarget` assumes the anchor stood still for 24 hours. It did not:

| sustained state | anchor moves | implied state off by | 90d offer |
|---|---|---|---|
| u = 0.904 | +0.6% | 0.01pp | ~1bp |
| u = 0.95 | +7.1% | 0.28pp | 35bp |
| u = 0.99 | +13.1% | 0.73pp | 94bp |

Reading Morpho's drift law backwards gives the window-average of the anchor in
closed form:

```
mean(R) / R_now = (1 − e^−x) / x        x = λ · err · W
```

— the same shape as the tenor weight `w(T)`, and (pleasingly) the same expression
the cc_v3 calibration already used for its persistence center. Two independent
derivations, one formula. It needs `err`, which is what we are solving for, so it
takes one fixed point; it contracts hard (the factor spans only [0.93, 1.07]).
Takes 0.73pp → **0.003pp**.

Reading `rateAtTarget` at the window start instead would *measure* the mean rather
than assume it — one extra archive call, worth **0.02pp**. Both use the identical
formula and both leave the same `mean(R·f) ≠ mean(R)·mean(f)` covariance residual,
so it is a one-line upgrade if ever wanted, not a different method.

**There is no fallback.** Index unreadable or unable to describe a current 24h
state (stale accrual, window too short or too long) → the tick is skipped; the
cross-check being unavailable (oracle unreadable, all tenors clamped, tenors
mutually inconsistent) is logged and does not block. The sampled mean is deliberately not
the backstop: every trigger for reaching it is attacker-causable, so keeping it
would let them *select* the moment pricing dropped onto the quantity this section
exists to replace.

The sampled mean survives as a **diagnostic** — the gap between it and the implied
state *is* the Jensen gap, which is the fingerprint of a shaped window.

---

## 8. Composition — and why the premium is not readable alone

Aave's baseRate is a plain 12-hour trailing average. **Morpho's is a
mean-reversion forecast**, and it is different at every tenor:

```
ccBlend(T) = clamp( w(T)·spot + (1 − w(T))·target,  target/C,  target·C )
w(T) = (1 − e^−λT) / (λT)
```

| tenor | 1d | 30d | 60d | 90d | 180d | 365d |
|---|---|---|---|---|---|---|
| weight on spot | **93.5%** | 23.9% | 12.2% | 8.1% | 4.1% | **2.0%** |
| baseRate | 4.617% | 4.262% | 4.208% | 4.194% | 4.194% | 4.227% |
| our spread | 1.830% | 2.208% | 3.169% | 4.361% | 5.314% | 6.082% |

At 1 day the benchmark says *"the rate stays where it is."* At 365 days it says
*"the rate reverts to target."*

**The consequence is worth stating plainly.** The baseRate is nearly flat across
tenors while the honest spread more than triples, so the premium absorbs the
entire widening. Decomposed at u = 0.96, 90d:

```
up = 683bp  =  300bp  (our forecast − the benchmark's)  +  202bp  (the risk band)
```

At stressed states, **most of the posted premium is two forecasts disagreeing**,
not risk — and the disagreement flips sign with tenor, because the benchmark
leans on spot at 1d and on target at 365d.

**This is arithmetic, not a defect.** A premium over a benchmark always carries
the gap between your view and the benchmark's. Break-even confirms it: at every
state and tenor, on both sides, the quote is covered past p95/p05 — and where the
sign gate binds it is covered by a wide margin (+0.24 to +0.98 in `pf` units).

What it *does* mean is that a reader who sees "1d premium = 49bp" and concludes
the pool is thin has misread it. The offer at that state is the spot rate itself,
against a benchmark already carrying 11.08% of an 11.56% quote.

---

## 9. The numbers

### Across states, 90 days

| u | err | spot | baseRate | bid | offer | lo | up |
|---|---|---|---|---|---|---|---|
| 0.60 | −0.333 | 3.098% | 4.067% | 1.114% | 6.368% | 2.933% | 2.301% |
| 0.85 | −0.056 | 3.958% | 4.137% | 2.263% | 6.438% | 1.859% | 2.301% |
| 0.9042 | +0.042 | 4.650% | 4.194% | 2.246% | 6.607% | 1.932% | 2.414% |
| 0.92 | +0.200 | 6.608% | 4.354% | 2.246% | 7.522% | 2.091% | 3.168% |
| 0.95 | +0.500 | 10.325% | 4.659% | 1.807% | 10.458% | 2.830% | 5.799% |
| 0.99 | +0.900 | 15.281% | 5.066% | 1.807% | 15.573% | 3.231% | 10.507% |

### The flat shelves — the manipulation defence as a property

Read the **levels**, not the premiums. Across the whole range at 90 days:

| u | spot | offer | bid |
|---|---|---|---|
| 0.05 | 1.205% | **6.368%** | 0.000% |
| 0.20 | 1.721% | **6.368%** | 0.000% |
| 0.40 | 2.409% | **6.368%** | 0.381% |
| 0.60 | 3.098% | **6.368%** | 1.114% |
| 0.75 | 3.614% | **6.368%** | 1.910% |
| 0.85 | 3.958% | 6.438% | 2.263% |
| 0.90 | 4.130% | **6.368%** | **2.246%** |
| 0.92 | 6.608% | 7.522% | **2.246%** |
| 0.94 | 9.086% | 9.189% | **1.807%** |
| 0.96 | 11.564% | 11.730% | **1.807%** |
| 0.98 | 14.042% | 14.288% | **1.807%** |
| 0.999 | 16.396% | 16.732% | **1.807%** |

**The offer is exactly flat at 6.368% everywhere below target** — from 5%
utilization to 90%, while the spot rate underneath it travels from 1.2% to 4.1%.
That is the manipulation cap binding, and it is the whole crash-direction defence
stated as a number: crashing the pool buys you nothing, because the offer does not
follow the rate down. (The 6.438% at u=0.85 is the *engine* value exceeding the
cap; the cap is a `max`, so it only ever widens.)

**The bid has two shelves above target**, not one: flat at **2.246%** while the
thin-data ramp is still blending in, then flat at **1.807%** once `|err| ≥ 0.35`
and the ramp fully takes over. Both are the pump-direction defence — driving
utilization up does not buy a better bid.

Same signature as Aave's two re-anchors, same purpose, arrived at by a different
construction.

Note also `bid = 0.000%` below about 30% utilization: that is the `bid_cc ≥ 0`
clamp, not a shelf. The pool will not quote a negative fixed rate.

### All six tenors, live state

| tenor | baseRate | bid | offer | lo | up | spread |
|---|---|---|---|---|---|---|
| 1d | 4.617% | 3.751% | 5.581% | 0.866% | 0.965% | 1.830% |
| 30d | 4.262% | 3.287% | 5.495% | 0.972% | 1.233% | 2.208% |
| 60d | 4.208% | 2.820% | 5.989% | 1.380% | 1.781% | 3.169% |
| 90d | 4.194% | 2.246% | 6.607% | 1.932% | 2.414% | 4.361% |
| 180d | 4.194% | 1.809% | 7.123% | 2.350% | 2.929% | 5.314% |
| 365d | 4.227% | 1.473% | 7.555% | 2.678% | 3.328% | 6.082% |

---

## 10. Why the persistence center was removed

Worth reading even though it is settled, because it is the largest single change
in this model's history and the reasoning generalises.

**cc_v3 centred the offer on the mechanical ratchet path** — *"if this err is
HELD, rateAtTarget drifts at λ·err for the whole tenor."* Three findings retired
it:

1. **err does not persist.** On the 691-day panel, mean err after it goes high
   (from err > 0.35, n=263): **+0.403 at 1d, +0.125 at 3d, +0.114 at 7d**. The
   feedback loop closes it — the rate rises, borrowers repay and suppliers deposit
   — and the ratchet *amplifies* that restoring force rather than resisting it.
   Longest excursion on record: 23 days.
2. **Information expiry.** The center conditions on today's err. Once err decays
   (~3 days) that conditioning is stale and future err is drawn from the
   unconditional distribution — which is exactly what `pf_*` measures. At every
   tenor from 30d up it was not a better forecast, it was the same forecast
   extrapolated.
3. **It was self-refuting where it charged most.** err = +0.20 held for a year
   implies an average rate of **226%** — i.e. that borrowers keep borrowing at 226%
   because they were borrowing at 4%. At the live err it quoted a 365d offer of
   16.6% against a 4.13% baseRate, roughly **3× the worst year in the entire
   history** (realized 365d averages stayed in [4.22%, 6.03%]).

**What it covered splits cleanly in two.** *Natural* drift is already inside
`pf_*`, which is calibrated on realized forward paths. *Deliberate* persistence —
someone paying to hold err — is a settlement-manipulation attack, priced by
`models/settlement_gate.py` against the cost of actually holding the level, which
is the thing the persistence center never charged against.

`persistence.py` is retained: the same equation is now the **threat model** for
the settlement gate rather than a charge on every trader. Its central assumption
("err is held") is false as a forecast and exactly true as an attack.

---

## 11. What this does not cover, and what is open

Stated plainly, because a model is only defensible if its edges are known.

### Load-bearing assumptions

- **"Organic flow cannot hold err."** This is the assumption the persistence
  removal rests on. Measured decay and the feedback mechanism both support it —
  but if it is wrong, then `pf_*` (calibrated on the same history) and the
  settlement gate (which only fires on affordability) are blind to the same
  scenario **simultaneously**. That correlation is the risk, not either component
  alone.
- **A move beyond the 95th percentile.** By construction. The premium is a p95
  charge; the LP's remaining protection is collateral.
- **Deliberate manipulation** is priced by the settlement gate, not here.

### Open items

- **Long-tenor evidence is close to nonexistent.** The table reports its own
  independent-window count: `1d: 243, 30d: 8, 60d: 4, 90d: 2, 180d: 1, 365d: 0`.
  **Zero** at 365 days — the calibration window is Jan–Sep 2025, eight months, so a
  complete year cannot fit inside it. The 365d row is entirely extrapolation,
  compensated by a hand-set `anchor_conservatism` factor (×1.707 at 365d). This is
  Morpho's version of Aave's 200bp cushion and it rests on less. **Needs
  ratification, not a fix.**
- **The thin-data ramp is bid-side only.** Inherited from cc_v2; no measured offer
  counterpart exists and none was invented. Whether the offer needs one is open.
  (Closed 2026-10: the ramp was retired on both counts, see §6.)
- **Recalibrate in the implied coordinate.** Session 7 switched pricing to the
  implied state, but the table still files history by the sampled mean. On Aave
  the same mismatch moves posted numbers by −32 to +27bp; Morpho's has not been
  measured. Do both tables in one pass.
- **`pfr_p95` is dead.** The cc_v4 offer construction no longer reads it. Drop at
  the next recalibration.
- **The table is a cc_v3 artifact consumed by a cc_v4 engine.** Deliberate and
  documented — the `pf_*` semantics are unchanged — but the schema name no longer
  describes the consumer.
- **Morpho discards its per-block utilization samples.** Aave keeps them, so a
  Morpho run's forensic record has no raw data to reconstruct from. A few lines in
  `decode_u_incept`.
- **What the utilization walk is FOR.** Since session 7 it is no longer a pricing
  input on either protocol. Its remaining jobs are the manipulation detector and
  the settlement gate's pool size, neither of which needs 24 hourly samples.
  Decide once, for both protocols.
- **`base_rate_oracle` is unset**, so the market is inactive and `fetch_live_state`
  fails closed. That address is the last external dependency.

---

*Session 7. Companion to `ENGINE_AAVE.md`; open items tracked in `TODO.md`.*
