# The settlement gate — what it defends, what is verified, what is open

> Session 9's working document. Replaces the closed PR #1096's *"What this does not
> settle"* section, which was the previous canonical statement and lived outside the
> repo. Code: `models/settlement_gate.py`, wired through `adapter.apply_settlement_gate`.

## 0. The launch recommendation — read this first

Decided 2026-08-15. Three lines, and none of them blocks launch.

1. **Ship the gate in `mode: "observe"`.** It runs in full, logs its charge and the
   winning attack, writes both to the archive, and leaves the quote byte-identical to
   an ungated one.
2. **Ship 1d with `lpWhitelistEnabled`,** so its pool stays small.
3. **Revisit when any gated market approaches $157k of LP collateral.** Not a date —
   a depth.

**Why observe costs nothing on day one.** The surcharge is exactly zero below
break-even, and break-even for 30/60/90 is $157k / $164k / $191k per market (§6a).
Launch pools are far under that, so `enforce` and `observe` do the same thing —
nothing — and observing buys months of real data before the gate first moves a price.

**Why 1d needs a whitelist and not much else.** LP collateral covers the LP's rate
exposure, and a 1-day swap is one day of it: **~$3.5k backs ~$30M of 1d notional.** A
try-the-product market needs almost no depth. What it must not do is grow, because a
1d dollar carries ~30× the notional of a 30d dollar and therefore dominates the shared
budget — $100k in a 1d pool drags 30/60/90 from 0bp to ~130–155bp overnight (§6a).
There is no supply cap in SwapCore, so `lpWhitelistEnabled` is the control. Its
headroom shrinks as the term book grows ($6.5k at $50k term pools, $3.5k at $100k,
$430 at $150k) — but that is the term book crossing its OWN threshold, not 1d's fault.

**What the revisit decides.** The gate switching on is a *when*, not an *if*. And it
does not ease in — it is zero, then climbs to the full edge fast:

| LP per market | calibrated premium (30d) | gate adds | total |
|---|---|---|---|
| $100k | 101.5bp | 0bp | 101.5bp |
| $300k | 101.5bp | 70.7bp | 172bp |
| $1M | 101.5bp | 125.0bp | **226bp** |

So the question at the revisit is one sentence: **is doubling the 30d quote acceptable
once pools reach $1M?** If yes, flip to `enforce`. If no, it is not a tuning problem —
§10 is the design argument, in the model's own words.

**The one dial, and the trap in it.** Every assumption here is deliberately
attacker-friendly: nobody reacts, and cost is priced as price impact alone, which at
u\* = 0.94 is ~2.6× less than an attacker with idle capital actually pays.
`cost_multiplier` is the dial — but it means MARKET REACTION only. Using it to express
"their capital had a better use elsewhere" is `outside_yield` in disguise, the
unobservable parameter that swung this analysis between "$685k is safe" and "no depth
is safe" (§6, §10). It was removed deliberately; do not let it back in through the
multiplier.

## 1. What the gate is for

Two different attacks need two different instruments, and confusing them is the
first way to get this wrong.

**Inception.** Move the rate just before opening a swap, take the better quote, let
it snap back. You pay for one manipulation window, not a term.

**Settlement.** Enter at an honest quote, then hold the underlying at a level of
your choosing so the swap settles on your rate.

A wider premium answers neither. It shifts the honest quote and the manipulated
quote by the same amount, so the attacker's edge is untouched. What answers them:

| attack | instrument | why |
|---|---|---|
| inception | **quote geometry** — the anchors | make the quote stop responding to the state they can move |
| settlement | **size** — this gate | entry price is irrelevant once they are in; only the position's size limits the payoff |

Inception is closed (see `ENGINE_AAVE.md` / `ENGINE_MORPHO.md`). Geometry carries no
assumptions — it does not price anything, so an attacker with unlimited free capital
still gets nothing. **A priced defence inherits every assumption you make**, which is
why this document is long and that one is not.

There is no geometric answer available for settlement: the swap settles against an
oracle read, not against our quote, so there is no shape of ours left to flatten.

### What we are defending, and the discriminator

**We are defending LPs from losing money on manipulated rates** — not defending the
rate from being wrong in general.

That matters because an honest whale moves the rate identically to a manipulator,
and we cannot observe intent. The distinction that survives is behavioural:

> **An honest whale rides the utilization–rate feedback loop. A manipulator fights it.**

The whale borrows, the rate rises, suppliers arrive, the rate settles back — and
they are fine with that, because the rate was never the point. The manipulator has
to keep spending to stop it, because the rate *is* the point.

**Consequence, and it is uncomfortable:** `cost_multiplier = 1.0` is documented as
"the STATIC case: nobody else responds". That is the honest-whale world. The one dial
representing the discriminator is currently set to *the discriminator does not exist*
— so the model charges a manipulator nothing for the only thing distinguishing them.
See §7 for why we are not fixing it by measurement.

## 2. Two mechanics worth understanding before anything else

Most of the ambiguity in this problem dissolves once these two are clear. Neither is
obvious, and everything downstream depends on both.

### Dollar-duration: why a short tenor is structurally more exposed

The contract sizes LP collateral by **notional × term**, not by notional
(`SwapFormulas.calculateLPCollateral`). Inverted, the notional a pool can back is

```
N = C · mult · YEAR / (baseRate · T)
```

The `1/T` is the whole story. **A dollar of LP collateral backs 365× more notional in
a 1-day market than in a 365-day one.** Same depth, vastly more attackable position.

This is why 1d is exposed, and the reason usually given — "the manipulator only holds
for hours, so the carry is small" — **is wrong**. Hold a level for one day of a
ninety-day swap and you move a ninetieth of the settlement average. Cost and payoff
carry the same factor and cancel. Manipulation is not cheaper at 1d; a given pool
simply backs far more of it.

That distinction matters because it says where the fix is not: no assumption inside
the gate moves it. It is a contract-level property of how collateral is sized.

### One manipulation, many markets

An attacker manipulates the underlying pool **once** and collects in *every* Kairos
market written on that pool, simultaneously — every tenor, and the borrow and supply
markets together, since one push on utilization moves both rates.

So pricing each market against its own pool alone under-counts. Two facts fix it:

- A manipulation of H days pays `N · Δr · H/YEAR` on a swap of **any** tenor — the
  dilution (`H/T`) and the settlement multiplier (`T/YEAR`) cancel. Payoff follows
  notional alone.
- Collateral converts to notional at `N = C·mult·YEAR/(base·T)`.

So the attacker's total reachable notional across a group is `(YEAR/base)·Σ(C·mult/T)`,
and `D = Σ(C·mult/T)` — **duration-weighted collateral**, units of $/day — is the only
aggregate that matters. Each market is then charged against its share, `D·T`.

With a single market `D·T = C` exactly, so this is a strict generalisation of the
one-pool formula, not a different model.

## 3. The formula, and what has been verified

```
surcharge  P = max(0, edge − baseRate · cost / (mult · C_pool))
```

`edge` = the rate move the attacker can engineer that the calibrated premium does not
already absorb. `cost` = the carry to hold that level. `C_pool` = the ratcheted LP
collateral backing this side.

Chosen for three properties: **zero while the market is small** (a young market is
protected by the fixed cost of attacking it, and this charges nothing while that
suffices); **continuous** (no threshold to step across by moving `C_pool` a dollar);
**saturating at `edge`** (it can never charge more than the move it defends, and at
that point the market has priced itself shut — the intended terminal state).

### Verified 2026-08-14

**The LP-collateral relationship — CONFIRMED against the Solidity.**
`SwapFormulas.calculateLPCollateral` computes
`ceil(notional × ceil(|baseRate| × term / SECONDS_IN_YEAR) / leverageMultiplier)`,
i.e. `C = N·base·T/(YEAR·mult)`, exactly as the gate's docstring asserts. The contract
ships its own inverse (`calculateAvailableLiquidity`) and it matches the gate's use.

**Units — CONFIRMED.** `data/kairos_pool.py` divides the uint64 leverage field by WAD
before it reaches the gate. `SECONDS_IN_YEAR = 31,536,000` is exactly 365 days,
matching `YEAR_DAYS = 365`. No 360/365 mismatch.

**The core equation — RE-DERIVED, holds.**
```
profit = N·(edge − P)·T/YEAR − cost,     N ≤ C·mult·YEAR/(base·T)
⇒  at the largest N,  P ≥ edge − base·cost/(mult·C)
```
`T` cancels, so the equation is tenor-blind given a pool size; the tenor re-enters
only through `cost`, which scales with the term. That is a consistency check in its
own right — break-even collateral should then scale with tenor, and measured it does
(§6, ×37 from 1d to 30d).

### Known divergences from the contract, both small

- **Rounding.** The contract ceils both steps, so real required collateral is a hair
  higher and real max notional a hair lower than the gate assumes. Conservative
  direction, sub-microtoken at any realistic size.
- **Negative base rates — RESOLVED 2026-08-15.** The gate now ships
  `effective_rate() = max(|rate|, MIN_RATE)` with `MIN_RATE = 1e-4`, mirroring
  `SwapFormulas.effectiveRate` (`1e14` WAD), and applies it in both places that
  convert collateral to notional. Previously any non-positive base fell through the
  unreadable-input guard and charged the full edge — maximum protection against a
  threat the contract had already bounded, since required collateral is proportional
  to `|base|` and the floor caps leverage at 10,000× per year of term.

  A near-zero base is not exotic on the supply side: supply rate is
  `borrow × u × (1 − rf)`, so a quiet market walks it toward zero unaided. NaN,
  infinity and non-positive leverage still fail closed — those are unreadable, and a
  negative rate is not. No change at normal rates; at 30d a base below the floor
  prices against a $602 break-even, so still effectively the full edge, but by the
  contract's arithmetic rather than via an error path.

## 4. Settled: partial holds are not a threat dimension

`cost_to_hold` is always called with `days` = the whole tenor. That is the attacker's
**optimum**, not our simplification.

Hold the level for H of T days. The settlement average moves by `H/T` of the full
deviation and carry is paid for H days, but the attacker holds the *swap* for the
whole term either way — so they pay the quoted premium `P` over all T days while
collecting the manipulation only over H:

```
profit(N,H) = N·[H·Δ − T·P]/YEAR − capital·carry·H/YEAR      Δ = r(u) − r₀
N*(H)       = capital·carry·H / (H·Δ − T·P)
dN*/dH      = −capital·carry·T·P / (H·Δ − T·P)²   <  0   for any P > 0
```

Shorter holds need **strictly more** notional, monotonically. Below `H = T·P/Δ` the
denominator turns negative and no notional pays: **short manipulations are impossible,
not merely inefficient.** At `P = 0` the H's cancel and duration stops mattering — so
the premium is the only thing making duration work in our favour, and it does.

### 4a. On Morpho it is false, and the gate under-charges (MEASURED 2026-08-15)

The proof needs carry FLAT over the hold. Aave's curve is fixed, so it is. Morpho's
anchor **ratchets**: `d(ln rateAtTarget)/dt = Λ·err`, and when the attacker releases,
`err` returns to its honest value and the anchor **does not spring back** — it carries
on from wherever the hold left it. On Aave you pay for every day you benefit. On Morpho
you pay for the days you hold and benefit for the whole term.

Measured on `scratchpad/morpho_hold.py`, cbBTC/USDC at u = 0.9112, tgt_cc = 3.93%,
sweeping every `(err, H)` against the gate's fixed `H = T`:

| tenor | gate `N*` at H=T | true `N*` | at H/T | **under-charge** |
|---|---|---|---|---|
| 1d | $11.8M | $11.8M | 100% | 1.0× |
| 30d | $4.3M | $4.0M | 76% | 1.1× |
| 60d | $2.2M | $1.5M | 39% | 1.5× |
| 90d | $1.7M | $0.6M | 36% | **2.9×** |
| 180d | $0.3M | $0.1M | 10% | **3.9×** |
| 365d | $0.2M | $0.03M | 18% | **16.4×** |

Break-even LP collateral is `N*·base·T/(YEAR·mult)`, so the same factor applies to the
depth the gate posts: **Morpho 90d and longer are under-protected by 3–16×.** It grows
with tenor because a longer term leaves more days for the ratcheted anchor to keep
paying after the carry has stopped.

**Control — the same sweep on Aave's fixed curve reproduces the proof.** `N*` rises
monotonically as `H` shrinks ($100.6M → $1,120.2M → inf at 30d, u\* = 0.94) and hits the
`H = T·P/Δ` pole exactly as derived. The method is sound; the protocol differs.

### 4b. Fixed — the hold is scanned, not assumed (2026-08-15)

`worst_settlement_edge` now scans `(u, H)`. The `RateModel` supplies the path, so the
same search serves both protocols:

```
avg_settle(u, hold_years, u_honest)   averaged over the WHOLE TERM
avg_borrow(u, hold_years)             averaged over the HOLD only
avg_supply(u, hold_years)             averaged over the HOLD only
```

Two windows, because the swap settles over the whole term whatever the attacker does
while carry is paid only while they hold. Aave's settle average is the plain `H/T`
dilution and its carry ignores the hold entirely (a fixed curve's rate does not depend
on how long you stand there); Morpho's settle integrates two segments through
`released_avg_cc`, the second starting from the anchor the first left behind. The
charged-basis conversion also moved from the tenor to the hold, since the
compound-interest identity is only exact over the period converted for.

**The shipped scan reproduces the standalone measurement**, two independent
implementations:

| tenor | scan `u*` | scan H/T | scan `N*` | §4a said |
|---|---|---|---|---|
| 1d | 0.9306 | 100% | $11.75M | 100%, $11.8M |
| 30d | 0.9202 | 75% | $3.92M | 76%, $4.0M |
| 60d | 0.9191 | 40% | $1.41M | 39%, $1.5M |
| 90d | 0.9157 | 36% | $0.55M | 36%, $0.6M |
| 180d | 0.9141 | 12% | $0.04M | 10%, $0.1M |
| 365d | 0.9115 | 8% | ~$0 | 18%, $0.03M |

It finds slightly *better* attacks than the prototype at 180d and 365d — a finer grid
plus refinement in both dimensions — which is the conservative direction.

**§4's proof is now a test, not a premise.** On a fixed curve the scan lands on
`H = T` by itself at every tenor, and Morpho lands on `H = T` at 1d (too little time
for the anchor to move) and below 75% at 60d and beyond. Three tests pin the Aave
side, three the Morpho side, including one asserting directly that the scanned optimum
needs less notional than the full-term hold at the same level.

**Cost:** 24ms per tenor on Morpho, the slower path — ~300ms per market per tick
against a 15-minute schedule.

**One measurement caveat that cost an hour.** The `offer` handed to the scan must be
built from the honest persistence path. Morpho's anchor drifts hard at `err > 0`, so a
naively-flat quote makes the market's *own* drift read as an attack, every hold looks
free, and the scan returns a degenerate zero-cost optimum. Production is fine — the
quote comes from the calibrated table, which prices exactly that drift — but any
harness measuring this must do the same.

**No-feedback bound, as everywhere else here.** After release the anchor is elevated
while utilization is normal, so borrowers face an above-equilibrium rate and would
repay, driving `err` negative and decaying the anchor. We do not model that reaction
(§7), so this is the upper bound on the attack, consistent with the rest of the gate.

Pinned by four tests in `tests/test_settlement_gate.py`, which reconstruct attacker
profit from scratch rather than restating the formula, including the `P = 0` control.

**LIMIT — Aave only.** The proof needs carry flat over the hold. Morpho's anchor
ratchets underneath a held level, so its carry rises with H and the cancellation
fails. Which way it cuts is **unverified**: ratcheting raises both the settlement rate
the attacker collects and the borrow rate they pay. One bounded calculation, open.

## 5. Findings — the gate mixed two rate bases (FIXED 2026-08-14)

Both are latent (the gate is disabled on every row), and both are the same root cause
as the bug session 1 found: a market pair quotes off **two** oracles, and the lambda
used one number for both sides.

`risk_premium.py` states the rule the contract enforces
(`Utils.probeOraclesForMarketCreation`): a compounded (bumped) quote is required in
the `Cumulative` BUY_FIXED slot and rejected everywhere else. **So BUY_FLOATING reads
the raw twin under every convention**, and `lo` is a raw-basis delta always.

**G-1 — the floating side's quote is reconstructed from the fixed side's base.**
`adapter.apply_settlement_gate` builds
```python
(base_by_tenor[d] + q.up_premium_apy,   base_by_tenor[d] - q.lo_premium_apy)
```
`base_by_tenor` is the BUY_FIXED oracle's quote, bumped on Cumulative markets. The
offer is right. **The bid is not** — it should be `base_cc − lo`, the raw twin, which
the pricing engine already computes internally. The bid handed to the gate is too high
by the bumped-minus-raw gap, and the crash edge (`bid − realized`) inherits it in full:

| base level | 30d | 90d | 365d |
|---|---|---|---|
| today (3.98%) | 0.7bp | 2.0bp | 8.0bp |
| 10% | 4.1bp | 12.4bp | 51.7bp |
| 50% | 104bp | 321bp | 1487bp |

Invisible at current rates, material in exactly the regime the gate exists for.

**G-2 — one baseRate sized both pools.** `charges_by_tenor` passed a single
`base_rate` into `_side_charge` for the fixed *and* the floating side. On-chain the two
markets size LP collateral from different oracles. Since `N = C·mult·YEAR/(base·T)`,
using the bumped rate for the floating pool understates the notional it backs, and so
understates that side's threat.

**G-3 — Aave compared a CC realized rate against a bumped offer.** Found while fixing
G-1. Aave's `RateModel` passed the **identity** for `cc_to_rate`, while its IRM rates
are CC and the fixed side's quote is charged basis. The spike edge was understated by
the whole base-level bump — the same table as G-1, and an **undercharge**, so it fails
in the direction that costs LPs. Morpho always had the conversion; Aave never did.

**G-4 — Aave's carry was in the wrong basis too.** `avg_borrow`/`avg_supply` are
differenced against `outside_yield`, a charged-basis number, but Aave left them in CC.
Understates attacker cost, so also an undercharge. Morpho converts these at the source
and documents why; Aave did not.

**Why none of it surfaced.** G-1 overstates the floating charge while G-2 understates
it, so they partially cancel. Every fixture in the wiring tests was single-basis, so
the whole suite passed either way. And the gap is ~2bp at today's rates — it only
becomes material in the stressed regime the gate exists for.

### The fix

Patching four call sites would have left them free to drift apart again, so the basis
is now explicit **at the interface**:

- Parameters carry their basis in the name — `offer_charged`, `bid_cc`,
  `base_charged`, `base_cc`. A call site cannot swap them without it reading wrong.
- `worst_settlement_edge` differences **within** one side: the fixed side applies
  `cc_to_rate` to the settle rate, the floating side does not.
- `surcharge_for_tenor` takes **one base rate per side**, because the contract sizes
  each market's collateral off its own oracle.
- `apply_settlement_gate` derives the raw twin from the compounded quote once, in one
  place, using the shared bump from `risk_premium` rather than a fourth copy of it.
- Aave's rate model moved from a closure to `AaveAdapter._rate_model`, mirroring
  Morpho's. It was unreachable without running a whole tick, which is part of why the
  missing bump went unseen.

Five tests pin it, each asserting something false under the old code — including an
equivalence test (a compounded quote must produce exactly what handing the raw rate
directly produces) rather than an assertion on the edge, since the scan reports the
level minimising break-even notional and moving the bid moves which level wins.

**This is the third appearance of this bug class** — session 1 found it in the premium
composition, and it was in three more places here. That is a signal about the codebase
rather than about the gate: one number where the contract has two, invisible at
today's rates, and it passes every test.

## 6. Measured, against live-ish state — shape only, not launch numbers

Re-run 2026-08-14 on the corrected basis (§5), driving the current-model rows through
the shipped `worst_settlement_edge` so they inherit the basis rule rather than restate
it. Aave mainnet USDC at block 25,740,600: $2.17bn supplied, $1.99bn borrowed, $183M
available, u = 91.58%, borrow 3.98% CC. Quotes composed from the shipped table.

**The basis fix moved the break-evens by under half a percent** — 90d spike $1.0M
before and after, 30d $288k → $288k, 60d $602k → $601k. That is exactly what the ~2bp
gap at a 4% base predicts, and it is worth stating plainly: **§5 was a correctness fix
and a stressed-regime fix, not a launch-number fix.** It changes the answer when rates
are high, which is when it matters and when nobody would be checking.

**`outside_yield` does not influence the answer — it is the answer.** 90d spike:

| `outside_yield` | 0% | 2% | 3.29% | 5% |
|---|---|---|---|---|
| break-even LP | $665k | $261k | $988 | **$0 — no depth safe** |

**Price impact reproduces the crash side without the parameter.** Cost = the yield your
own size destroys, versus transacting the same size without moving the rate. For the
supply lever that is `X·(r_s(u₀) − r_s(u))`, which is the shipped `X·(y − r_s(u))`
**when `y = r_s(u₀)`** — the pool's own pre-attack rate, which we read every tick.
Confirmed: 30d crash $7.9M under both, 60d $21.7M both, 90d $39.9M vs $40.0M.

> **`outside_yield` is not a free parameter for capital that stays in the pool. It is
> the pool's own current rate.**

At that principled `y` the spike side goes free — because withdraw's carry is
`r_s(u₀) − y`, exactly zero there. **One lever is the entire degeneracy.**

Pricing the borrow lever instead — capital stays in, so price impact applies:

| tenor | spike u\* | edge | break-even LP | crash break-even |
|---|---|---|---|---|
| 1d | 0.936 | 1.20% | **$7.8k** | $228k |
| 30d | 0.940 | 1.48% | **$288k** | $7.9M |
| 60d | 0.940 | 1.43% | **$601k** | $21.7M |
| 90d | 0.944 | 1.74% | **$1.0M** | $40.0M |

The optimum is *interior* (u ≈ 0.94, just above the kink) because borrowing pays the
escalating rate it creates — a real shoulder, not the boundary pin the mis-priced
withdraw lever produces (which now runs to u = 1.000, all of available liquidity).
**The spike side binds, by ~40×.** And break-even scales with tenor, confirming §2's
dollar-duration argument numerically.

**Do not quote these figures.** One unreviewed prototype
(`scratchpad/price_impact.py`); the scan skips the refinement pass (u\* good to
~0.5pp); single-pool break-even rather than the duration-weighted budget.

### 6a. The same measurement with pooling applied (2026-08-14)

The table above charges each tenor against its own pool. Production charges it against
`D·T` where `D = Σ(C·mult/T)` over every Kairos market the same manipulation pays off
in. With equal collateral `C` in every market on a side, tenor `T` faces
`C · T · Σ(1/Tⱼ)` — the **pooling factor**:

| deployed set | 1d | 30d | 60d | 90d | 180d | 365d |
|---|---|---|---|---|---|---|
| 30/60/90 | — | 1.8× | 3.7× | 5.5× | — | — |
| + 1d | 1.1× | **31.8×** | **63.7×** | **95.5×** | — | — |
| 30/60/90/180/365 | — | 2.1× | 4.2× | 6.2× | 12.5× | 25.3× |
| all six | 1.1× | 32.1× | 64.2× | 96.2× | 192.5× | 390.3× |

Break-even collateral **per market**, spike side, against §6's single-pool row:

| deployed set | 1d | 30d | 60d | 90d |
|---|---|---|---|---|
| single-pool (§6) | $7.8k | $287.9k | $601.2k | $1.0M |
| 30/60/90 | — | **$157.0k** | **$164.0k** | **$190.6k** |
| + 1d | $7.4k | **$9.0k** | **$9.4k** | **$11.0k** |

Two things this settles.

**The gate saturates; it does not fade.** Below break-even it is exactly zero, above it
rises fast to `edge` and stays there. At $300k per market (30/60/90) the 30d spike
charge is already 71bp against a 148bp cap; at $1M it is 125bp. "Pools are small at
launch" is the only thing keeping it at zero, and pooling makes *small* smaller than §6
suggested — $157k, not $288k.

**A 1d market sets the gate for every other tenor.** At equal collateral 1d carries ~30×
the notional of 30d, so it dominates `D` outright. Concretely, with $100k in each of
30/60/90, the term charges go from **0bp to 135/129/155bp** the moment a 1d market
exists at the same depth. For 30d to stay at zero, 1d's collateral must be under
**~$3.5k** — i.e. the 1d market cannot meaningfully exist alongside a gated term book.

This is §8's "1d question", and pooling makes it non-deferrable if the gate ships in
`enforce`: 1d's existence, not its own risk, is what prices the term markets.

**Config gap, and it under-charges.** `group_markets` is `{"fixed": [], "floating": []}`
in all three gate blocks — placeholders, like every id in there pre-deployment. One
push on Aave utilization pays off in both the borrow-referenced and the
supply-referenced Kairos markets, so each row's group must name the *other* row's
markets. Populating them doubles `Σ(1/T)` and therefore **halves every break-even
above** (30/60/90 → $78.5k / $82.0k / $95.3k). `_validate_gate_groups` cannot catch
this: it verifies that every market named in a group is charged by some row, and a
market that was never named is invisible to it. **FIXED 2026-08-15** — `config.py` now
groups gated rows by their underlying `(protocol, network, marketId)` and requires
every row to count every peer's quoted markets, so two rows on one Aave reserve that
ignore each other fail at import instead of quietly halving the charge. The error names
the missing ids.

Measured by `scratchpad/pooled.py`, same panel and threat layer as §6.

**Excluding withdraw/repay looked optimistic when this was written** — a dropped lever
is a possibly cheaper attack route unpriced. §10 shows they are not dropped: under the
build-cost assumption they cannot reach past the honest state at all.

## 7. How to keep the dimension count from exploding

Two cuts make this tractable. They are the method, not a result.

### Sort by what a dimension does to the answer

- **Class A — provably cancels.** Partial hold (§4). Settle by proof, once, and never
  revisit.
- **Class B — decides whether the answer exists.** The missing repay lever (a whole
  direction unpriced); no capacity bound (cost can reach zero, and zero cost means *no
  depth is safe* — a broken answer, not a big one); `outside_yield`. **Correctness,
  not tuning.**
- **Class C — moves the size.** `cost_multiplier` and any tenor-grading of it.

**Order A, B, C.** Tuning the magnitude of a structurally wrong answer is wasted work.

### Separate fact from assumption from policy

- **Fact** — the IRM curve, pool state, the collateral formula, which levers exist.
  Checkable; nobody's opinion matters.
- **Assumption** — nobody reacts; the attacker is patient and perfectly executed.
  Not checkable. Each must be written down *with its direction*: does it make us
  charge more or less?
- **Policy** — how conservative to be; deterrence vs compensation; whether 1d ships.
  Ours to decide, not to derive.

The failure mode is an assumption wearing a fact's clothes. `cost_multiplier = 1.0` is
an assumption printed as a number, which is why it went unexamined.

### Why the reaction elasticity will not be measured

The obvious move — measure the feedback loop from 3.5y of Aave panel — was considered
and **rejected**. The rate is not oscillating about a fixed level: there is a moving
"true" level with noise on it, so a regression of recovery on deviation mostly picks up
the true level drifting and calls it reaction. And the estimate would have to hold out
of sample across a different IRM, market regime and TVL. **A parameter valid only
in-sample is worse than an assumption, because it arrives with a measurement's
authority.**

So `cost_multiplier` stays at 1.0 and gets a **label** instead of a value: *this is the
static lower bound on attacker cost, so every surcharge it produces is an upper bound
on what is needed.* Revisit only if Class B's resolution still leaves short tenors
unaffordable.

## 8. Open — what is left, and none of it blocks an observe-mode launch

**Done since this document opened:** observe mode (§9), G-1 to G-4 (§5), the round
trip (§10), the pool read (§11), early exit (§12), the notebook cross-check (§13),
the pooled re-measurement (§6a), and the `(u, H)` scan (§4b). Items 1–4 and 7 below
are closed. What remains is a judgement (5) and a product decision (6), both deferred
to the $157k revisit by §0.

1. ~~Cost the round trip.~~ **DONE and PORTED — see §10.** The two exit levers cannot
   move utilization past the honest state, so the model collapses to the two
   parameter-free levers and `outside_yield` is gone from the model, the config
   schema and `config.json`.
2. ~~Re-measure §6 with the duration-weighted budget applied.~~ **DONE — see §6a.**
   Break-evens fall to $157k / $164k / $191k per market for 30/60/90 (half that once
   `group_markets` is populated), and the gate saturates at `edge` rather than fading.
3. ~~Decide the negative-base-rate divergence.~~ **DONE — see §3.** The gate mirrors
   `SwapFormulas.effectiveRate`; the only remaining divergence is rounding.
4. ~~Morpho's ratchet vs the partial-hold proof.~~ **MEASURED (§4a) and FIXED (§4b).**
   The proof fails on Morpho; the gate now scans `(u, H)` rather than assuming the
   attacker holds for the whole term, and reproduces the standalone measurement. Aave
   is unaffected and its scan lands on `H = T` unaided.
5. **Confirm it protects well without over-protecting.** The judgement the session
   exists for — **deferred to the $157k revisit (§0)**, to be made against what observe
   mode records rather than against this document's tables.
6. ~~The 1d question.~~ **DECIDED 2026-08-15 (§0):** 1d ships with
   `lpWhitelistEnabled` so its pool stays small. It needs almost no depth (~$3.5k backs
   ~$30M of 1d notional) and must not gain any, since a 1d dollar carries ~30× the
   notional of a 30d one. The underlying structural fact (§2) is unchanged; the
   whitelist is what keeps it from binding.
7. ~~Populate `group_markets` at deployment.~~ **ENFORCED — see §6a.** No longer a
   checklist item: omitting a peer on the same underlying now fails at import.

Also unreviewed and not covered above: the refinement pass, and whether the supply
market's split of `avg_settle` from `avg_borrow` is right (it settles on the supply
rate but is manipulated through the borrow side).

## 9. Observe mode

`enabled: false` returns `None` in config and the adapter never computes, so "off"
produced **no observation at all** — there was no way to watch the gate against real
pools before it started moving quotes. The module docstring claimed a warn mode; it
did not exist.

`settlement_gate.mode` now takes `"enforce"` (default, unchanged behaviour) or
`"observe"` — the model runs in full, the charge and the winning attack are logged and
written to the archived `meta`, and the quote is left byte-identical to an ungated one.
The mode travels **with** the charge, because a recorded surcharge that does not say
whether it was applied cannot be read back. An unknown mode fails at import rather
than silently resolving to either behaviour.

Observe is validated exactly as strictly as enforce: it reads the same pools and runs
the same model, so it needs the same inputs, and it is a mode rather than a second
flag that could drift from the first.

**Why this matters for launch sequencing.** At launch the LP pools are new, therefore
small, therefore below break-even — so for 30/60/90 the surcharge is zero by
construction and stays that way until the pools grow (measured: ~$288k / $602k /
$1.0M). Enabling the gate on day one is close to a no-op for the tenors we intend to
quote, which leaves a real window to observe it against genuine pools before it ever
changes a price. **1d is the exception at ~$7.8k** — a third independent route to the
same conclusion as §2 and §6: 1d separates itself from every other tenor.

## 10. The round trip — and why it collapses the model

**Assumption, stated (§7's taxonomy: this is an assumption, not a fact).** The gate
prices an adversary who **builds a position for the attack**. An adversary who was
*already* positioned and simply leaves is, behaviourally, an ordinary supplier
withdrawing — and ordinary suppliers withdrawing is exactly what the calibrated
premium is fitted on, across 3.5 years including every episode of capital flight.
Since `edge` is measured NET of the premium, that actor is already priced. The gate
exists for moves beyond what ordinary flight produces, and to go beyond it you need
capital that was not going to leave anyway.

**Direction:** this makes the gate charge LESS than the alternative reading. See the
stated limit below.

### The result: the exit levers cannot reach past the honest state

Costing the build phase turned out to be unnecessary, because of what the build phase
does to utilization:

```
to WITHDRAW X you must first have SUPPLIED X, which LOWERED u
to REPAY    X you must first have BORROWED X, which RAISED  u
```

Each exit lever can only **undo the move its own build phase created**. Neither can
carry `u` past `u₀` on capital the attacker brought — withdrawing your own deposit
returns the pool to exactly where you found it. Checked numerically from $1M to $10bn
of attacker capital: the residual is 0.00e+00 in both directions.

Combining them does not help either: supply-then-withdraw nets to zero, so pairing it
with a borrow is just a borrow with extra steps and extra cost.

**So only `borrow` (spike) and `supply` (crash) can move the rate — and those are
exactly the two whose cost is parameter-free**, because their capital stays in the
pool and therefore earns or pays the manipulated rate itself.

Three open items close at once. The repay lever is not a hole (it cannot crash past
`u₀`). The capacity bound is not needed (the exit levers have no reach to bound). And
**`outside_yield` leaves the model entirely** — the input that swung the answer from
"$300k" to "free at any depth" is not an input any more.

### What the surviving model says

Aave mainnet USDC, live state, price impact on the two levers:

**PORTED 2026-08-14** — `cost_to_hold` now implements this, `outside_yield` is gone
from the model, the config schema and `config.json`, and the threat-model tests were
rewritten around it. Numbers below are from the SHIPPED code (they differ from the
prototype's by ~1% because production runs the refinement pass the prototype skipped,
which lands slightly cheaper for the attacker — i.e. slightly more conservative).

| tenor | dir | lever | u\* | edge | carry cost | **attacker capital** | break-even LP |
|---|---|---|---|---|---|---|---|
| 1d | spike | borrow | 0.934 | 1.00% | $2.0k | **$39.9M** | $7.7k |
| 1d | crash | supply | 0.703 | 0.43% | $24.4k | $659.4M | $227.5k |
| 30d | spike | borrow | 0.938 | 1.24% | $89.1k | **$48.0M** | $285.8k |
| 30d | crash | supply | 0.677 | 0.47% | $936.1k | $764.8M | $7.9M |
| 60d | spike | borrow | 0.939 | 1.31% | $197.5k | **$50.2M** | $600.2k |
| 60d | crash | supply | 0.618 | 0.57% | $3.1M | $1.05bn | $21.7M |
| 90d | spike | borrow | 0.942 | 1.53% | $399.8k | **$57.4M** | $1.0M |
| 90d | crash | supply | 0.577 | 0.63% | $6.3M | $1.28bn | $40.0M |

**Attacker capital is the number this analysis has been missing.** A $40M break-even
means little if reaching that level requires $1.27bn parked at a depressed rate. It is
the crash side's real defence, and it is far stronger than the carry cost — the crash
needs 12–20× the capital of the spike for a smaller edge.

**The spike binds on every dimension**: less capital, lower cost, lower break-even.
~$52M of borrowing moves Aave USDC to u = 0.94 and holds it for 30 days for ~$107k of
carry, and that pays as soon as the 30d BUY_FIXED pool exceeds ~$288k of LP collateral.
That is a reachable amount of money, and it is the finding a launch decision turns on.

### Two conservative understatements, both deliberate

- **Collateral to borrow.** Borrowing $52M on Aave requires posting more than $52M of
  collateral; the model charges only the carry. Real capital need is higher, so the
  real attack is harder than shown.
- **Price impact is a FLOOR on the borrow lever, not the full cost.** Full cost is
  `X·(r_b(u\*) − y)`; impact is `X·(r_b(u\*) − r_b(u₀))`. They coincide at
  `y = r_b(u₀)`, and `y < r_b(u₀)` for anyone who chose to borrow (otherwise they would
  borrow without limit). At u\* = 0.94 with idle capital the true 30d cost is ~$278k
  against the $107k charged — 2.6×.

### The stated limit

Under the OTHER reading — the attacker is already positioned, so withdrawing is free —
cost is zero, break-even is $0, and **no pool size is safe at any tenor.** The gate
would charge the full edge always and the market would price itself shut on day one.

That is not a defect in the model; it is what that assumption says. Read plainly:
**a size gate cannot defend against an already-positioned adversary.** Only a design
change can. This paragraph is the gate's own model conceding the point, and it belongs
in any argument for changing the design.

## 11. The pool read — audited, and what it is allowed to get wrong

Every charge the gate makes is scaled by one number: Kairos's own pool depth. A wrong
read there mis-sizes every surcharge on every market by the same factor, so
`data/kairos_pool.py` was read against the Solidity rather than against its own
docstrings.

**The decode is correct.** All 22 fields of the `markets` getter match `Views.sol`
and `Types.sol` by type and index; `Pool` is `(totalShares, totalCollateral,
lockedCollateral)` as decoded; `UtilAccumulator` is `(uint256, uint64)`; RateType
0 = BUY_FIXED / 1 = BUY_FLOATING matches `_RATE_TYPE_FOR_SIDE`. Units are right
(swapTerm seconds, leverage WAD, collateral and EMA in token decimals).
`project_util_avg` reproduces `SwapFormulas.projectUtilAvg` branch for branch, and
`now_ts` is the pinned anchor timestamp in both adapters, not wall clock. The
rate-basis bug class that hit four times elsewhere did not hit here.

Three findings, all above the decode — about which number is fed in, not how it is
read. **All three are closed without code changes**, for the reasons below.

### K-1 — the ratchet defends nothing, because the attack is profit-neutral

`pool_collateral_ratchet`'s `max(seasoned, spot)` claimed to stop an LP withdrawing
to cheapen their own entry. Two independent reasons it is moot.

**It never fires.** `SwapCore.withdrawCollateral` hard-ratchets the accumulator DOWN
to the post-withdrawal pool, and every other mutation stores `min(EMA, spot_pre)`
before increasing the pool. So `seasoned <= spot` on every path except a
settlement/liquidation loss, and `max(seasoned, spot)` is just `spot`. The on-chain
average is built for the opposite purpose — suppressing JIT deposits — where a
stale-high memory would itself be the bug.

**The attack does not pay anyway.** The formula is break-even by construction at
*every* pool size: `(edge − P)·N·T/YEAR = (k/C)·N·T/YEAR = cost` for all C, where
`k = base·cost/mult`. An LP who shrinks C to cheapen the post must put the money back
to open the notional, and then owns that fraction of the pool — so they eat that
fraction of their own winnings. The cancellation is exact. Buying and then exiting the
LP stake before manipulating (the mark is still ~0) is capped by `total − locked`,
which their own swap consumed; the largest notional that still permits the exit is
exactly the size at which profit is zero. Three variants, three exact zeros, checked
numerically against the shipped `surcharge`.

**Generalised:** any capital the attacker supplies to move `C_pool` is self-dealt.
The gate's own input is not manipulable.

**What survives is staleness, not attack.** Quotes are posted every 15 minutes. If the
pool grows in that window the undercharge is `cost × (C_at_buy / C_at_post − 1)`.
Third-party deposits only — unpredictable and uncausable by the attacker.

### K-2 — terminated markets inflate every charge in their group (ACCEPTED)

`terminated` is decoded and never read. `SwapCore.buySwap` reverts on a terminated
market, so its collateral can back no attacker notional — yet it still contributes
`C·mult/T` to `D`, which sets the charge for every tenor in the group. Termination
propagates to the twin (`Utils.sol`), so a fallback termination over-charges both
sides at once.

Direction is over-charge, never a hole, and no market is terminated at launch.
**Accepted. Revisit trigger: the first market termination.**

### K-3 — `D` uses total collateral, capacity is `total − locked` (ACCEPTED)

An attacker's openable notional is capped by `totalLPAvailableCollateral =
totalCollateral − lockedCollateral`. `D` is built from total.

`available` is the honest instantaneous cap, but `total` is a forward bound, and the
quote must stand for 15 minutes. Locked collateral frees three ways: **maturities**
(scheduled and slow — ~1/96 of a 1d book and ~1/2880 of a 30d book per posting
interval, so `available + locked × (15min / tenor)` covers it with room), and **early
exits and liquidations** (unscheduled, bounded absolutely by `total`).

Zero at launch: `locked ≈ 0` on empty pools, so the two numbers coincide.
**Accepted. Revisit trigger: locked becoming a material fraction of total.**

## 12. Early exit is not a new threat — it is a partial hold with penalties

Early exit happens after the swap is bought but is priced off live state, which makes
it look like a third attack surface alongside inception and settlement. It is not.

`Utils.sol` settles an early exit on the **accrued** legs only, and **forfeits the
projected remaining leg when it favours the buyer** — while still charging it when it
favours the pool. The unaccrued remaining-term fee is forfeited too, and
`earlyExitFee` is charged on top.

So an early exiter collects only the realized index growth over the days they actually
held, and pays the full premium for the whole term regardless. That is exactly the
partial hold of §4, which is already proved strictly worse for the attacker than
holding to term — with two extra penalties bolted on. **Dominated, not new.**

The projected rate *is* read at exit, but the forfeiture rule makes it one-sided: a
manipulated projection can only ever increase what the buyer owes. The one direction
that could pay — spiking the rate to escape a remaining leg you owe — is continuous at
the flip point, because `remainingFloating > remainingFixed` and its converse meet
exactly where the net remaining obligation is zero. There is no cliff to jump off
cheaply.

Protected by the contract's settlement math, not by the gate. Nothing to build.

## 13. Cross-check against the manipulation-mechanics notebook

`research/manipulation/notebooks/01_aave_usdc_mechanics.ipynb` (on `baseRate_model`)
derives the attack side independently, before any of this work, and deliberately
imports nothing from the lambda. It is therefore a real check rather than a
restatement. Read 2026-08-15. **It agrees, and on one point it settles something.**

**The core equation is the same, derived two different ways.** The notebook computes
`breakeven_collateral = cost / target × honest_rate / leverage`. Substitute its
`notional = cost/(D·T/365)` and `collateral = notional·rate·T/(mult·365)` and it is
`base·cost/(mult·edge)` — `breakeven_pool_collateral`, character for character. Neither
derivation knew about the other.

**Agrees on:** the cheapest spike sitting just above the kink (its closed form gives
94.2%; our scan finds 93.6–94.4% on a different objective and a later snapshot);
spiking being far cheaper than crashing; break-even collateral being flat across tenors
for an inception attack and growing with tenor for a settlement one — the same
consistency check §3 makes; and the leverage multiplier entering purely inversely, so a
higher multiplier makes a market *easier* to attack. Its IRM parameters match today's
panel exactly (kink 0.92, base 0, slopes 0.04/0.10); only the utilization snapshot
differs (0.903 vs 0.9158).

**It independently corroborates §10.** Its crash cost is
`max(0, lender_yield(u₀) − lender_yield(u))` — the yield the attacker's own supply
destroys. That is exactly the price-impact form we arrived at when `outside_yield`
collapsed to the pool's own pre-attack rate. Two independent routes to the same costing
is the strongest evidence we have that removing the parameter was right rather than
merely convenient.

**Two differences, both known and both quantified.**

- **Spike cost basis.** The notebook charges the FULL borrow rate `r(u*)`; the gate
  charges price impact `r(u*) − r(u₀)` only. The notebook is precisely §6's documented
  `y = 0` (idle capital) upper bound — 2.6× the shipped cost at 30d. We ship the floor
  deliberately; nothing to reconcile.
- **Reserve factor on the crash side.** The gate applies `(1 − rf)` to lender yield and
  the notebook does not, so the gate's crash cost is ~10% lower and therefore ~10% more
  protective. The notebook's §7 describes ignoring `rf` as *understating* the crash
  cost, which is the opposite direction — worth a second look, though it cannot matter
  while the spike binds by ~40×.

**Verdict: the notebook holds up.** Its assumption list is the same one this document
carries (nobody reacts; the rate snaps back when the attacker stops), and its
"rate snaps back" is exactly true on Aave's fixed curve — which is why §4a's failure is
a Morpho fact and not a hole in either derivation.
