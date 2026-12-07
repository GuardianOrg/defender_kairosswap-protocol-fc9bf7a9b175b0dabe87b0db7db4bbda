# The Aave engine — how a premium is built

> What the lambda computes for the Aave USDC markets, step by step, and why each
> step is there. Written during session 5 against the code in `models/risk_premium.py`.
> Numbers throughout are the live curve at the time of writing: `U* = 0.92`,
> `r0 = 0`, `slope1 = 0.04`, `slope2 = 0.10`, 90-day tenor unless stated.
>
> The borrow engine is described in full. The supply engine shares this structure
> and differs only where marked — session 6 completes it.

---

## 1. What the premium is

The contract charges a fixed rate assembled from two pieces:

```
BUY_FIXED     buyer pays     baseRate + up_premium
BUY_FLOATING  buyer receives baseRate − lo_premium
```

`baseRate` comes from an oracle — a trailing 12-hour average of the rate Aave
actually charged. **The lambda does not produce it and cannot change it.** Our job
is the premium: the spread around that anchor.

That framing matters, because it says what the premium is *not*. It is not a
forecast. Nothing here tries to predict where rates are going; the anchor is
assumed to be the centre and the premium is a **risk charge** around it, built
from tail quantiles rather than means. If the anchor is biased, the premium does
not correct it — the guards in §7 bound the damage instead.

**Judge a premium by what it buys, not by its size.** Throughout this document the
useful quantity is the **break-even**: the average utilization over the swap's life
at which the pool stops profiting. A premium of "3.55%" means nothing on its own.
"The pool only loses if utilization averages above 98.8% for 90 days" means
something.

---

## 2. The curve, and the only two numbers that matter

Aave's borrow rate is piecewise-linear in utilization with a kink at `U*`:

```
rate(u) = r0 + (r1/U*)·min(u, U*) + (r2/(1−U*))·max(u − U*, 0)
```

Everything downstream needs only the two slopes:

| | value | meaning |
|---|---|---|
| below the kink | `r1/U*` = **0.0435** | one point of utilization ⇒ 4bp of rate |
| above the kink | `r2/(1−U*)` = **1.2500** | one point of utilization ⇒ 125bp of rate |
| ratio | **28.8×** | |

That ratio is the single most important fact about this market. It explains why
the model treats the two sides of the kink as different worlds, why the guards in
§7 exist, and why a stale rate is far more dangerous below the kink than above
(see §11).

The slopes are read live and applied at runtime, so **a governance slope change
reprices instantly with no recalibration.** `slope2` moved 0.60 → 0.10 inside our
own calibration panel and the table did not need refitting.

---

## 3. The state coordinate

Everything is indexed by normalised distance to the kink:

```python
x = (u − U*) / U*        if u <  U*      → x ∈ [−1, 0]
x = (u − U*) / (1 − U*)  if u >= U*      → x ∈ [0, 1]
```

**Why normalised:** so history stays usable when governance moves `U*`. It moved
0.90 → 0.92 inside our panel; without this, every observation before that change
would be filed under the wrong state.

**The consequence is a severe asymmetry**, and it is deliberate:

| u | x | u | x |
|---|---|---|---|
| 0.50 | −0.457 | 0.94 | **+0.250** |
| 0.80 | −0.130 | 0.96 | **+0.500** |
| 0.90 | −0.022 | 1.00 | +1.000 |

A **2-point** move above the kink covers as much coordinate distance as a
**42-point** move below it. The whole range from 0% to 92% compresses into
`x ∈ [−1, 0]`. That is the rate sensitivity of §2, expressed as geometry.

### The state we feed it

Not the average utilization over the window — the utilization **implied by the
published rate**. We invert the oracle's own average through the curve.

The reason is coherence, not statistics. The quote is `baseRate + premium`; for
the two halves to describe the same moment, the premium's state must be the state
the baseRate describes. Averaging utilization and then bending the curve is not
the same as bending the curve and then averaging (`mean(r(u)) ≠ r(mean(u))` on
anything convex), and the gap opens precisely when somebody holds a level for part
of the window — a thing an attacker does deliberately and an honest market does
not.

**There are exactly two routes to that state, and no third.**

1. Invert the base-rate oracle's own TWAR. The normal path.
2. Invert a TWAR rebuilt from Aave's cumulative indices — `variableBorrowIndex`
   for borrow, `liquidityIndex` for supply. This is not a weaker estimate: it is
   the same `ln(index_new / index_old) · YEAR / elapsed` that `IndexBaseRateV1`
   applies, computed from the pool rather than from the oracle that views it.
   Free, because the utilization walk already reads those indices at all twelve
   hourly blocks. Elapsed time comes from the reserve's own `lastUpdateTimestamp`,
   which rides the same response — not from a block count, which would be ~0.5%
   short over 12h.
3. Fail the tick.

The sampled mean utilization is **deliberately not** the fallback, even though it
is sitting right there on the live state. Both ways of reaching a fallback — an
unreadable oracle, or per-tenor readings pushed past the agreement threshold — are
things an attacker can cause. Leaving the sampled mean in place would let them
*select* the moment pricing dropped onto the one quantity this section exists to
replace, while they were shaping the window. Safe-but-unavailable beats
mispriced-but-available here.

The sampled mean survives as a diagnostic: the gap between it and the implied
state **is** the Jensen gap, which is the fingerprint of a shaped window.

---

## 4. The table

`models/mu_table.json`, calibrated from ~30k hourly observations of Aave mainnet
USDC spanning 2023-01-27 onward, across 34 IRM regimes.

Each cell holds **percentiles of a mean**: the 5th and 95th percentile of

```
(average utilization over the next T days, in this channel)
  − (utilization at inception, in this channel)
```

split into the below-kink and above-kink channels, because a move's value depends
on which side of the kink it happens on (§2).

Percentiles *of a mean* because settlement is against a realized average, not
against an endpoint. This is also why the fair premium **falls** with tenor:
averaging over 365 days dilutes any deviation. See §9.

The 90-day block, as it sits in the file:

| bucket | n | n_eff | below p05 | below p95 | above p05 | above p95 |
|---|---|---|---|---|---|---|
| `<-50` | 60 | **2** | +0.218 | +0.431 | 0 | 0 |
| `[-50,-20)` | 4822 | 21 | −0.013 | +0.193 | 0 | +0.002 |
| `[-20,-5)` | 10668 | 61 | −0.123 | +0.093 | 0 | +0.004 |
| `[-5,0)` | 6002 | 156 | −0.151 | +0.017 | +0.000 | +0.007 |
| `[0,+5)` | 2232 | 226 | −0.140 | −0.001 | −0.002 | +0.005 |
| `[+5,+20)` | 3198 | 134 | −0.140 | −0.002 | −0.013 | +0.001 |
| `[+20,+50)` | 201 | **19** | −0.156 | −0.003 | −0.028 | −0.015 |
| `>+50` | **0** | 0 | — | — | — | — |

`n` is raw overlapping windows; `n_eff` is what survives down-weighting windows
that overlap, because one 30-day stress episode is one observation, not 720.

**Read the `n_eff` column.** Data is thickest around the kink and collapses at both
extremes — exactly inverse to where the premium matters. §7 is the answer to that.

---

## 5. Interpolation

Cells with `n ≥ 30` become anchors, positioned at each bucket's **empirical mean
x**, not its midpoint. A live `x` blends the two bracketing anchors linearly;
outside the anchor range the nearest cell is used flat.

At 90 days the anchors span `x ∈ [−0.593, +0.255]` — that is
**`u ∈ [37.4%, 94.0%]`**. Above 94% utilization the model is reading one flat
cell, not 96% as the bucket labels suggest. Worth knowing; §7 and §12 show why it
is not a hole.

---

## 6. From utilization moves to rate moves

```
up_engine = slope_below · max(0, below_p95) + slope_above · max(0, above_p95) + gov⁺
lo_engine = slope_below · max(0, −below_p05) + slope_above · max(0, −above_p05) + gov⁻
```

Two things to notice.

**The `max(0, …)` is a sign gate, and it is load-bearing.** Each quantile bounds
exactly one side. Above the kink the empirical band predicts *reversion* — even
its 95th percentile has utilization falling back — and the gate refuses to let
that reduce the offer. The model never bets on mean reversion in its own favour.

**`gov` is the governance add-on**: the expected cost of Aave changing the curve
while a swap is open, measured as `P(event) × E[cost | event]` over the historical
panel. Each cell charges one direction only — hikes get likelier under stress,
cuts likelier in slack.

Two priors sit on top of it, both in code so the table stays pure data:

- **across utilization** — `gov⁺` cannot fall as utilization rises, `gov⁻` cannot
  fall as it drops. A censored cell must not erase risk its neighbours measured.
- **across tenor** — `gov` cannot fall as tenor lengthens. A longer window
  *contains* a shorter one, and a change landing `s` days in leaves a gap for
  `T − s` of `T` days. Without this the fitted numbers priced a 90-day swap below
  a 60-day one.

### Channels with no events

`r0` has been 0 across all 34 regimes; the reserve factor has been 0.10 since
2023. Both are carried through the calculation, so both charge ~0 — **a measured
low frequency, not an unwired channel.** A future change plus a recalibration
populates them automatically. This is deliberate and is the actuarially fair
answer; it is *not* a gap filled elsewhere.

---

## 7. The two guards

This is where most of the number comes from at extreme states, and it is the part
worth understanding properly.

**Below the kink, the offer is anchored.** Without it the offer tracks the base
rate down without limit, so supplying into the pool for a few hours buys a fixed
rate cheaper than the honest one — measured at +56bp for about $1k. The anchor
pins the offer at *kink-rate plus dispersion*, taken as a `max` against the engine
so it can only ever widen.

**Above the kink, the bid is anchored.** The mirror: without it, pushing
utilization up for a few hours sells into an inflated bid.

The kink is the right anchor because the restoring force below it is ~29× weaker
(§2) — a manufactured low state does not mechanically correct, so the offer must
not price as though it will.

### What the guards actually produce

Convert to absolute rates and the design becomes one sentence:

| | quote | across |
|---|---|---|
| offer, below the kink | **flat at 5.45%** | every state from u=0 to U* |
| bid, above the kink | **flat at 3.26%** | every state from U* to u=1 |

**However far you crash utilization, you cannot buy a fixed rate below 5.45%.
However high you push it, you cannot sell into a bid above 3.26%.** That is the
manipulation defence, and it is why moving the pool does not move the quote on the
side you would want to move it.

---

## 8. The floor

50bp per side, so a minimum quoted spread of 100bp. It covers the information edge
between the live rate and the 12-hour average (measured at ~40bp at the 95th
percentile) plus operational slack.

It binds mainly at 1 day and on the bid side in calm states. Where it binds it is
*larger* than the engine's own answer — it adds protection rather than substituting
for a missing number.

---

## 9. Tenors the table does not cover

Only 1, 30, 60 and 90 days are calibrated. **180 and 365 reuse the 90-day cells
and add a flat cushion** of +100bp and +200bp per side.

This is a stated judgement call, not a calibration. Realized dispersion supports
*no* positive markup — window averaging makes the fair long-tenor premium fall
(§4) — so the cushion covers persistent horizon risk the model does not represent.

At `u = 0.90` the 90-day spread is 2.21% and the 365-day spread is 6.21%, of which
**4.00pp is the cushion.** Roughly two-thirds of the longest quote is this choice.
It needs ratifying, not explaining.

---

## 10. Composition

The two sides of a market pair read **different base-rate oracles in different
units** — the pay-fixed side a compounded quote, the receive-fixed side an
un-compounded one, enforced at market creation. So:

```
up = bump(base_cc + up_cc) − baseRate      the fixed side is compounded
lo = lo_cc                                  the floating side never is
```

Composing both in one basis is invisible at today's rates (~2bp at 365 days) and
1487bp at a 50% rate. See `CONVENTIONS.md`.

---

## 11. Pricing through a governance change

The base rate is a 12-hour average, and Aave's Risk Steward can move the curve
with no vote and no timelock. For one window afterwards the published quote
describes a mix of the old and new curves, and two separate things go wrong.

**The state.** Inverting through the live curve returns the wrong utilization. We
blend instead: at elapsed fraction `w` the window holds `1−w` of the old curve and
`w` of the new, so invert `(1−w)·r_old(u) + w·r_new(u)`. Correct throughout the
window, where either curve alone is correct only at one instant.

The error this removes is `rate error ÷ slope`, so by §2 it is **~29× larger below
the kink than above it** — a 50bp stale rate is 8 percentage points of utilization
below the kink and 0.1 above.

**The level.** The base rate itself is stale and we cannot fix it, so the
un-absorbed part of the step — `(1−w)·Δ` — is added to the premium. One-sided: a
hike leaves the offer cheap, a cut leaves the bid rich. It decays to zero on its
own as the window absorbs the change.

**This is not diluted by tenor.** The window is how long the door stays open, not
how long the error lasts: the rate is locked at entry for the whole term, so a
50bp-stale base rate is 50bp wrong for all 90 days.

The reserve factor is included, because it is governance-set and moves the supply
rate while leaving borrow untouched — with the direction inverted, since raising
it *cuts* the supply rate.

---

## 12. The numbers

### Decomposition, 90 days

| u | x | μ→up | gov⁺ | **up** | μ→lo | gov⁻ | **lo** |
|---|---|---|---|---|---|---|---|
| 0.50 | −0.457 | 1.53% | 0.00% | **3.28%** | 0.00% | 0.77% | **0.77%** |
| 0.85 | −0.076 | 0.95% | 0.12% | **1.76%** | 0.59% | 0.34% | **0.93%** |
| 0.90 | −0.022 | 0.97% | 0.27% | **1.54%** | 0.65% | 0.01% | **0.67%** |
| 0.92 | 0.000 | 0.84% | 0.60% | **1.45%** | 0.74% | 0.00% | **0.74%** |
| 0.94 | +0.250 | 0.00% | 3.44% | **3.50%** | 4.10% | 0.00% | **3.24%** |
| 0.96 | +0.500 | 0.00% | 3.49% | **3.55%** | 4.16% | 0.00% | **5.74%** |
| 1.00 | +1.000 | 0.00% | 3.49% | **3.55%** | 4.16% | 0.00% | **10.74%** |

Below the kink `up` exceeds the columns because the anchor (§7) is binding.
Above the kink `lo` is below its columns for the same reason on the other side.
Above the kink the offer is **entirely the governance term** — the μ engine is
sign-gated to zero by mean reversion.

### What it buys, 90 days

| u | baseRate | **offer** | pool loses if avg u > | **bid** | pool loses if avg u < |
|---|---|---|---|---|---|
| 0.85 | 3.70% | 5.45% | 93.16% | 2.77% | 63.60% |
| 0.90 | 3.91% | 5.45% | 93.16% | 3.25% | 74.66% |
| 0.92 | 4.00% | 5.45% | 93.16% | 3.26% | 74.87% |
| 0.94 | 6.50% | 10.00% | 96.80% | 3.26% | 74.87% |
| 0.96 | 9.00% | 12.55% | 98.84% | 3.26% | 74.87% |
| 0.98 | 11.50% | 15.05% | **100.00%** | 3.26% | 74.87% |
| 1.00 | 14.00% | 17.55% | **100.00%** | 3.26% | 74.87% |

Two things to read off this. The offer's break-even reaches 100% at high
utilization — **the pool cannot lose on that side there**, because realized
utilization cannot exceed 100%. And the flat columns are §7: one constant quote
on each guarded side.

### All six tenors

| u | | 1d | 30d | 60d | 90d | 180d | 365d |
|---|---|---|---|---|---|---|---|
| 0.90 | up | 1.20% | 1.35% | 1.28% | 1.54% | 2.54% | 3.54% |
| | lo | 0.50% | 0.50% | 0.61% | 0.67% | 1.67% | 2.67% |
| 0.92 | up | 1.11% | 1.26% | 1.19% | 1.45% | 2.45% | 3.45% |
| | lo | 0.50% | 0.55% | 0.63% | 0.74% | 1.74% | 2.74% |
| 0.94 | up | 0.50% | 1.75% | 3.50% | 3.50% | 4.50% | 5.50% |
| | lo | 2.72% | 3.05% | 3.13% | 3.24% | 4.24% | 5.24% |
| 1.00 | up | 0.61% | 1.84% | 3.55% | 3.55% | 4.55% | 5.55% |
| | lo | 10.22% | 10.55% | 10.63% | 10.74% | 11.74% | 12.74% |

At 1 day above the kink the offer is the floor. That is correct: the engine's own
answer there is 0.39% and the floor is 0.50%. The break-even is +0.40 percentage
points of utilization against a measured 95th-percentile one-day move of +0.31 —
covered, but the thinnest margin of any tenor.

---

## 13. What this does not cover

Stated plainly, because a model is only defensible if its edges are known.

- **A move beyond the 95th percentile.** By construction. The premium is a p95
  charge; the LP's remaining protection is collateral.
- **A governance change larger than the historical mean.** The add-on is an
  expected cost, not a bound.
- **A parameter with no events on record** charges ~0 (§6). Correct arithmetic;
  whether it is the right *policy* for something governance can change at will is
  an open decision.
- **180 and 365 days are not calibrated** (§9).
- **Above 94% utilization the 90-day model is flat-extrapolated** (§5) from a cell
  with 19 effective observations. The break-even table shows the offer is still
  covered there, but by the curve's steepness rather than by the estimate.
- **Deliberate manipulation** is priced by the settlement gate, not here.

---

## Where the supply engine differs

Same table, same coordinate, same guards. Everything above holds. Five real
differences, all of them consequences of one fact: **`supply = borrow(u) · u ·
(1 − RF)` bends, where borrow is straight lines.**

**1. The slopes are level-dependent.** Borrow's channel slope is the IRM slope
itself — no rate level required. Supply's is the derivative of a product,
`(1−RF)·(r_b(u) + u·slope)`, so it consumes the live base rate *and* the reserve
factor. Both are quorum-read; supply refuses to quote without the pool config
rather than guess an RF.

**2. The re-anchor drift is exact rather than structural.** Below the kink,
borrow's drift is `r1 · x_norm` — the levels cancel algebraically, which is why
borrow never needs `r0`. That cancellation does not survive the `·u·(1−RF)` map,
so supply computes `g(u) − g(u_kink)` outright.

The anchors still produce **flat quotes**, and on supply they are exact: the
implied state is defined by `g(u_incept) = baseRate`, so the baseRate cancels
term-for-term and the offer sits at `g(u_kink) + dispersion` regardless of
utilization. On the live table: offer flat at **4.549%** everywhere below the
kink, bid flat at **2.162%** everywhere above it.

**3. The reserve factor is a live pricing input, worth ~45bp per 10pp.** RF
0.10 → 0.20 moves the flat offer anchor 4.549% → 4.097%.

**4. The inverse solves a quadratic**, including mid-transition. The blended
inverse was initially thought to need a numerical search; it does not — on any
segment between the two kinks the blend collapses to `A·u + B·u²` with `B > 0`,
so it has one positive root. Both sides now invert their own blend.

**5. Convexity makes the linearized channel slightly cheap.** A straight line
under a bending curve understates an upward move: 1.1bp at Δu=0.01, 4.5bp at
0.02, 28bp at 0.05. The largest above-kink move the table forecasts is 0.7pp,
where the error is about half a basis point — bounded, and not worth correcting.

### The numbers, 90 days

| u | supply rate | offer | bid | offer break-even | headroom |
|---|---|---|---|---|---|
| 0.85 | 2.83% | 4.55% | 1.69% | 93.1% | +8.1pp |
| 0.90 | 3.17% | 4.55% | 2.10% | 93.1% | +3.1pp |
| 0.92 | 3.31% | 4.55% | 2.16% | 93.1% | +1.9pp |
| 0.94 | 5.50% | 7.50% | 2.16% | 95.8% | +1.8pp |
| 0.96 | 7.78% | 9.80% | 2.16% | 97.7% | +1.7pp |

Because the offer is flat below the kink, its break-even is flat too — so
headroom *grows* as utilization falls. The further someone crashes the pool to
buy a cheap fixed rate, the further they must push it back to profit.

At 1 day above the kink the offer is nothing but the floor, exactly as on borrow;
headroom is **+0.45pp** against a measured p95 one-day move of +0.31pp — thinner
than any other tenor, and slightly better than borrow's +0.40pp.

### Open on this side

- **At 365 days the bid goes negative below the kink.** At u=0.85 the supply rate
  is 2.83% and `lo` is 3.14%, so the implied bid is −0.31%. Not a contract hazard
  — `riskPremium` is a `uint256` the floating buyer *pays*, and nothing on-chain
  ever computes `baseRate − lo` — but that leg will not trade. The cause is the
  flat 200bp cushion being a 63% loading on a 3% rate where it is 51% on borrow's
  3.9%. Argument for making the cushion a fraction; belongs in the ratification.
- **The μ tenor wobble** (§ below) shows on this side too, and is not
  supply-specific: the two engines share the μ cells.
