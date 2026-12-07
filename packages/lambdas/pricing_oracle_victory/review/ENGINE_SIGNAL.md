# The signal engine — short-tenor premium, and why it exists

> `models/signal_premium.py` + `models/calibrate_signal.py` + `data/index_history.py`.
> Serves the 1-day Aave mainnet USDC borrow market (`aave-mainnet-usdc-borrow-1d`)
> and, on its own calibration, the 1-day Aave mainnet USDT borrow market
> (`aaveUsdtBorrow1d`, parked until its oracle exists — see "One engine, two
> markets" at the end). Numbers throughout are from the committed USDC panel:
> hourly variable-borrow index, 2023-01-31 → 2026-08-26, 31,055 rows,
> `research/data/aave/mainnet/usdc/raw` (the research pipeline's parquet; file
> hashes and manifests are in the artifact), unless a section says USDT.

## Why a second engine

The utilization engine prices off distance-to-kink, using calibrated quantiles of
forward utilization moves. Over a 1-day horizon those quantiles say almost
nothing, so its quote is floor-dominated — effectively flat.

A flat quote is minable. Fading it against its own trailing mean is a real
strategy, and at the production 50bp floor a 1-day market is unusable anyway:
`drag = M·fees/(base+fees)` puts 50bp at ~90% of buyer collateral per day at 8x,
and the live ~59bp quote past 100% — liquidated on an unchanged rate.

So: different tenor, different binding constraint, different model. Not a variant
of `risk_premium`; it shares only `compose_up`/`compose_lo` (one definition of the
tenor bump) and never calls the utilization engine.

## The model

```
sigRev = base   − mean72h           mean reversion; >0 favours BUY_FLOATING
sigMom = spot2h − max(quiet, calm)  quote lag;      >0 favours BUY_FIXED

up = anchor − κ_rev·sigRev + κ_mom·sigMom       BUY_FIXED  (offer)
lo = anchor + κ_rev·sigRev − κ_mom·sigMom       BUY_FLOATING (bid)

lo = max( lo, min( (spot2h  − max(r0+r1, mean72h))⁺ , r2 ) )    spike ratchet   (bid)
up = max( up, min( (mean72h − max(base,    r0+r1))⁺ , r2 ) · ramp(base) )    reversion floor (offer)
both = max( ·, floor_min )

ramp(base) = clip( (base − (r0+r1 − 5bp)) / 5bp , 0, 1 )   1 at the kink rate, 0 5bp under it
```

`base` is the TWAR over the base-rate ring's window (`TWAR_HOURS` = **24h**, the
`_24h` rings of #1280/#1281) — the rate the swap is struck at. The momentum
reference is the higher of two levels, both of which ignore the whale's nightly
excursion (next section): `quiet`, the median of the 3h windows over the trailing
72h (`QUIET_HOURS`), and `calm`, the strike's own 24h window with the routine's
slot (`Routine.cut_utc`, 23:00 → 01:00 UTC on USDC) cut out. With no excursion
in the window all three are the same number and sigMom is the plain
spot-vs-strike gap. The routine is the market's, declared on the model in
`models/registry.py`; a market with none (USDT) has `calm == base`.

Shipped: **anchor 2bp, floor_min 1bp, κ_rev 0.1, κ_mom 0.65** — pinned
(`selection.method = "pinned"`, see Calibration) and recorded in
`models/signal_params_aave_mainnet_usdc.json` with a content hash over the
parameters and panel span, and the panel files' hashes and manifests beside it;
the code default is asserted equal to it.

All five inputs are CC per-year, rebuilt from one cumulative-index walk
(`data/index_history.py`): 3h grid over **96h** — the 72h mean averages a
*trailing* 24h window, so its oldest term is 72+24 back — plus an extra sample at
2h, plus two clock-aligned samples at the last 23:00 and 01:00 UTC before the
read block, the edges of the calm level's cut. 36 calls per provider per tick, and
only for this engine — plus the strike error's 52 (below), 88 in all. The quiet median is built from consecutive grid points, so
it costs no extra call; the calm level costs the two clock samples (the grid is
anchored on the read block, so its points land on the cut edges only by chance).

`base` comes from that reconstruction, not from the base-rate oracle's own
published TWAR, even though the adapter reads it. The oracle's window boundaries
don't align with this grid, so mixing sources puts a constant offset into
`sigRev` — a permanent tilt that would never look like a bug. The oracle read
survives as a cross-check (`base_reconstruction_divergence` alert, 25bp). Note
the oracle also interpolates its boundary index between anchors spaced up to
half its window apart, which smears a short excursion across the reads on either
side of it; the reconstruction does not, so the two can differ by ~10–20bp for a
few hours after a spike without either being wrong.

Fails closed: these are the quote *and* both guards' reference levels, not a
refinement, so an unreadable window skips the tick.

## The whale routine, and why sigMom is not referenced to the strike

Since 2026-01-22 a supplier withdraws ~8% of Aave mainnet USDC for ~30 minutes
every night at ~23:50 UTC (on-chain: supply 2386.7M → 2195.9M, debt flat,
utilization 92.0% → 99.99%, rate 4.31% → 14.4%, back by ~00:20). Settlement
contains that spike, so the strike must too — a 24h TWAR holds it exactly once,
~21bp above the rate at every other hour.

Referenced to the strike, sigMom read that 21bp as spot *lagging* 22 hours a day,
and κ_mom charged the bid ~10bp for an edge the floating buyer does not have
(their settlement holds the same spike). Referenced to a level that ignores the
spike it reads zero on a quiet hour and is unchanged during the spike, where spot
is far above every reference. The 72h median is such a level: it follows a level
the rate actually holds (a 15h pin moves a 24h median fully, a 72h one not at all)
and ignores a 30-minute excursion.

### Why two reference levels

The median alone over-charged the offer on a genuine move. On 2026-09-22 the rate
had climbed ~9 hours earlier and held (spot 5.2%, strike 5.0%, 72h median 4.3%):
the strike had absorbed most of the move, the median none of it, and sigMom read
the whole climb as quote lag — BUY_FIXED at 54bp against a spot-vs-strike gap of
~20bp. A move that has held for most of a day is in the buyer's strike; the
momentum charge should cover only what is not.

The `calm` level is the strike's own 24h window with the routine's slot cut out,
so it carries a genuine move exactly as the strike does and ignores the spike as
the median does. Read back at that block: calm 4.77%, spot 5.17%, offer **25bp**
(κ_mom × 40bp) against 53bp deployed. The calm level sits ~23bp under the strike
— the strike holds one spike, the calm level none — and that is the right gap
to charge from: the buyer's settlement holds a spike too, so the spike share of
the strike is not an edge for either side, and the edge if the new level holds
is spot minus the strike's *calm* part, not spot minus the strike. Cut at the clock
(23:00 → 01:00 UTC) rather than around a detected spike, because the routine has
started anywhere from 23:20 to 23:50 and ended by ~00:40 across months, so a
fixed 2h slot holds all of it with margin, and a level that needs no detection
cannot be gamed by shaping the spike. The two clock samples are the reads that
make the cut exact.

The calm level **alone** is unsafe, which is why the median stays. Referenced to
the calm level only, no κ on the grid clears the attack gate: chase-down
(BUY_FLOATING when spot < reference) earns **+33%** in the whale span. The
mechanism is the asymmetry of the rate's moves. An upward excursion reverts
within hours, so the strike lags it briefly and the calm level is the right
reference. A decline after an excursion persists for days (April 2026: 12% → 6%
over a week), a 24h level follows it one day behind, and sigMom reads only that
day's step while κ_rev prices a bounce that does not come — so the floating buyer
who sells into every day of the slide wins every day. The 72h median holds the
pre-slide level for a day or two, reads the whole slide as spot below reference,
and charges it. `max(quiet, calm)` takes the calm level on the way up and the
median on the way down: an up-move is charged for its lag, a down-move for its
whole extent. That is the direction the moves justify — up-moves are the ones
that revert.

**This is only correct against a 24h strike.** Under the 12h ring the strike holds
the spike at double weight for the 12h after midnight and not at all for the
other 12h, so a floating buyer entering post-spike *does* have an edge (~27bp
against a 24h settlement), and the strike-referenced sigMom was cancelling it.
Scored on the panel with the pre-change κ (0.1, 0.45), whale regime:

| strike | sigMom reference | chase-down attack (BUY_FLOATING when spot < strike) | median lo | floating win rate |
|---|---|---|---|---|
| 12h | strike | −6% | 15bp | 18% |
| 12h | quiet | **+21%** | 3bp | 36% |
| 24h | strike | −22% | 13bp | 9% |
| 24h | quiet, 72h | −6% | 2.5bp | 28% |

So the window and the reference move together, and neither may run against a
market on another window. The real-USDC 1d market was recreated on the `_24h`
wrappers in #1297 (its pre-#1280 wrappers could not retarget). `test_contract_compat`
pins `TWAR_HOURS` to the ring every real-token mainnet 1d row reads; the kUSD test
market (MockERC20) stayed on the 12h wrappers by Vince's choice and is excluded —
it reads the same posts, so its quotes carry the 12h/24h mismatch, in funny money.

## The routine window: open during the whale's spike

The reference fixes the 22 hours after the spike. It does nothing for the
spike itself: while the whale's withdrawal is live the 2h spot sits at ~6.8%,
so the ratchet (~250bp on the bid) and the momentum term (~160bp on the offer)
shut both sides for ~2h a night — the breaker treating a scheduled 30-minute
flow as a stress event. Under a 24h strike that closure protects nobody: every
24h window holds exactly one spike and the swap realizes exactly one, at every
entry time, so a routine-sized spike in the routine's slot is not an edge for
either side. The decision (2026-09-18) was to stay open during the routine, the
simplest way that still charges anything beyond it.

Inside a fixed window, `Routine.window_utc` = 23:00 → 03:00 UTC on USDC (the
routine has started anywhere from 23:20 to 23:50 across months, lasts up to ~50
min, and the 2h spot carries it for two hours after; the window leaves margin
either side), the ratchet and the momentum term see a substitute spot: the real
2h spot with at most the routine's allowance shaved off its rise above the
momentum reference (a spot at or below the reference passes through untouched,
so a downward move is charged exactly as at any other hour),

    allowance = (r0 + r1 + r2 − reference) · Routine.max_minutes / 120

the lift a spike at the curve's top rate lasting `max_minutes` (60 on USDC,
margin over the longest spike seen) puts on a 2h average. It scales with the
live curve and the reference, so a governance change or a rate shift needs no
retune. A routine-sized spike prices at the anchor; a deeper or longer one is
charged for the excess; outside the window nothing changes; no routine, no
clock or no reference level → window off, guards on.
Reversion and the offer floor read base and mean, not spot, and are untouched.
The clock is the read block's timestamp (the quorum anchor's), never the
Lambda's wall clock, and every quote records `routine_active`,
`routine_allowance_cc` and `guard_spot_cc`; an `entry_closed` alert carries
`routine_active` so a closure inside the window reads as "bigger than the
routine", not "the whale".

No address is checked. A spike of the routine's size in the routine's slot
matches expectation whoever causes it (the whale is a supplier,
`0x56957e41…0149`, ~8% of the reserve; another actor producing the same spike
would need the same ~$190M and would gain nothing from it under a 24h strike as
long as the routine recurs). What the window gives up: a one-off spike in the
slot on a night the routine does NOT happen is charged only above the allowance
— about a spike's contribution to the 24h strike, ~20bp, for a bounded 4h a
day. Accepted as good-not-perfect for a low-capital market. The replay cannot
test this (hourly panel, the routine is a 30-minute event); it is verified on
the first nights of posts after deploy.

## Strike error: the rate the swap is struck at is not the true TWAR

The engine prices against its own reconstruction of `base` — exact — while the
swap strikes at the base-rate ring's number. They differ in one place.
`IndexBaseRateV1` reads the live index at the window's head but interpolates
the index at its far boundary, geometrically, between ring anchors spaced up to
half the window apart (24h window, 12h spacing on both 1-day rings). Across a
flat bracket that is exact. With the routine's spike inside the bracket it
spreads the spike over 12h, so for hours after the boundary passes last night's
spike the strike still holds part of it:

| 2026-09-27 (UTC) | true 24h TWAR | ring's strike | strike − true |
|---|---|---|---|
| 23:37 (the 26th), before the boundary crosses the spike | 4.569% | 4.545% | −2bp |
| 00:47, a BUY_FLOATING entry | 4.527% | 4.720% | **+19bp** |
| 04:47 | 4.522% | 4.633% | +11bp |

The signals read no edge there — they are measured against `base`, which holds
one spike exactly as settlement will — and the bid was 1.6bp. Receiving fixed
on that strike is a ~17bp edge. It also funds the synthetic exit a spike harvest
needs when early exit is off: hold the receive-floating swap through the spike,
then offset it with a BUY_FLOATING struck on the inflated rate.

`data/strike_error.py` measures it. Head cancels between the two rates, so

    e(t) = (ln I_true(b) − ln I_interp(b)) · YEAR / W,     b = t − W

depends on the boundary alone, which is history: the ring's anchors are on-chain
and the source's index at `b` is an archive read. So the error of every strike
the next post will price is known before it is posted. The read samples the
boundary every 2 minutes from 2 minutes before the tick to 22 after (the post
stands until the next 15-minute tick), then every 10 minutes out to an hour, at
real blocks with their own timestamps — no alignment error, only up to ~1.7bp
missed between fine samples at the steepest part of the crossing — and hands
the engine the range. The hour's tail is for a post that outlives its tick: a
tick fails closed and leaves the last post standing, so the range must already
hold any peak the boundary reaches before the next post is likely to land. The
coarse steps read that peak to within the slow drift either side of it (the
error runs from its minimum at the spike's start to its maximum at its end, and
moves slowly elsewhere). On the 2026-09-26 23:37 tick, the fine samples top out
at +12.4bp; the tail reads the crossing's +20.3bp peak 40 minutes out. Each side pays the end
that hurts it, beyond a tolerance:

    lo += (max e − tol)+        up += (−min e − tol)+

added on top of both guards, not inside their `max`: they price different gaps.
`tol` is 4bp (`strike_error_tolerance`, in the artifact, overridable per entry
like the other four). It is a deliberate allowance, not a noise band: a
well-timed entry keeps `tol − lo_signal`, ~2bp at the 2bp anchor — about $27 on
$50M for a day, against ±$270 of variance from the size of the next night's
spike. At 00:47 the bid becomes ~1.6 + 15.3bp, the effective fixed ~4.55%
against the ~4.53% the swap will realize. The synthetic exit on a night the
routine recurs nets about −$110 on $50M.

It is not a timing signal and is not calibrated. The hourly panel has no ring,
so `e` never enters the κ sweep (`calibrate_signal.quote` passes none and the
calibrator ≡ runtime identity holds with it absent). It only ever raises a
premium, so every attack figure below is an upper bound on what an attacker
earns with it on; an honest buyer pays it only while the strike is off in their
own favour.

The read is part of the quote: an unreadable or inconsistent ring skips the
tick. It rebuilds the ring's current TWAR from the same reconstruction and
refuses to price if that misses `realizedTwar()` by more than 0.5bp — a retarget
to a contract this does not model, or a binding minimum (both rings' minimum is
0 today). The divergence alert now nets the measured error out, so what it
reports is the reconstruction's own. The physical bound on `e` is a two-level
rate over one bracket, `(r1 + r2)·span/(4W)` — 176bp on USDC at 12h spacing —
and the engine clamps to it. Both 1-day markets strike on these rings; the kUSD
test market on the 12h wrappers reads the same posts and is charged the 24h
ring's error, which is test money.

## What the build got wrong first

**The ratchet was level-keyed.** Anchored on the kink rate alone, and the
above-kink channel is `r2/(1−u*)` ≈ 100bp of rate per 1% of utilization — so one
point over the kink produced a 100bp bid, 162% of collateral at 8x. The source
doc reports the current regime at 89.6–92.7% utilization against a 90% kink, so a
guard described as one "calm-state users never see" would have fired most hours.
Re-anchored on `max(kink, mean72h)`: a rate that has been high for days carries
its mean up with it and the guard stays inert; anything moving faster still trips
it, including a pin layered on an already-elevated level. Engagement fell 23.8% →
12.9% of hours. This is the same principle §7 of the source doc applies to its
optional up-side term — key on change, not level.

**The backtest over-paid winning trades.** `roc()` capped the buyer's upside at
`M·base/(base+premium)`. The pool locks `notional·base·T/(M·YEAR)` and can pay no
more, which as a fraction of the buyer's slightly larger collateral is
`base/(base+premium)` ≈ 98% — **no factor of M**, because leverage scales stake and
backing identically. Found by asking what the pool's worst trade was and getting
−794% of collateral, which it has no way to pay. The error inflated *wins*, so it
inflated *attacks* most: worst attack at κ=0 is +13.5%, not +72.3%. Every κ chosen
before the fix was tuned against phantom numbers.

**The offer had no guard.** The bid carried the ratchet; the offer carried κ
alone. From May 2026 Aave USDC sat pinned at its kink: the rate at ~4% most hours,
spiking above, never meaningfully below (the below-kink channel is `r1/u_kink` ≈
4bp per point of utilization). A quote at the kink under a 72h mean held ~25bp
above it by spikes has most of a reversion *up* ahead of it, and κ_rev 0.1 charged
2.5bp for it. On the extended panel, buying fixed on that signal (fade-cheap)
earned **+30.1% ROC per day at an 86% win rate**. The pre-May panel had scored it
at −1.1% — the thinnest margin on the table — and the Limits section named the
missing regime. The sign-flipped ratchet (anchored on the kink) does not fix it:
83% of those trades sat a few bp *below* the kink, so it fires, but its magnitude
is the gap to the kink (median 4bp), not the gap to the mean (median 25bp); it took
the attack to +23.5%. The floor that works measures the gap from the kink up to
the mean, and is keyed on the 12h quote the buyer strikes at rather than on spot
(spot-keyed binds 73% of at-kink hours for the same close at a third more honest
cost). It is inert below the kink, where the mean has no restoring force behind it.

**The calibrator pooled regimes.** Its rule took the lowest attacker PnL inside an
honest budget on the whole panel. The at-kink span is 8.5% of rows, so pooled it
was averaged away, and on the extended panel that rule ran to κ(1.0, 1.0): a
28.7pp one-tick move against the oracle's 20pp `maxRateChangeWad`, i.e. a guard
that lands over two posts. It now scores every span separately (below).

**κ_mom 0.8 was fitted to the pre-May regime.** The Limits section had it as the
parameter most at risk of being fitted to an imagined adversary. In the at-kink
regime the momentum signal is large most hours (spot vs the 12h quote is volatile
when the rate spikes), so κ_mom 0.8 priced BUY_FLOATING out of the market: a 5%
win rate and a 26bp median spread, against 37% at κ=0. The two-sided honest
average (−28%) hid it. At 0.45 the floating side wins 18% of the time in that
regime, and the momentum attacks κ_mom defends stay at −65% / −6%.

## Calibration

`models/calibrate_signal.py` sweeps (κ_rev, κ_mom) over the panel, reporting both
halves: attacker ROC per timing strategy, and what a directionless buyer earned.

**Selection is per regime.** `--regimes 2026-01-22 2026-05-08` cuts the panel
where the market changed character: the whale routine starting, then the pool
pinning at its kink. A grid point is feasible only if, in *every* span and
pooled, every timing strategy earns at most `--max-attack-roc` (−1%: a margin
under zero against sampling noise — the at-kink span is ~110 independent days), a
directionless buyer earns at least `--min-honest-roc` (−30%), and the worst
one-tick move at the live curve is under `--max-one-tick-move` (20%, the deployed
cap). Among feasible points the rule takes the one cheapest for a directionless
buyer, ties to the smaller κ. That is the frontier the first parameter set was
hand-picked from, made the rule. It **raises** if nothing is feasible rather than
returning the least-bad option.

**The shipped κ is pinned, not the rule's pick.** Under the two-level reference
32 of 231 grid points are feasible and the rule's cheapest is κ(0.0, 0.55):
honest −17.1%, 8.5bp median spread, against −17.9% and 9.0bp at the shipped
κ(0.1, 0.65). κ_rev = 0 switches the reversion term off — the calm level absorbs
much of what sigRev used to price, so the data no longer needs it to clear the
gate. But the reversion charge on the bid when the rate is above its mean is a
deliberate part of the design (the market assumes reversion), so the artifact is
pinned at the previously shipped pair (`--k-rev 0.1 --k-mom 0.65`,
`selection.method = "pinned"`, `selection.cli` regenerates it) and the choice is
left to the designer. The cost of keeping it is ~0.5bp of spread and under a
point of honest ROC. A calm-only reference has **no** feasible point (the
chase-down attack, previous section).

The harness rebuilds the signals exactly as `data/index_history` does — same grid,
same windows, same formula. Calibrating on a differently-derived signal would tune
a model nobody deployed, and nothing else in the suite would notice. That
equivalence is the load-bearing test.

**The cost metric changed once, and it mattered.** It first counted hours where a
premium crossed `base/(M−1)` — where the fee consumes the buyer's whole collateral
— and called those unusable. Measured against outcomes, that label was wrong in
*opposite* directions per side: crossing on the bid meant a median −100%, crossing
on the offer meant **mean +27%**, because the expensive side is the side more
*likely* to win. A metric that scores a near-certain loss and a positive-expectancy
lottery identically cannot select κ. It now scores realized ROC per side, with
`beyond_reach` (premium exceeds a move 95% of days don't deliver) as the
symmetric usability measure.

## What the shipped parameters produce

Pooled over the whole panel (24h strike, two-level reference, routine window, κ(0.1, 0.65)):

| | value |
|---|---|
| random buyer win rate | 30.3% |
| random buyer mean ROC | −17.9% |
| median spread | 9.0bp |
| calm-state drag | 4.0% of collateral per day |
| worst one-tick move | 11.1pp (cap 20pp) |
| pool worst single trade | its locked backing — bounded by construction |

Every timing strategy is unprofitable in every regime:

| | pre-whale, 2023-01 → 2026-01 (25,867 rows) | whale, Jan–May 2026 (2,533 rows) | at-kink, May–Aug 2026 (2,643 rows) |
|---|---|---|---|
| fade-rich (BUY_FLOATING when quote > mean) | −23.4% | −33.8% | −16.9% |
| fade-cheap (BUY_FIXED when quote < mean) | −22.0% | −53.1% | −35.0% |
| chase-up (BUY_FIXED when spot > reference) | −14.9% | −16.0% | −13.5% |
| chase-down (BUY_FLOATING when spot < reference) | −18.3% | **−6.3%** | −10.5% |
| directionless buyer, mean ROC | −18.8% | −14.4% | −12.5% |
| BUY_FLOATING win rate | 27.4% | 23.0% | 27.0% |
| median spread | 10.2bp | 5.1bp | 6.2bp |

Chase-down in the whale span is still the binding constraint, and it is what the
median in the reference is for: on the calm level alone it is +33% there. A
floating buyer who enters on a quiet hour after the spike pays ~2bp for an edge
of ~0, and the strategy still loses. Chase-up is where the calm level shows: the
offer on a genuine move is charged for its lag rather than its whole extent, so
that attack loses less than it did under the median alone (whale span −32% →
−16%) while staying well inside the gate — the honest fixed buyer gets the same
relief. The at-kink span's median spread fell from 25.8bp (strike reference) to
6.2bp — the old spread was the whale, not the kink.

The routine window is in these numbers (the sweep prices every row at its own
clock, so it scores what the lambda posts). The hourly panel sees the 30-minute
routine only on the days its sample lands inside it, so this is a coarse check,
not a measurement of the window; the first nights of posts are.

The cost is on the pre-whale span: the 24h strike and the 72h median both move
more slowly than the 12h pair did, so an ordinary drift reads as a larger gap for
longer, and the median spread there is 10.2bp against 5.6bp under the 12h pair
(honest ROC −15.6% → −18.8%). That regime is three years of history the market no
longer looks like; it is scored so the parameters are not fitted to the routine
alone.

Win rates stay high where the premium is thin — the premium doesn't stop you
winning more often by timing, it charges enough that the extra wins don't pay.

### The anchor / κ split — the economic core

The anchor is a flat fee everyone pays; κ is paid only by whoever takes the
signal-favoured side, which is what timing *means*. Moving weight from anchor to κ
therefore moves the burden from directionless buyers onto timers. Measured on the
pre-May panel, before the offer floor existed — the ordering is what matters, not
the decimals:

| | random win | chase win | worst attack | LP take |
|---|---|---|---|---|
| 10bp anchor, κ(0.1,0.3) | 20.5% | 53.5% | −0.2% | 19.4% |
| 5bp, κ(0.3,0.5) | 26.5% | 49.9% | −8.4% | 16.7% |
| 2bp, κ(0.1,0.8) — first shipped | 32.1% | 41.5% | −1.1% | 14.2% |
| 0bp, κ(0.1,1.0) | 37.5% | 34.5% | −0.7% | 13.7% |
| *no premium at all* | *47.8%* | — | — | 0% |

κ by itself transfers nothing between buyers and the pool — the rotation identity
`up + lo = 2·anchor` holds exactly pre-clamp. The transfer happens at the **floor**:
the disfavoured side's raw premium would go negative, which the contract forbids
(`NegativeRiskPremium`, and E612 in `Utils.getRiskPremiumOracleRate`), so it clips
to `floor_min`. The rotation's downside is capped and its upside isn't. The two
guards are the other place the spread widens, and they widen it only on the side
whose edge they measure.

The ceiling on buyer win rate is the move distribution: median 24h move is 9bp, so
any premium of that order costs a large share of winnable days.

## Deployment coupling

Three constructor parameters of the 1-day `RiskRateOracle` are tied to numbers in
this lambda and must move with them:

| oracle parameter | lambda side | what holds it |
|---|---|---|
| `minRateBoundWad = 0` | `floor_min` (1bp) is the only floor a post has | the artifact refuses `floor_min ≤ 0`, an anchor under the floor, or a negative κ; a runtime `FLOOR_MIN` override below half the committed floor is ignored; `compute_signal_premium` clamps every side at the floor regardless |
| `maxAgeSec = 6h` | heartbeat 2h, strictly under half | `test_the_heartbeat_fits_inside_the_deployed_staleness_window` |
| `maxRateChangeWad` | must clear the one-tick worst move so a guard lands in one post. Both guards cap at `r2`, so at the acknowledged curve (r1 4%, r2 10%) the bound is **10pp in CC, ≈10.5pp as posted**, whatever κ the calibrator picks below that; the calibrator refuses any κ whose move exceeds the 20pp cap. The strike error adds its bound on top, set by the ring's spacing rather than by κ: 1310bp on USDC, **1926bp on USDT** — 74bp inside the cap on schedule; a keeper running hours late widens a bracket past it and the poster clamps across ticks | `worst_one_tick_move` in the engine, used by both the calibrator (`--max-one-tick-move`, without the strike-error corner) and `test_the_signal_engines_worst_move_converges_in_one_post` (vacuous until the oracle is in `_OURS`; the activation tripwire forces that); the strike-error corner at each ring's deployed spacing in `test_the_signal_worst_move_with_the_strike_error_still_lands_in_one_post` |

Production's 20pp cap clears the third; the legacy dev oracle's 1000bp would not.

## Tests

| file | what it holds |
|---|---|
| `test_signal_premium.py` | rotation identity, floor, ratchet inert/fires both ways, offer floor inert below the kink / keyed on the mean not the kink / keyed on the quote not spot / capped at slope2 / open on a settled rate / **ramps in over 5bp under the kink with no cliff, a reverted excursion below the kink (USDT 2026-09-29) leaves the offer open while the same history at the kink closes it, unchanged at or above the kink, the one-tick bound scans the kink corner**, **momentum reference: omitted ≡ strike (bit-identical), the reference is the higher of the median and the calm level, a routine quiet hour quotes the anchor, the strike reference taxes it (negative control), the spike still reads as momentum, a move the strike has partly absorbed is charged for its lag only, guards untouched by the reference**, **routine window: bounds, allowance = a 60-min pin at the curve's top, a routine-sized spike inside the window prices at the anchor, the same spike outside is charged as before (negative control), only the excess over the allowance is charged, a downward move inside the window is charged exactly as outside, reversion / offer floor / reference untouched, no clock or no reference → off, a market with no routine has no window at any hour (same spike at 01:00 and at noon, above what USDC posts)**, closure diagnostics, env-override validation (the five numbers only, incl. the floor bound), artifact validation (positive floor, non-negative κ, anchor ≥ floor, v1 and forged artifacts refused), **strike error: absent ≡ before, inside ±tol changes nothing, the bid pays the range's top and the offer its bottom beyond tol, a well-timed entry keeps tol − lo_signal, on top of a bound guard, rotation identity on the signal values, clamped at the physical bound, tolerance validated like the others, the worst-move corner** |
| `test_strike_error.py` | the contract's bracket (youngest left, oldest right, ring wrap), a flat rate has no error, a spike in the bracket matches the analytic `(b−a)(c−b)/(c−a)·Δr̄/W` both sides of it, a future strike needs a stored right anchor, **replayed from mainnet: +19.3bp at the 00:47 entry, the 23:37 tick already charges the crossing's peak from the hour's tail, 52 calls, a ring that misses `realizedTwar()` or reads invalid fails closed, a ring with no anchor after the boundary fails closed, the raw wrapper resolves to the same ring** |
| `test_index_history.py` | grid geometry (24h base, 96h span, 36 calls with a routine: grid + 2h + the two clock samples at the last 23:00/01:00 UTC, placed by the read block's clock on either side of midnight; 34 and no clock needed without one), `Routine` validation, the USDC routine's numbers, **no routine: calm == base, a nightly spike stays in, 34 samples, the sample count is the routine's too**, reduction against analytic rate paths, **the nightly routine: base holds one spike, the median and the calm level none, a spike anywhere in the cut is removed and one outside it stays; a genuine shift moves both levels; a 15h pin moves the calm level and not the 72h median; a move the strike has partly absorbed reads as its lag (ratio 22/13)**, fail-closed on short/frozen windows for the mean, the median and the calm level |
| `test_calibrate_signal.py` | calibrator ≡ runtime signals (incl. median, calm level and their max, on the routine; and with no routine) and ≡ engine quote (both guards; with and without a window), one path priced differently under each market's routine, the routine rides with the rows through a subset, the artifact records the routine as numbers (null without one) and the pool by name, the vectorised cut ≡ the runtime's, payout cap, panel time-axis guard, parquet ≡ CSV, crossing ≠ losing trade, per-regime selection (regime beats pool, cheapest honest wins, one-tick cap refuses, raises rather than least-bad), sweep scores one row per κ pair, artifact hash recomputes with panel hashes and manifests recorded outside it, artifact records the cut it was built with, shipped κ on the sweep grid, **artifact calibrated through the whale and at-kink regimes** with every constraint holding in each span |
| `test_signal_engine_wiring.py` | engine selection (USDC 1d with the nightly routine, USDT 1d with none, both through the builder; a util-bucket adapter refuses a routine), util-bucket emits zero extra calls (tripwire), the walk is given the read block's time and the market's routine and the quote records both reference levels, the read block's timestamp reaches the engine and clocks the routine window (no timestamp → a market with a routine refuses the tick), a market with no routine charges the same spike at midnight as at noon and more than USDC does inside its window, per-market posting policy reaches the orchestrator, alert dedup on condition not tick, archive carries the signals incl. both levels, **the strike error: read through the entry's wrapper at the walk's block, an unreadable one skips the tick, the quote carries the range, the cap follows the live curve and the bracket, no strike error or no wrapper refuses to price, the archive carries it, the divergence alert nets it out, a clamped error pages** |
| `test_registry.py` | every signal artifact records the routine its model declares and the pool it is for; the USDT 1d artifact is its own calibration (own pool, panel hashes and content hash; same anchor and floor by decision) |
| `test_config_stability.py` | market keys pinned as literals, production posting policy unchanged, all-rows checks resolve inactive rows by key only |
| `test_contract_compat.py` | per-oracle floor/bound, tenor vector, cadence; the signal oracle's deliberate `minRateBoundWad = 0`; signal worst one-tick move vs `maxRateChangeWad`; **`TWAR_HOURS` ≡ the real-token mainnet 1d markets' ring window**; each signal entry's `baseRateOracle` is a real-token 1d market's base wrapper on that window |

## Limits

- **One regime boundary, one at-kink span.** 2,643 hourly rows of overlapping 24h
  returns ≈ 110 independent days. The −1% attack margin is inside that noise;
  trust the sign and the ordering, not the decimals. Re-run as the span grows.
- **The honest budget binds in the at-kink regime** (−29.8% against −30%). That
  regime is expensive for a directionless buyer under *any* κ — −11% even at κ=0 —
  because the rate's asymmetry makes one side a loser most hours. Loosening
  `--min-honest-roc` is the lever if the market needs more defence margin than
  −1%; it is a judgement about buyers, not a fit.
- **The offer floor's margin is thin by construction.** As a `max` it prices the
  buyer to the expected reversion and absorbs the anchor underneath; fade-cheap
  sits at −1.3% in the at-kink span. A floor that *added* the anchor was measured
  and costs more honest ROC than the budget allows at the same κ.
- **The offer floor charged a finished excursion (fixed 2026-09-29).** The floor
  read where the *mean* was, not where the *rate* was. On Aave USDT a two-day
  excursion (4.38% → 6.07% on 09-26, back to 4.34% by 09-28) had reverted a day
  earlier, utilization sat at 92.2% against a 94% kink, and the offer was still
  closed at 68bp = mean − kink rate. A mean above the kink after the rate has
  left it is memory, not a pull; the lopsided bet the floor charges for exists
  only with the strike at the kink. The gap is now scaled by the strike's
  distance to the kink rate: full at or above it, zero 5bp (about one point of
  utilization) below, linear between. Replayed at the shipped κ on both panels
  as a hard switch and as 5/10/20bp ramps: the fade-cheap attack stays at
  −26% or better in USDC's at-kink span and ≤ −17% in every USDT span (bar
  −1%), the worst attack is unchanged, the directionless buyer gains ~1pt on
  USDC and ~0.5pt on USDT, the offer is closed ~1pt fewer hours, and the
  feasible set and the rule's pick do not move. The attack the floor exists for
  happens with the rate at the kink, so the ramp gives up none of it. 5bp over
  10bp: one point of utilization is "one small move from the steep channel";
  two is a move. The bid side of the same episode (the 72h median still 62bp
  above spot a day after the slide ended, +49bp momentum charge) was replayed
  too — counting the median only while spot is still under the calm level is
  safe but shifts charge onto the offer on bounces (USDT spread +0.9bp, fixed
  win rate 34% → 30%), so it was left alone; the median forgets in 36h.
- **Overlapping windows.** 31k hourly rows of 24h forward returns ≈ 1,300
  independent days pooled. Trust ordering over decimals.
- **The attack set is a reconstruction**, not the source doc's own backtest. κ is
  tuned against it and env-tunable per market for exactly that reason.
- **A 2bp anchor is a thin cushion.** The anchor is the only term not keyed to the
  two signals this model conditions on — it is what covers signals we haven't
  modelled. Raising it back is the first lever if something unmodelled shows up.
- **A live spike closes both sides**, not just the bid: mid-spike `sigMom` reaches
  ~833bp, so κ_mom lifts the offer past the entry threshold while the ratchet lifts
  the bid. Defensible (the struck rate is stale in both directions) but not the
  natural reading of the design. Under the nightly routine this happens on
  schedule for ~2–2.5 hours a day; the reference does not change it (spot is
  far above every reference mid-spike) and neither guard is routine-aware. Under a
  24h strike nobody has an edge during the routine spike, so that closure is lost
  volume rather than protection — a separate change, if wanted.
- **The momentum charge on a sustained up-move fades within a day.** The calm
  level carries a move as the strike does, so once the strike has absorbed it the
  momentum term reads ~0 — by design (the buyer's strike holds the move). The
  ratchet (spot vs the 72h mean) still fires on anything faster than the mean,
  and a pin held >36h moves the median too. Bounded by carry cost, as before.
- **The cut assumes the routine's slot.** The calm level cuts 23:00 → 01:00 UTC
  whatever happens; a routine that moves outside that slot lands in the calm level
  (~20bp, one spike in 22h), the reference follows it up and sigMom reads the
  spike as quote lag on the bid again — the pre-#1284 behaviour, on the calm
  level's window only, until the constant is moved. The median does not carry it,
  so `max` keeps the reference on the calm level in that case. Verified on the
  first nights of posts; a change in the routine's timing is a change to the
  model's `Routine` in the registry plus a sweep (the artifact records the
  routine it was built with, and `test_registry` holds the two together).
- **The routine changing.** Both levels read the rate live, so a whale that stops
  or grows is absorbed within a window; nothing in the engine assumes the routine
  persists. What does assume it is the *calibration*: κ(0.1, 0.65) was chosen
  with the routine in two of three spans. Re-run the sweep if it ends.
- **Borrow side only.** Both guards anchor on the borrow curve's kink rate; the
  supply map's is a different number. The adapter refuses `side="supply"`.

- **The strike error is covered for an hour, not for `maxAgeSec`.** Each post
  charges the error's range over the next hour, so a post outlived by up to
  about four failed ticks still errs high — every fail-closed path (the
  `realizedTwar()` cross-check, a keeper so late that no anchor follows the
  boundary, 52 more quorum calls) is such a failure. The cost is paid every
  night, not only on failure: for up to an hour before the crossing's peak, the
  bid carries that peak rather than the entry's own smaller error — up to ~15bp
  above `tol` for receive-fixed buyers, falling to zero as the peak arrives.
  Past an hour of failed ticks the post can read low again, bounded by
  `maxAgeSec` (6h); covering that would charge the peak for six hours a night.
  Watch for failed ticks inside 23:00–01:00 UTC.
- **The edge left is `tol − lo_signal`, not `tol − anchor`.** 2bp at the anchor,
  up to 3bp when the signals hold the bid at its 1bp floor (2.7bp at the
  2026-09-27 entry, bid 1.36bp), plus the 2bp posting bar while the error rises.
- **The clamp pages.** `strike_error_clamped` fires when the error exceeds its
  bound on the live curve — a bad read, or an IRM change inside the bracket
  (the bound assumes the current slopes); the post is charged at the bound.
- **Composition can alternate.** The signal entries now carry `baseRateOracle`,
  so quotes compose exactly in CC (sub-bp against the approximation). That read
  is still fail-open while the strike-error read of the same wrapper is not, so
  a tick where only the former fails composes approximately — far inside the
  2bp posting bar.

## One engine, two markets: Aave mainnet USDT

The engine is market-blind: the model, the artifact schema, the posting bars and
the calibration harness read nothing USDC-specific. What *was* USDC-specific
were three code constants — the routine's cut (23:00 → 01:00), the guards'
window (23:00 → 03:00) and the allowance (60 min) — applied to every signal
market. They are now one `Routine` object (`data.index_history`) declared per
model in `models/registry.py`: `aaveUsdcBorrow1d` carries
`AAVE_MAINNET_USDC_NIGHTLY` (the same three numbers, byte-identical quotes),
`aaveUsdtBorrow1d` carries none. The registry hands it to the adapter, the
adapter to the walk (which then places no cut points: 34 calls, not 36) and to
the engine (which then has no window). The calibrator takes the same object by
name (`--routine aave-mainnet-usdc-nightly | none`) and carries it inside the
built signals, so the sweep cannot score a calm level cut for one market with
another market's window; the artifact records the routine's numbers, and
`test_registry` requires every signal artifact's routine to equal its model's.

**Why no routine on USDT.** The reserve carries no nightly withdrawal. A
spike in the 23:00 hour there is a spike: the calm level is the plain 24h
window and both guards fire at every hour. Same 24h strike (the USDT 24h base
ring exists from the 60/90d launch; the 1d market must be created on it —
`test_contract_compat` pins `TWAR_HOURS` to every real-token mainnet 1d row's
ring, USDT's included once it exists), same anchor (2bp), same floor (1bp),
same leverage and posting bars.

**Calibration** (`models/signal_params_aave_mainnet_usdt.json`): the USDT
panel, 2024-07-28 → 2026-08-27, 18,141 rows,
`research/data/aave/mainnet/usdt/raw`; regimes at the USDT curve changes,
2026-01-05 (slope1 5%) and 2026-03-07 (slope1 4%); the sweep's own pick,
**κ_rev 0.3, κ_mom 0.8** (`selection.method = "sweep"`), 9 of 231 points
feasible. Pooled: honest −14.0%, 8.5bp median spread, floating win rate 25%,
worst attack −8.6%; per regime the worst attack is −7.1% / −3.5% / −4.4% and
the honest buyer −14.8% / −10.6% / −12.5%; worst one-tick move 16.7% under the
20% cap. The USDC κ(0.1, 0.65) is *not* feasible on USDT: in the quiet
2026-01-05 → 03-07 span the reversion timer earns +7.4% and the chase-down
+6.1%. That span is a shared ~1pt step-down in February on both reserves;
floating-side timers earned about the same on each (~16–19bp) but paid ~32bp
on USDC against ~20bp on USDT, because USDC's ordinary premium is fatter on the
same dials (the whale and the kink moves feed both terms). USDT's thinner
everyday premium needs the larger reversion weight to keep a level shift from
eating through it. It rests on one two-month episode (~190 trades); re-run
the sweep when the panel is refreshed (it ends before the 2026-09 curve
change to kink 0.94 / slope1 0.044, which is not blocking: the guards read
the live curve and the replay only shifts where the ratchet binds).

**Panel note.** Since 2024 and 2025 never bind, a 2026-only sweep gives the
same pick and the same nine feasible points; the full panel is used so the
artifact's span is honest about what it saw. Volatility is *not* the reason
for the different κ: settle-minus-strike sd is ~125bp on both reserves before
the whale and 68bp (USDT) vs 74bp (USDC) in 2026; USDT is calmer only since
May 2026 (24bp vs 45bp), a phase, not a structural fact.

**Ships when** its contracts exist: a RiskRateOracle with `tenorBuckets [86400]`,
`minRateBoundWad 0`, `maxAgeSec 6h`, the `_1d_signal_{up,lo}` wrappers, and the
market on the USDT 24h ring; then set `riskPremiumContract` on the parked
`aaveUsdtBorrow1d` entry and enable it. The entry is in both schedule files,
disabled, with `acknowledgedIrm` as the USDT util entry's.

## Divergences from the source proposal

§6.1 of the 1-day market doc specifies anchor 10bp / floor 5bp / κ_rev 0.5, and a
ratchet keyed to `(r_trailing − (base+slope1))⁺`. All four have moved — see the
ratchet re-key and the anchor/κ split above. The doc's "calm-state users never see
it" claim holds only after the re-key. The offer floor has no counterpart in the
proposal; §7's optional up-side term is level-keyed and would be a flat tax in the
at-kink regime for the same reason the original ratchet was.
