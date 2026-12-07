# LP Valuation: the Conservatism Tax, the Danger-Gated Netting Design, and the Netting Leak

Status: **danger-gated netting + 18 bands + the conservative netting margin are SHIPPED and green**
(commits `de4392a2` fair margin, `16e2937b` accrued/mint margin, `0917014c` banding-red reconciliation;
full forge suite 2207+ pass / 0 fail). Parts 1–5 below are the original *investigation* record and are
preserved as-is; **Parts 6–8 (2026-07) supersede the open items** — the margin is no longer "in reserve",
the band count is no longer the load-bearing rate bound, and the margin is validated to 365d terms. Read
**Parts 7–8 first** for current state: Part 7 makes netting reachable in prod regimes (calm buckets →
0 tax), Part 8 characterizes the tax that *survives* (cap-binding heterogeneous buckets) and its
governing formula.

> **Headline finding (Part 3b):** the netting leak (Part 4) is dust and non-loopable, but the gas work
> surfaced a *separate*, more consequential issue — `poolBounds` is O(occupied sub-buckets) on every LP op,
> so a high-`numBuckets` market can be griefed into a **funds-locking LP-withdraw DoS** (~301 sub-buckets
> under the gate, ~422 always-bracket, vs a 30M block limit). It is **largely pre-existing** (present at
> 10-band production), worsened ~30% by the prototype. Needs a mitigation before production.

Probes: `DbgCand003`, `DbgSameBand`, `DbgCalmTax`, `DbgGasProbe`, `BucketConvexityDirect` (direct
valuation-error isolation), `DbgMaxOccupancyGas` (gas-vs-occupancy scaling / brick threshold). Original
bracket-tax data: `LpWithdrawTaxRegimes.t.sol`, `BucketBandTax.t.sol`. Verification tiers: Part 3c.

---

## The two valuation paths

A bucket's true LP value is `Σ clamp(memberᵢ)` — each swap's PnL clamped to its own collateral. Two ways
to approximate it from aggregates:

- **Bracket** (`bucketPnLBounds`): a conservative `[lower, upper]` that *contains* the truth. Mint at
  `upper`, burn at `lower`. Error shows up as a **spread** → a **tax** (safe: stays in the pool).
- **Netting** (`calculateBucketUnrealizedPnL`): one covariance-corrected aggregate mark, clamped once.
  A single point (mint == burn). Error shows up as a **directional mispricing** → **theft** (a wrong
  single price has no spread to absorb it; an attacker trades the cheap side).

**The gate** (per bucket, in `BucketBoundsLib.poolBounds` / `_activeBucketBounds`): use netting only when
**no per-swap cap can bind** (the member-PnL range sits inside the box-minimum caps, on both accrued and
fair marks); otherwise fall through to the bracket. Rationale: when no cap binds, the clamp is inert, so
netting *should* equal the truth — cheap and tax-free where it's safe, protected where it isn't.

---

## Part 1 — The bracket conservatism tax (the original, still-valid finding for the bracket path)

The gap an LP eats crossing `fair → burn`. Root cause: NAV bounded from **aggregates, not per-member
enumeration**, so a heterogeneous bucket's `[lower, upper]` is wide.

**It scales with utilization** (measured, calm heterogeneous 1pp-band book, lev 5):

| Utilization | Round-trip tax |
|---|---|
| 0.4% | 5 bps |
| 4.4% | 52 bps |
| 17% | 209 bps |
| 43% | 524 bps |
| **74.8%** | **901 bps** |
| 87% | 1048 bps |

The tax is ~`(rate spread) × (notional/pool)` = heterogeneity × leverage × utilization. **Homogeneous
buckets pay 0** (the bracket self-collapses). So it is a **tail** cost concentrated in heterogeneous,
high-utilization buckets — but at high utilization it is *large* (≈9% round-trip at 75%), which is the
"insane tax on honest LPs" that motivated the netting path.

Other bracket-path properties (unchanged, still relevant since the gate uses the bracket for at-risk buckets):

- **Non-zero requires** a heterogeneous bucket **AND** accrued LP profit. A cap binding amplifies but is
  not required.
- **Leverage is non-monotonic** in the no-cap regime (hump, peaks ~4×: `1×:73 · 4×:164 · 12×:61`);
  monotonically decreasing in the cap-binding regime (`1×:658 · 12×:203`).
- **Self-resolving**: liquidating/settling the offending swaps collapses the gap (`538 → 239 → 0`); the
  withheld value flows to remaining LPs.
- **Linear in concentration**: `cost ≈ per-bucket ceiling × bucket's fraction of pool NAV`.

---

## Part 2 — Tax vs Theft: why netting must be (near-)exact

This is the load-bearing distinction. The bracket can be sloppy and wide and still be **safe**, because
its error is a two-sided spread — both mint and burn are penalized, so the pool never leaks. Netting is a
**single point**; if it drifts from the truth in a direction, there is no spread to cross and an attacker
extracts the difference. **Bracket error = tax (safe). Netting error = theft (unsafe).**

Measured on the CAND-003 same-band cap-straddle (two swaps in one bucket, one capped, one not):

| Valuation | Extraction |
|---|---|
| **Blind netting** (drop the bracket by band width — the naive prototype) | **$133 stolen** |
| Bracket everywhere (current production) | $0 |
| **Danger-gated netting** | dust (209 atoms) |

The blind prototype re-opened a CAND-003-class theft; the gate closes it by detecting the cap-straddle and
routing to the bracket. Confirmed non-vacuous: forcing the two legs into one bucket makes the extraction
reappear at $91.86.

---

## Part 3 — Gas

*Verification: `DbgGasProbe` (per-bucket, reproducer), `DbgMaxOccupancyGas` (scaling, reproducer). Neither
asserts a budget yet — see Part 3b for why and what to promote when the design locks.*

Per-bucket `supplyCollateral` gas through `poolBounds` (gate vs always-bracket, at 18 bands):

| Bucket at transaction time | Gated | Always-bracket |
|---|---|---|
| Homogeneous | 175,297 | 175,361 (≈equal) |
| Heterogeneous, at-risk | 184,509 | 184,281 (≈equal) |
| Heterogeneous, **calm** | 212,704 | 183,876 (**+29k, +15.6%**) |

- The gate is **not** a gas saver vs production. It costs ~the same except on heterogeneous-calm buckets,
  where the two netting valuations add ~29k — spent only where they erase a real tax.
- The **finer bands** (10→18) are a *separate* cost: more rate segmentation → more occupied buckets for a
  rate-diverse book → more `poolBounds` iterations. For realistic (0–16% range) books the full 18-band+gate
  system is likely **more** gas than 10-band production; equal for clustered/homogeneous books.
- So the honest gas story: we spend gas (mostly via finer bands) to buy the tax reduction. It is not free.

---

## Part 3b — Gas scales O(occupied sub-buckets): a reachable LP-withdraw DoS

`poolBounds` runs on **every** LP op and iterates **every occupied sub-bucket** (`occupiedBucketIds` → per-
bucket valuation, ≤ `MAX_CORNERS` corners, + the netting premium on heterogeneous-calm buckets). It is
hard-capped at `numBuckets × NUM_RATE_BANDS ≤ 181 × 18 = 3258` — bounded, but the bound is large.

Measured `withdrawCollateral` gas vs occupied heterogeneous-calm sub-buckets (`DbgMaxOccupancyGas`, each
bucket = 2 entry-time-heterogeneous swaps, prices near par so the gate nets):

| Path | marginal gas / bucket | fit | **bricks a 30M-gas withdraw at** |
|---|---|---|---|
| Always-bracket (production-representative) | ~71k | `77k + 71.0k·K` | **~422 sub-buckets** |
| Gated, 18 bands (prototype) | ~99k | `47k + 99.4k·K` | **~301 sub-buckets** |

The +28k/bucket gap is exactly the Part 3 netting premium. **Both thresholds sit far below the ceiling**
(1810 at 10-band production, 3258 gated), so:

- **This is a pre-existing vector, not introduced by the prototype.** Always-bracket at 10-band production
  already bricks an LP withdraw at ~422 occupied sub-buckets — well under its 1810 ceiling. `poolBounds`
  re-scanning all buckets per LP op is a latent DoS whenever `numBuckets` is large.
- **The prototype worsens it** on two margins: the +29k netting premium lowers the threshold ~30%
  (422 → 301), and finer bands raise the ceiling ~1.8× and make more sub-buckets reachable per book.
- **Reachability:** ~300 sub-buckets is ~9% of the gated ceiling — e.g. 50 time-buckets × 6 rate bands, or
  181 × ~2. Filling costs the attacker ~2 cheap swaps per bucket (rate-limited: time buckets need entries
  spread over hours/days; bands/interval fee-curve-limited to ~6). Pure griefing, no extraction — but it
  can **freeze LP exits** until the offending swaps settle.
- **The controlling lever is `numBuckets`** (creator-chosen, capped at `MAX_NUM_BUCKETS = 181`). At launch
  `numBuckets = 24`: ceiling `24 × 18 = 432`, fee-reachable occupancy ~144 → ~14M gas — under the limit. At
  the 181 max, brickable as above.

**Mitigations (cheapest first):** (1) lower `MAX_NUM_BUCKETS` (e.g. → ~48) — caps the ceiling directly;
(2) cap the netting path to the top-N highest-tax buckets per op — bounds the +29k blast radius;
(3) cache/incrementalize the pool valuation (update on swap add/remove instead of re-scanning per LP op) —
the O(1)-amortized fix that kills the vector at any `numBuckets`, but a larger change.

**This is the most consequential finding here** — a real, reachable, funds-locking DoS on high-`numBuckets`
markets — and it is largely *independent* of the netting work (the leak in Part 4 is dust; this is not).
(3) is the eventual right answer; (1) is the immediate guardrail.

---

## Part 3c — How each finding is verified

| Finding | Probe | Kind |
|---|---|---|
| Bracket containment / straddle routing / netted-dual equivalence (soundness) | `BucketBounds`, `BucketBoundsAdversarial` (30k runs), `BucketCornerRange` | **asserting guard** (green) |
| Netting valuation error by dimension + homogeneous `==0` self-check | `BucketConvexityDirect` (incl. `test_isolate_fee_vs_baserate`) | reproducer (+ one assert) |
| CAND-003 / same-band cap-straddle extraction | `DbgCand003`, `DbgSameBand` | reproducer |
| Bracket conservatism tax vs utilization | `DbgCalmTax`, `LpWithdrawTaxRegimes` | reproducer (snapshot suite currently RED — encodes pre-gate numbers) |
| Per-bucket + O(occupied) gas, brick threshold | `DbgGasProbe`, `DbgMaxOccupancyGas` | reproducer |

The **soundness** claims are enforced by asserting suites that fail on regression. The **measurement**
claims (leak magnitude, gas scaling, brick threshold) are currently *reproducer* probes — they regenerate
the numbers on demand but do not `assert` a budget, deliberately: the design (band count, `MAX_NUM_BUCKETS`
mitigation, gate-vs-structural-bound) is not locked, and hardcoding thresholds now would just add to the
band-fixture reds. **When the design locks, promote two to asserting guards:** a gas-budget test
(full-occupancy withdraw under the block limit at the shipped `numBuckets` cap) and a residual-bound test
(netting leak < conservative margin at max within-bucket baseRate/time spread).

---

## Part 4 — Is netting actually exact when calm? (direct measurement — the key open question)

Method (`BucketConvexityDirect`): value the aggregate bucket (built by the real `addSwapToBucket`) vs the sum
of each swap valued as its own single-member bucket, **both through the same audited
`calculateBucketUnrealizedPnL`, with caps set to infinity** so no clamp confounds the comparison. The
difference is the pure netting *valuation* error. Self-check: a **homogeneous** bucket returns **exactly 0**
(harness validated).

Pure valuation error, 3 members, $1M notional each ($3M bucket), mid-life (no maturity straddle):

| Heterogeneity dimension | Error | As bps of notional |
|---|---|---|
| swapRate (band width), 1pp | 29 atoms | ~0 |
| Entry index, 1 interval | 0 | 0 |
| **Entry-time spread, 1→13 day** | 1,364 → **249,119 atoms** (~quadratic in spread) | up to ~0.0008 bps |
| **Within-bucket baseRate spread, 1→10pp** (via fee heterogeneity under one swapRate band) | 32 → **355,794 atoms** (~quartic for symmetric members) | up to ~0.0012 bps |
| Combined (realistic mix) | −67,398 atoms (dims partly cancel) | ~0.0002 bps |

**Findings:**

1. **There is exactly ONE inexact term in the whole netting stack** — correcting an earlier, sloppier
   framing of mine. The only approximation is `_fixedLegConvexityCorrection`: the **2nd-order Taylor**
   correction on the *compounded accrued base leg* (Cumulative BUY_FIXED only). Everything else aggregates
   exactly — the fee accrual (`weightedFeeTime`, linear), the straight-line rate/time covariance
   (`weightedRateTime` crossGap, linear), the floating leg, and the harmonic-mean index. So both measured
   residuals are the **same mechanism**: the 3rd-and-higher-order tail the 2nd-order correction leaves
   behind, driven by (a) within-bucket **baseRate spread** and (b) **entry-time spread**.
2. **The "fee residual" was mislabeled.** The FEE probe held `swapRate` fixed at 14.5% by trading fee
   against baseRate, so it was really a **4pp baseRate spread**, not fee non-linearity. Confirmed by
   `test_isolate_fee_vs_baserate`: within one swapRate band the residual is a function of baseRate spread
   only (32 atoms at 1pp → 355,794 at 10pp), ~quartic for symmetric members (the 2nd-order correction
   removes the quadratic; a symmetric member set zeroes the cubic → 4th moment dominates). The entry-time
   residual is ~quadratic (the `g_tt·Var(t)` coefficient underflows in integer math, leaving the quadratic
   time term effectively uncorrected). Both are **structurally bounded**: baseRate spread ≤ band width
   (~1pp) + max fee/premium spread; time spread ≤ `bucketInterval`.
3. **Magnitude is tiny**: order **$0.07–0.4 per $3M-notional bucket** (~0.0002–0.0012 bps of notional) for
   realistic co-located heterogeneity. bps-of-notional is invariant in bucket notional (scales linearly),
   and *falls* with bucket width (quartic in rate spread, quadratic in time spread).
4. **The larger near-maturity error (780k atoms) is the maturity straddle**, which the gate's
   **straddle-guard** (`minEntryTime < now−term < maxEntryTime` → aggregate bracket) already catches — so
   it is *not* a calm-path leak.
5. The earlier "~$0.03 leak" from the extraction differential was a **settlement-timing / MTM-deferral
   artifact** (it hit the bracket too), not a netting valuation error.

**So the netting path has a real, small, gate-uncaught leak — theft, not tax — from a single
2nd-order-Taylor tail, driven by within-bucket baseRate and entry-time spread, on the order of
0.0002–0.0012 bps of bucket notional and structurally bounded by band width and `bucketInterval`.**

---

## Part 4b — Extractability: size vs pool collateral, and (non-)loopability

Part 4 sizes the leak as bps of *bucket notional*. The security question is different: how much can an
attacker extract, as a fraction of *pool collateral*, and can they repeat it?

### Size relative to pool collateral

The residual ε is a fixed fraction of bucket notional (~0.0012 bps at worst-realistic variance). Pool
collateral backs notional at leverage, so:

```
C_locked(bucket) = notional × baseRate × term / (leverage × YEAR)   [= notional × baseRate/leverage at 1yr]
ε / C_locked      = (1.2e-7 × notional) / (notional × baseRate/leverage) = 1.2e-7 × (leverage / baseRate)
```

| leverage | baseRate | ε / bucket-backing-collateral |
|---|---|---|
| 5× | 14.5% | **~0.00040%** (4.0 ppm) |
| 12× | 14.5% | **~0.00099%** (9.9 ppm) |

Relative to *total* pool collateral it is smaller by ~the utilization factor. Concrete: a $1M pool at 75%
util, lev 5, backs ~$26M notional → ε ≈ $2.85 ≈ **0.00029% of pool collateral**. That is the **entire
mispricing** — the ceiling an attacker owning ~100% of the pool could capture. It is **leverage-amplified**
(same notional, less collateral backing it), which is the one dimension worth flagging — but even at 12× it
is ~1 ppm of pool.

### Not loopable

The leak is a **static offset**, not an oscillation, and it is a deterministic function of the bucket's
composition (`Var(baseRate)`, `Var(entryTime)`) — which is set by **buyers** (swaps), never by LP share
trades. Three consequences:

1. **A constant offset yields zero on a round-trip.** Deposit at P_wrong, withdraw at the *same* P_wrong →
   −gas. Profit needs the price wrong at entry and corrected at exit; LP deposit/withdraw does not move the
   bucket composition, so it does not move ε. There is no moving price to sandwich.
2. **The one-time correction (as the swaps settle and ε→0) is not attacker-timed.** It resolves once per
   buyer cohort, over settlement horizons of months, and consumes the offset — it does not regenerate.
3. **Self-manufacturing a high-variance bucket is deeply negative-EV.** Building the variance means buying
   heterogeneous swaps — paying util fee + protocol fee + locking collateral on the full notional. Opening
   ~$26M of notional costs thousands in fees to make ~$3 of ε extractable.

### What the vest cap does and does not stop

The profit-vest cap (`withdraw` burns at `min(currentSharePrice, entryPrice)` for the ~12h window) blocks
the **fast sandwich** — deposit then withdraw around a transient mark move. It does **not** block the
**slow path**: an attacker who deposits into a *net-undervalued* bucket mark (the entry-time residual
pushes the mark low; the baseRate residual pushes it high, and they partly cancel — sign is per-bucket) and
simply **holds to settlement** captures their pro-rata slice of ε when the pool realizes at true value. The
cap only limits burn price relative to entry; it does not prevent capturing genuine NAV convergence after
the window expires.

But the slow path is self-throttling: it is **one-shot** (ε does not regenerate), **bounded by
~0.0003% of pool collateral** even at full pool ownership, requires the mark to be net-undervalued for that
bucket, **dilutes existing LPs pro-rata rather than cleanly stealing**, and ties up capital until the swaps
settle (months). Annualized, the return on that locked capital is a few ppm — far below risk-free. It is
not amplifiable: repeating the deposit does not compound, because the quantity being captured does not
regenerate from the action.

**Bottom line: ceiling ~0.0003% of pool collateral per buyer cohort (up to ~0.001% at 12× leverage),
one-shot, non-loopable, non-amplifiable. The vest cap stops the fast sandwich; the slow hold-to-settlement
capture is real but economically negligible and self-limiting.**

---

## Part 5 — The tradeoff and the recommendation

For honest LPs at ~75% utilization:

| Path | Honest-LP cost |
|---|---|
| Bracket everywhere (safe) | **~900 bps** tax |
| Danger-gated netting | **~0.0002–0.001 bps** residual leak (per notional) |

The netting leak is **orders of magnitude** smaller than the bracket tax it eliminates — it is *theft*
(adversarial, directional) where the tax is *safe* (passive, pooled), but per Part 4b it is **one-shot,
non-loopable, non-amplifiable, ≤~0.0003% of pool collateral**, and it is **structurally bounded** (single
2nd-order-Taylor tail, driven by within-bucket baseRate spread ≤ band width + max fee and time spread ≤
`bucketInterval`). So:

- Netting is strongly favored on honest-LP welfare, **provided the residual is bounded** — and it is,
  structurally, by known quantities.
- **Proportionate fix (recommended): the structural bound.** Prove ε ≤ X for the deployed `bucketInterval`
  + max-fee configuration and document that X sits below the gas + capital-lockup attack floor (Part 4b).
  Zero runtime cost. Given the magnitude and non-loopability, this is the right-sized fix.
- **In reserve: a one-sided conservative margin.** If a reviewer wants netting provably safe *independent*
  of the economic argument, bound the tail by `Var·(halfWidth)²` from the already-stored second moments
  (`weightedRateSq`→Var(baseRate), `weightedTimeSq`→Var(t)) and the box min/max, then subtract on burn /
  add on mint so netting can *never* understate. A handful of mulDivs on values already in memory; turns
  the ~$0.3 leak into a ~$0.3 tax. Note this is a **baseRate/entry-time** margin — *not* a "fee" margin
  (the fee accrual is already exact; fee heterogeneity only matters via the baseRate spread it induces
  under a fixed swapRate band).
- Rate-band swapRate spread and index need no margin (exact to rounding).

## Levers (updated)

| Lever | Effect |
|---|---|
| **Danger-gated netting** | ✅ eliminates the bracket tax on calm buckets; ⚠️ small leak — one-shot, non-loopable, ≤~0.0003% of pool (Part 4/4b) |
| **Finer bands (18 vs 10)** | ✅ shrinks per-bucket heterogeneity (tax + leak both fall); ❌ raises gas for rate-diverse books |
| **baseRate/time conservative margin** | ✅ would make netting safe-by-construction, independent of the economic argument — the reserve fix (not a "fee" margin: fee accrual is already exact) |
| **Tighter bands / smaller `bucketInterval`** | ✅ ~linear on the bracket tax; caps the netting leak hard (quartic in baseRate spread, quadratic in time spread) |
| **Lower leverage** | ✅ lowers the tax; ⚠️ note leak-as-%-of-collateral *rises* with leverage (`ε/C ∝ leverage`) even as bps-of-notional is flat |
| `MAX_CORNERS` 4→8 | ❌ no effect on the rate-only worst case |

## Bottom line

- The **danger-gated netting + finer bands** design **eliminates the large honest-LP conservatism tax**
  (up to ~9% at high utilization) and **closes the CAND-003 cap-straddle theft** the naive band-width
  prototype re-opened.
- It is **not free**: it costs gas (mostly the finer bands), and it carries a **small, real netting leak**
  (~0.0002–0.0012 bps of notional) from a single 2nd-order-Taylor tail, driven by within-bucket **baseRate
  spread** and **entry-time spread** (not fee non-linearity — the fee accrual is exact). The gate does not
  catch it, but it is **one-shot, non-loopable, non-amplifiable, ≤~0.0003% of pool collateral**, and
  **structurally bounded** by band width and `bucketInterval` (Part 4b).
- **Gating item for production**: pick one — (a) the **structural bound** (prove ε ≤ X for the deployed
  config, document it below the attack floor; zero runtime cost; proportionate given non-loopability), or
  (b) a **one-sided baseRate/entry-time margin** from the stored second moments if a reviewer wants
  safe-by-construction independent of the economic argument. Until one is in place, keep the bracket
  (safe, taxed) as the fallback and treat the netting path as experimental.

---

## Part 6 — Resolution + band-width study (2026-07, supersedes the open items above)

The Part 5 "reserve fix" (option b) was **built and shipped**: `SwapFormulas.nettingMargin` — a one-sided
conservative margin subtracted from the burn floor / added to the mint ceiling, gated to Cumulative narrow
bands. It turns the Part 4 leak (theft) into a bounded tax. The gate + margin are green across the full
suite. This part records what was measured after shipping, and resolves the "18 bands is load-bearing"
framing that runs through Parts 4–5.

### 6.1 The margin is validated to long terms

`NettingIndexResidual` fuzzes (256+ runs each) + a deterministic table at **90d, 180d, 365d** terms. The
fair leak is **term-independent** (scales with `bucketInterval`, not term) and the margin holds the `C=2`
headroom at every term, out to 2× the E729 bucket-width ceiling. Sample (250k×10 = $2.5M bucket, 16%):

| term | interval | fair leak | margin charged | headroom |
|---|---|---|---|---|
| 180d | 7d (E729 ceiling) | $2.51 | $5.20 | 2.07× |
| 365d | 15d (ceiling) | $11.48 | $23.74 | 2.06× |
| 365d | 30d (2× ceiling) | $45.64 | $94.84 | 2.07× |

### 6.2 The rate dimension is corrected, NOT bounded by band count (supersedes "18 bands load-bearing")

Parts 4–5 framed the within-bucket baseRate leak as *structurally* bounded by keeping bands ≤1pp. That
predates seeing the whole picture. On current code the rate dimension is **corrected in-mark** by
`_fixedLegConvexityCorrection` (the `varB`/`covBt` 2nd-order term, using stored `weightedRateSq`), so the
leak is the **4th-order** tail — `width⁴`, not `width²`. Measured netting rate leak vs band width
(`NettingIndexResidual.test_rateBandLeak_vsWidth`, center 14%, $2.5M bucket):

| Band width | 1pp | 2pp | 4pp | 8pp | 12pp | 16pp |
|---|---|---|---|---|---|---|
| Accrued rate residual (atoms) | 4 | 6 | 19 | 247 | 1,228 | 3,873 |

Each width-doubling ~16×'s it (quartic), and it only reaches `POOLED_DUST` (1e4) near **~18pp** — 9× wider
than any band we'd ship. The fair mark leaks ~0 at every width (it prices the accrued leg straight-line →
linear in rate → no convexity). **Conclusion: band count is not the load-bearing rate bound; the `varB`
correction is. Widening the bands from 1pp toward 2pp is soundness-safe for the netting leak.**

### 6.3 What widening bands DOES cost: the cap-binding bracket tax (fully-qualified cost model)

The only quantity that grows with band width is the **cap-binding bracket spread** — paid only by
heterogeneous buckets where a cap binds, only on the bracket path (never netting), and only after the
seasoning/move filters below. This subsection gives the whole model; the headline single-bucket number is a
*ceiling*, not the market-wide cost.

**Raw bracket width (bps of notional).** Two-member worst-case pair at the band edges:

| Band width | 1pp | 1.5pp | 2pp | 3pp | 4pp |
|---|---|---|---|---|---|
| 12× SpotRate, deep profit (`test_tax_vsBandWidth`) | 8 | 12 | 17 | 19 | 19 |
| 5× Cumulative, deep gain (`test_lpSharePriceTax_vsBandWidth`) | 9 | — | 18 | 27 | 36 |

**Correction to an earlier claim: it does NOT generally saturate.** The 12× row plateaus because thin buyer
collateral fully clamps the extreme member; at 5× (and lower) the cap only *partially* clamps, so the width
grows **~linearly** with band width (9→18→27→36). Saturation is a high-leverage artifact, not a property.

**LP-facing share-price tax.** The round-trip an honest LP eats crossing mint→burn across ONE cap-binding
bucket is `width/poolNAV`. Since `bucketNotional = NAV·leverage·U/baseRate`:

```
LP round-trip tax (bps of share price) = widthBps(of notional) × leverage × U / baseRate
```

The `leverage/baseRate` factor (~36× at 5×/14%) is what turns the ~9–36 bps-of-notional bracket into a large
share-price number for a concentrated cap-binding bucket. Measured (`test_lpSharePriceTax_vsBandWidth` /
`_lowLeverage`), LP tax in bps at **U = 25%** (this bucket = 25% of pool NAV):

| Leverage | 1pp | 2pp | 3pp | 4pp |
|---|---|---|---|---|
| **1.0×** | **0** | **0** | **0** | **0** (caps never bind — always nets) |
| 1.5× | 26 | 56 | — | 115 |
| 2.0× | 35 | 71 | — | 146 |
| 2.5× | 40 | 84 | — | 174 |
| 5.0× | 80 | 160 | 241 | 321 |

Scale ×3 for a dominant bucket (U=75%), ×1/5 for a diffuse one (U=5%). **1× is exactly 0 at any width** —
buyer collateral covers the full obligation, nothing caps.

**Seasoning gate — the aggregation dilution.** A cap can only bind once the accrued gain exceeds buyer
collateral, i.e. after `elapsed > term / leverage`. Measured widthBps vs seasoning at 4pp
(`test_capTax_onlyOnSeasonedBuckets`):

| Leverage | 10% | 30% | 50% | 70% | 90% elapsed |
|---|---|---|---|---|---|
| 1.5× | 0 | 0 | 0 | 33 | 40 |
| 2.0× | 0 | 0 | 0 | 31 | 37 |
| 2.5× | 0 | 0 | 22 | 29 | 36 |

Fresh/early buckets are **exactly 0** (they net). So the whole-market tax is NOT the single-bucket headline:

```
total LP tax = widthBps × leverage × U_cbh / baseRate
```

where `U_cbh` = utilization sitting in buckets that are ALL of: **seasoned past `term/lev`**, **adversely
moved**, and **heterogeneous**. Three filters cut it down: (1) at most `(1 − 1/lev)` of a uniformly-staggered
book is seasoned enough (≤33% at 1.5×, ≤50% at 2×, ≤60% at 2.5×), and that's under the *max*-adverse move;
(2) a calm market caps nothing → tax ≈ 0 at any width, unless entry dispersion alone binds the cap
(Part 14: `bucketInterval > swapTerm / leverage`, or a large rate move inside one bucket window); (3)
homogeneous buckets pay 0. So the headline is a per-bucket ceiling; the steady-state cost is a fraction of
it, and zero in calm markets outside Part 14's trigger.

**Net:** widening bands costs ~0 in calm/low-leverage operation and a *linear-in-width* premium on the
seasoned-heterogeneous-cap-binding slice during stress. At the likely launch regime (1–2.5× leverage) the
cost is small; at 5×+ it is material on that slice and worth weighing against the gas/co-location win.

### 6.4 The CAND-003 collateral-scale error needs a CROSS-band spread — banding still blocks it

The Part 2 CAND-003 theft ($133/$91) is **cap-after-netting**, distinct from the Part 4 leak. Reproduced on
current code (`Cand003BandingReconcile`): the two POC legs (15% and 45% swapRate) now land in **different
sub-buckets** (bands 15 and 17), so each caps independently and `getPoolSharePrice` reflects the true
**+$183.71** claim — the divergence is closed by **banding, upstream of the gate**. Sweeping the in-one-
bucket cap-after-netting error vs rate spread (`test_capAfterNettingError_vsSpread`, 2× lev, realistic
backing):

| Rate spread in one bucket | 1pp | 2pp | 4pp | 8pp | 12pp | 16pp |
|---|---|---|---|---|---|---|
| Cap-after-netting error (bps of notional) | 0 | 0 | 0 | 100 | 400 | 700 |

**Zero up to 4pp, collateral-scale only at ≥8pp.** The cap only binds once a leg's straddle loss exceeds its
backing, which needs a wide spread — and a wide spread is cross-band, which banding separates. (Onset is
leverage-dependent: ~6.7pp at 2×, lower at high leverage where it becomes the bounded §6.3 bracket tax.)
So **widening to 2pp cannot reopen CAND-003** — that needs the ~30pp cross-band spread banding still splits.

### 6.5 Gas: refined numbers + the trivial-skip verdict

Cold `withdrawCollateral` per occupied sub-bucket (`DbgMaxOccupancyGas`, current 18-band + margin code):

| Sub-bucket composition | Cold gas / bucket |
|---|---|
| Single-member / homogeneous (irreducible floor: ~30k struct SLOAD + point valuations) | **~38–40k** |
| Heterogeneous-calm (netting-dual + margin — busy-market common case) | **~103k** |

Brick threshold ~294 netting-dual sub-buckets vs a 30M block (≈ the Part 3b ~301, refreshed). The
**trivial-bucket skip is a near-no-op** (`test_gas_singleMember_vs_hetero`): it only touches the already-
cheap single-member floor and does nothing to the ~103k path an attacker forces with ≥2 staggered swaps. The
one real per-bucket lever is a **calmness pre-gate** (skip the ~30k enumeration on provably-calm buckets),
but **reducing occupancy via wider TIME buckets** cuts the sub-bucket *count* harder and for free — and the
§6.1 margin makes wide buckets safe. Occupancy is the lever; micro-opts are not.

### 6.6 Current recommendation

1. **Netting margin: shipped and validated.** The Part 5 gating item is resolved (option b). No further
   soundness work required for Cumulative.
2. **Band width: widening to ~2pp is SAFE but NOT the efficient lever** — keep bands at 1pp and widen the
   *time bucket* instead. See §6.7: rate-band tax accrues over the whole term (grows with term) while
   bucket-time tax is term-independent, and bucket width is the more reliable gas/DoS lever. Widen bands only
   in the narrow short-term + rate-volatile + gas-exhausted corner.
3. **DoS lever is occupancy — specifically `bucketInterval` / `MIN_BUCKETS_FOR_SAFETY`** (§6.5, §6.7), not
   band count and not per-bucket micro-opts. Wider buckets shrink `numBuckets`, lowering the ceiling with 1pp
   bands intact. This is the one remaining product/deployment decision.
4. **Spot/SpotCompound** still fall to the bracket (harmonic-index bias uncorrected); netting them for wider
   buckets would add per-bucket cost to those conventions only, leaving Cumulative untouched — not yet done.

### 6.7 Which knob to turn: 1pp bands + wider buckets, NOT wider bands

Given both are soundness-safe (§6.2/6.4), the choice between "widen bands" and "widen time buckets" for a gas
budget is a tax-efficiency question — and the two are **not** symmetric. The deciding measurement
(`BandVsBucketTermScaling`, cap-binding, direct `bucketPnLBounds` with a parametrized term):

| | 30d | 90d | 180d |
|---|---|---|---|
| RATE-het (2pp band) bracket width | 16–18 | 49–56 | 98–112 bps of notional |
| TIME-het (3d entry gap) bracket width | 11 | 11 | 11 bps of notional |

**Rate heterogeneity accrues over the whole elapsed term** (fixed leg × elapsed), so its tax grows ~linearly
with term. **Time heterogeneity is only a difference-in-accrual** (`rate × gap`), so its tax is
**term-independent**. Measured **identical in shape across 1×/2×/5×** (`test_termScaling_rateVsTime_byLeverage`)
— the mechanism is leverage-independent. On a 180d term, doubling the band adds ~+98 bps of notional while
doubling the bucket adds ~+11, for the same gas cut — **~9× cheaper to widen time**.

Three reasons the data favors **1pp bands + wider buckets**:

1. **Band width is the tax-expensive lever** (term-scaling above); bucket time is tax-cheap (~3.8 bps/day of
   notional, flat in term). On the long-term markets where wide buckets are wanted, band tax is worst.
2. **Bucket width is the more effective gas lever.** The rate dimension is sparse (books cluster in 1–2
   bands, so cutting band count often doesn't cut occupancy); the time dimension is dense, so widening
   `bucketInterval` reliably halves active windows. And wider buckets shrink `numBuckets`, lowering the
   worst-case ceiling `numBuckets × NUM_RATE_BANDS` **without touching bands** (e.g. 180d: 15d buckets →
   `numBuckets ≈ 13` → ceiling 234, vs 7.5d → 24 → 432).
3. **1× is moot either way** (`byLeverage`): caps don't bind (raw gain `≈ 0.9·lev ×` collateral < collateral
   at lev 1), so the gate nets and both levers cost ~0. The rate-vs-time gap only bites at ≥2×, and there
   time still wins by the same shape.

**Caveat:** "even wider buckets" isn't free — the time tax is term-independent but still ~3.8 bps/day
(a 15d bucket ≈ 55 bps of notional on cap-binding buckets), bounded by the netting margin (valuation-safe to
365d) and `MIN_BUCKETS_FOR_SAFETY`. It is the cheaper marginal lever the whole way, not a free one.

**Recommendation: keep `NUM_RATE_BANDS` at the 1pp scheme; drive gas/DoS reduction with `bucketInterval`
(and the smaller `numBuckets` it permits).** Widen bands past 1pp only in the short-term + rate-volatile +
bucket-exhausted corner. Pinned: `BandVsBucketTermScaling.t.sol`, `BucketBandTax.test_timeVsRate_bracketTax`.

---

## Part 7 — Post-fix state (2026-07-28): corner-cap starvation removed; netting reachable in prod regimes

Parts 1–6 assumed the netting gate was reachable whenever a bucket was calm + narrow-band. It was not:
`MAX_CORNERS = 4` ran **before** the gate, and any bucket heterogeneous in 3+ box dimensions fell to the
aggregate-collateral bracket without ever reaching netting. Realistic prod buckets are *always* 3–4-dim
heterogeneous (entry time + entry index for any staggered entries; utilFee via the 1% slope every launch
market ships — folded into the BUY_FIXED rate box; in-band rate drift). Measured on the 180d/18d-bucket
setup: **2,268 bps round-trip at ~11% bucket utilization** (scaling ≈ 2× utilization) — the netting path
was effectively dead code for the common prod case. Every measurement suite in Parts 1–6 configured
`utilFeeSlopeWad = 0` and flat rates, which is why this never surfaced.

### 7.1 The fix (shipped on this branch)

- The corner enumeration's only expensive term (the `deriveRateFromIndex` exp/ln) depends solely on the
  (index, entryTime) corners → hoisted to ≤4 evals/bucket regardless of corner count; the fee-invariant
  leg family is hoisted out of the fee/premium corner loops (`SwapFormulas.calculateBucketPnLDualRange`).
- `MAX_CORNERS` 4 → 32 (the 5-dim maximum): the corner-count fallback is unreachable; every
  non-straddling bucket takes the tight path, and narrow-band Cumulative buckets reach the netting gate.

Result: **0 bps** round-trip in all realistic regimes (1% fee slope, ±5bp in-band rate wiggle, staggered
entries over 6d windows). Pinned in CI by `ProdBucketNettingTax.t.sol` (asserts ≤ 2 bps; the regression
mode would read thousands of bps).

### 7.2 Margins now validated at FULL reachable width (supersedes the §6.1 caveat)

§6.1's "valuation-safe to 365d" rested on ≤14–30d windows, a linearized index, and comments citing the
obsolete `term/24` ceiling. Now validated across the entire regime the shipped bounds permit —
`bucketInterval` from the E729 floor (`term/10`) up to E704's maximum (the whole `swapTerm`) — on a
**compounding** index path with **bimodal** (max-Var(t)) arrivals and fee spread:
`test_nettingMargin_fullReachableWidth` + `testFuzz_nettingMargin_fullWidth` (2048 runs). Headroom is a
flat ~2.0–2.1× everywhere (1.98× at 365d bimodal full-width — the compounding curvature costs ~6%).
Still empirical: a closed-form bound on the leak coefficient remains the upgrade to "proven".

### 7.3 Gas after the fix (supersedes §3b / §6.5 numbers)

The E729 inversion (`MAX_ACTIVE_WINDOWS = 10` floor; `MIN_BUCKETS_FOR_SAFETY` is gone) caps occupancy at
(10+1) windows × 10 reachable Cumulative bands = 110 sub-buckets. Per-bucket worst is now the 16-corner
tight path (~150k marginal), not the old cheap fallback:

| Scenario | supply / withdraw |
|---|---|
| Adversarial ceiling (110 × 16-corner sub-buckets, ~220 real-collateral swaps) | ~16.35M / 16.35M |
| Organic 90d, ~70% util, 11 windows × 1 band | 1.88M / 1.89M |
| Organic 90d, ~70% util, 11 windows × 2 bands | 3.73M / 3.74M |

Harnesses: `DbgMaxOccupancyGas` (ceiling, 18M alarm), `DbgRealistic90dGas` (organic). The ceiling is
~45% of a mainnet block, under Arbitrum's per-tx cap; only LP supply/withdraw pay it (liquidation,
settlement, buys are per-swap). The trade vs pre-fix: worst-case gas rose 9.3M → 16.35M because buckets
that previously took the near-free (but 2,268-bps) fallback now do real valuation.

### 7.4 Shipped band scheme + housekeeping

- Shipped: `NUM_RATE_BANDS = 11` (2pp interiors over (0,18], open caps at ≤0 and >18%) — coarser than
  §6.7's 1pp recommendation; sound per §6.2 (the rate-dim netting leak is quartic-dust past any band
  width we'd ship), and the cap-binding band tax of §6.3 is the accepted cost.
- The one-shot measurement probes this doc cites as reproducers (`DbgCalmTax`, `DbgSameBand`,
  `DbgCand003`, `DbgGasProbe`, `DbgGasTier1`, `DbgGas90x3`) are deleted — their numbers are recorded
  here and their regimes are either impossible under the E729 floor or covered by live asserting suites
  (`LpWithdrawTaxRegimes`, `Cand003BandingReconcile`, `BucketCornerCap`, `ProdBucketNettingTax`,
  `DbgMaxOccupancyGas`, `DbgRealistic90dGas`). `M15Reachability` was ported to the new regime.

---

## Part 8 — The surviving mint/burn tax: mechanism + governing formula (2026-07-28)

Part 7 drives realistic *calm* buckets to 0. The tax that **remains** is exactly the regime the gate
correctly declines to net: a **cap-binding heterogeneous** bucket, where netting would hide the capped
value (the CAND-003 theft) so the gate falls back to the two-sided bracket (a *tax*, never theft — mint >
burn confirmed throughout). This part pins its mechanism and bound. All measurements Cumulative BUY_FIXED
unless noted; suites `LpWithdrawTaxRegimes`, `Cand003BandingReconcile` (asserting, CI-green).

### 8.1 Two necessary conditions: heterogeneity AND a binding cap

Neither alone produces tax (`test_threeCoLocated_inBand`, `test_coLocatedTax_vsFloatingDivergence`):

| Bucket state | Round-trip tax |
|---|---|
| Homogeneous (any leverage / ITM depth) | **0** — no member divergence to bracket |
| Heterogeneous, **no cap binds** (≤2× lev, or floating ≈ entry rate), even at full 1.8pp band spread | **0** — the gate *nets* the multi-member bucket |
| Heterogeneous **+ a per-swap cap binds** | bounded bracket tax (below) |

So the CAND-003 zero (`Cand003BandingReconcile`: mint == burn == 1.18371 WAD, 0 bps, both at the true +183
claim) is partly a *single-member* collapse — but a genuinely multi-member calm bucket also nets to 0. The
tax appears **only** where heterogeneity and a bound cap coincide (the CAND-003 regime itself).

### 8.2 Governing formula — additive in EXPOSURE, not cell count

```
tax_bps  ≈  Σ_buckets (bracketₖ) / NAV  ≈  (cap-binding heterogeneous notional / NAV) × (effective in-band spread)
```

`poolBounds` **sums** each occupied cap-binding bucket's bracket, but each bracket ∝ *that bucket's*
notional — so the driver is the **fraction of pool NAV sitting in cap-binding heterogeneous buckets**,
scaled by their in-band spread (bounded by band width). Cell count is **not** a free multiplier:

- Splitting a **fixed** exposure across N sub-buckets is ~flat — Spot `test_spot_cellCount…` 12/12/12;
  Cumulative `test_cumCapBinding_additiveInExposure…` **99 / 99** (1 vs 2 buckets, same 2M).
- Adding a **fresh** bucket's worth of new notional IS additive — `99 → 196` (2 buckets, 4M).
- ∝ 1/NAV (`test_dilution_linear`: 90/45/22 at 100/50/25% concentration); ∝ notional
  (`test_spot_worstCase_vsUtilization`: 0 → 74 bps as util → 93%, cap-binding regime post-SpotRate-netting —
  this read 46 → 6,728 bps *before* SpotRate netting when every Spot bucket bracketed); × spread
  (`test_threeCoLocated`: 0 / 16 / 147 bps at 0 / 0.2 / 1.8pp).

Regimes: **linear** in the ratio while modest; **saturating** toward ~100% as a bucket's bracket
approaches its backing (the "untradeable" tail — a bracket cannot exceed the collateral it clamps).

### 8.3 Shape vs leverage — a hump, not monotone (`test_coLocatedTax_vsLeverage`)

`1×:0 · 2×:0 · 3×:126 · 4×:147 · 5×:144 · 6×:143 · 8×:128 · 12×:85` (wide 1.8pp bucket). Zero below the
cap-binding threshold (thick backing ⇒ gate nets), **peak in the mid-range (~4×)**, declining at high
leverage (thin collateral clamps the bracket — but trades tax for liquidation risk). So "lower leverage ⇒
less tax" is false in the mid-to-high range; the win is going **below the cap-binding threshold** (→0).
The threshold is per-market — where a normal floating move over the term stops fitting inside prefunded
backing — moving with ITM depth, term, and spread (~2.5× for 7% rates / 5% floating / 90d / 1.8pp here).

### 8.4 Shape vs floating divergence — rises then saturates (`test_coLocatedTax_vsFloatingDivergence`)

Floating vs the ~7% entry rate: `7%(=entry):0 · 6%:91 · 5%:147 · 4–1%:147`. Zero at entry, rising with
divergence, **saturating at the band-width ceiling** once the cap fully binds (further divergence adds
nothing — the mark is already clamped at collateral). Self-limiting in time: a *fully* cap-bound swap is
**liquidatable**, so keepers/settlement clear it and the bucket divergence (hence tax) collapses (Part 1's
`538 → 239 → 0`). The bracket tax is a transient worst case between cap-bind and liquidation.

### 8.5 The three independent knobs to bound the worst case

Any one shrinks the ceiling; the fabric only tears when a **large, band-edge-heterogeneous, cap-bound**
slice of notional sits on a **thin** pool:

1. **Leverage under the cap-binding threshold** — fewer buckets ever bind (§8.3).
2. **Tight bands** — caps the spread multiplier (§8.2); the shipped 11-band/2pp scheme is the accepted cost.
3. **Concentration limit** — no single heterogeneous bucket large vs NAV (§8.2, `test_dilution_linear`).

### 8.6 Cross-references / open items

- **Spot / SpotRate netting (SHIPPED `f5f7be42`, VERIFIED at Cumulative parity):** the `eligible` gate now
  admits `SpotRate && weightedEntryIndex > 0` (`SwapFormulas` ~L1302) and routes it through the same danger
  gate, netting the *additive* index leg via the arithmetic `weightedEntryIndex` moment (harmonic mean is
  exact only for the Cumulative *ratio* leg). Verified: a calm band-edge bucket nets to **0 for BOTH
  conventions** at 1–4× (`test_spotRateNetting_vsCumulative_bandEdgeParity`: 0/0/0), and the only residual
  is the *shared* cap-binding bracket at high leverage — **identical** Cumulative vs SpotRate (34/34 at 8×).
  So SpotRate now carries the same bounded cap-binding tax as Cumulative (§8.1–8.4), not the old
  bracket-everywhere cost. **SpotCompoundRate netting SHIPPED (`95c29fa6` log moment, `9571bd97`
  symmetric geometric recon + `SPOT_COMPOUND_NETTING_INDEX_FLOOR`):** its ln payment is linear in
  ln(idx), so the geometric mean of the maintained `weightedLnIndex` moment is exact and it nets through
  the same danger gate as the other two conventions. Verified at FULL SpotRate parity —
  `test_spotCompound_vs_spotRate_worstCase_vsUtilization` asserts row-equality at every utilization on
  the band-edge sweep (the 46 → 6,728 bps tail earlier in this bullet's history described the
  pre-netting state and is obsolete). Residuals: the exp/ln reconstruction's notional-proportional
  quantization is covered by `nettingMargin`'s n-scaled dust term, and deeply-decayed index boxes
  (below the netting index floor, ~1000× decay) keep the bracket — the floor check can only fail
  toward the conservative side.
- **Post-liquidation stale-box survivor tax (~75bp) — FIXED (2026-07-30, certified box tightening):**
  the widen-only boxes a departed member (settle / early-exit / LIQUIDATE — the cap-binding corner)
  leaves behind used to tax the surviving cohort's bracket pricing 31–75bp at 2.5–4× leverage (and
  0 at ≤2× until rate divergence crosses the cap threshold — `DbgStaleBoxCertifiedTighten` maps the
  full leverage × cohort × divergence surface). `Utils.removeSwapFromBucket` now calls
  `PoolInternalsLib.certifiedBoxTighten`, which re-derives the lpRate / entryIndex / entryTime boxes
  from the survivors' maintained second moments via the weighted Samuelson bound
  |xᵢ − μ| ≤ σ·√((N − nₘᵢₙ)/nₘᵢₙ), intersected with the stale box (containment-preserving) and
  outward-rounded (never reverts on the removal path). New moments: `weightedLpRateSq`,
  `weightedIndexSq`, `minMemberNotional` (Types.Bucket); `weightedEntryIndex` promoted to
  all-convention maintenance to anchor the index dimension. Measured result: the 75bp scenario
  prices at <15bp through the live path (bit-identical to the fresh-cohort baseline for small
  cohorts; the n≥4 residual is legitimate heterogeneity + `√(n−1)` slack, not ghost-corner tax).
  Fee/premium boxes are left uncertified (minor gate contributors). Verified:
  `BucketCertifiedTighten.t.sol` — differential containment fuzz (survivors always inside the
  re-certified box, incl. whale+minnow weightings where the equal-weight bound would be unsound) +
  the end-to-end tax regression. A permissionless exact-repair poke would additionally close the
  n≥4 Samuelson slack, if post-launch data shows large-cohort buckets holding meaningful tax.
- **Un-migrated read surface:** `KairosMarketAdapter._realAssets` marks the Morpho vault NAV via
  `getVirtualSharePrice` (netted `min(fair,accrued)` in `VirtualShareLib`), **not** the `BucketBoundsLib`
  bounds the core LP path uses — so the cap-after-netting slack persists on that surface (bounded to dust
  for interior bands by banding; the open end-caps are the residual). Migrate the virtual path to bounds,
  or prove the open-band residual unreachable.

## Part 9 — Per-member fee-coupling of the buyer cap (2026-08-03): fee-dispersion excess reclaimed

The bracket's buyer-side gain overshoot is now FEE-CORNER-COUPLED
(`SwapFormulas._dualPnlRanges` / `composeBounds(gainOvershoot, ...)`): each fee/premium corner's
PnL is measured against that corner's own buyer cap instead of the cross-paired `(fLo, pLo)`
box-minimum, and the enumerated netting gate's buyer side reads the coupled overshoots (zero ⟺
no member's own cap can bind at any fee corner). Soundness: PnL and cap are both linear in
(fee, premium) at fixed other corners → corner-attained; the cap's rate arg stays at the box-min
|base| (under-approximates every member's cap in the rate dimension); Halmos-proven via the
ogMin + overshoot-monotonicity decomposition (`BucketBoundsBitwuzlaHalmos`, premise P2′ carried by
`BucketCapCouplingPremise`, 40k runs).

Measured (same `DbgCapBindTax` probes as Part 8's model; 90d term, 2–3×, 25k LP / 1M notional
concentration — divide bps by ~6 for a realistic ~10% bucket share):

- **Fee channel (test D, prem 0%/4% around 2%, same base):** excess-conservatism **1368–3320 bps
  → 0 bps** at days 60/75 across 2–3×; the only residual is the final-day deep-bind regime
  (day 89: 56 bps correct-cap + 1368 bps excess at 2×), where the raw fee-corner PnL RANGE (not
  the cap pairing) is the binding conservatism.
- **Fee-dispersion onset (test C):** at 2× the fee-dispersed book now binds at day 87 (control:
  never) vs the pre-fix 28–33-day-earlier onset; mid-life fee-dispersion tax 0 bps through day 75.
- **Mint side / attack (test A):** `mint ≥ fair ≥ burn` holds, attacker round-trips at a loss,
  cap-bind-attributable incumbent dilution stays CLOSED (dispersed ≤ calm) at 2–3×.
- **Base channel (test B) — the DEFERRED remainder:** excess still 1198–2154 bps mid-to-late
  life. Reclaiming it needs rate-dimension coupling of the cap, which is NOT corner-attained
  (gain(r) and cap(|r|) are both piecewise-linear-convex; needs breakpoint analysis at the r=0
  crossing + the compound-escape regime) — its own follow-on, `tasks/cap-coupling.md`.
- **Open-cap crossing not reopened:** `DbgFeeBandingTaxTradeoff` scenarios hold at ≤100 bps
  round-trip. **Gas:** worst-case occupancy withdraw 13.17M vs the 16.78M EIP-7825 cap
  (`DbgCertMissOccupancyGas`), no regression from the ≤4 per-bucket cap evaluations.

`buyerCapBinds` (the forceDeallocate pending-recovery signal) moved to `accGainOvershoot > 0` —
strictly fewer false positives, non-maskability preserved (a liquidatable member forces a positive
overshoot at its own fee corner; `ForceDeallocateAggregateLiquidationGapBypass` +
`testFuzz_guardBlocksIffMaterialGap` green).

## Part 10 — Rate-dimension coupling of the buyer cap (2026-08-04): base-dispersion excess reclaimed

The overshoot fold is now coupled across ALL THREE cap dimensions (`SwapFormulas._foldOvershoot`,
one shared body for the dual enumeration and the single-mark twin): each rate evaluation point's
per-fee-corner gain max is measured against that (rate, fee, premium) point's own cap, instead of
holding the cap's rate arg at the box-min |base|. Part 9's deferral note guessed the rate axis
needed "breakpoint analysis at the r=0 crossing" of two convex pieces — the real story is simpler
and one piece of it is the OPPOSITE convexity:

- `cap(r)` is piecewise-linear with kinks ONLY at ±`MIN_RATE` (`effectiveRate`'s floor makes it
  flat across [−m, m], so the |r| kink at 0 is inside the flat segment). The kinks are injected
  as extra rate evaluation points when a box straddles them (`_rateEvalPoints`; no production
  band does — bands are entirely on one side of ±0.01%).
- Straight-line legs are linear in r → gain − cap is endpoint-attained per segment.
- The compound accrued leg (Cumulative BUY_FIXED) is **CONCAVE** in the folded rate (fractional
  power, f″ < 0) — the escape argmax can be strictly interior. Coupled fold + chord-deviation pad
  `ceil(n·Δy²/32)` when `rLo ≥ 0` (|f″| ≤ n/4 for y ≥ 0; the bound is TIGHT — worst observed
  deviation 0.9993× of it); BAIL to the pre-coupling box-min fold + escape cover when `rLo < 0`
  (synthetic-only; E512). A uniform `ceil(n/leverage)+3` pad covers the cap's double-ceil
  quantization. Mechanized: `scripts/verify_rate_axis_coupling.py`; carried by the extended
  `BucketCapCouplingPremise` (40k coupled-P2′ fuzz + kink-neighborhood samples, 10k run at
  1e18–1e24 notionals pinning the integer pad in atoms, a pinned compound interior-argmax
  witness exercising the concavity pad, and the negative-fold witness pinning the bail path).

Measured (same `DbgCapBindTax` probes, two-compile A/B at 2f631494⁻¹ vs 2f631494):

- **Base channel (test B) — the headline:** every pre-onset point collapses to ~0: at 2×
  days 75/89 excess **1198/1662 → −110/−24 bps**; at 2.5× days 60/75 **1351/1857 → −215/−114
  bps**. Post-onset genuine-bind points (2.5× day 89, 3× all days) improve 745–871 bps with
  1015–1591 bps remaining — that residual is the raw corner-range regime (the same final-day
  structure the fee channel shows in Part 9), not the cap cross-pairing, which is now gone.
- **Fee channel (test D): bit-identical before/after** (zero delta at every leverage × day) —
  the rate coupling degenerates to the fee-coupled fold on rate-degenerate boxes.
- **Mint side / attack (test A):** the dispersed cap-bound book now prices like the CALM control
  (incumbent dilution 106.5 vs 106.8 tokens; before, the inflated bracket over-charged the
  late minter into a 313-token loss — that over-charge was the excess tax itself). The attacker
  round-trip becomes the calm-equivalent late-deposit deferral yield (~133 tokens on 20k across
  settlement); cap-bind-ATTRIBUTABLE dilution stays CLOSED (dispersed ≤ calm) at 2–3×.
- **Open-cap crossing not reopened:** `DbgFeeBandingTaxTradeoff` 4/4 green (≤100 bps holds).
- **Gas (isolated, occupancy ceiling):** calm withdraws land BELOW the pre-coupling baseline
  (Cumulative 14.14M, SpotRate 13.64M, SpotCompound 14.51M; −38–52k — the fold restructure's
  unrolled corners + first-touch merge pay for the coupling and then some); worst-case
  max-dispersion +27–59k (SpotCompound 15.50M vs the 16M budget / 16.78M hard cap). The screen
  is per-mark now, so a mark whose corner max sits under the box-min cap pays no fold and no pads.

Consumers unchanged: `composeBounds` / `buyerCapBinds` / the netting gate read the same overshoot
fields, which only tightened (zero ⟺ no member's own cap can bind at any evaluation point).
Certificate-pass still implies enumerated-gate-pass through the per-mark screen. Identity suites
(117 tests), guard suites, and halmos green.

## Part 11 — Per-mark netting gate (2026-08-04): the dual-mark AND-fallback tax removed; uniform 63-sub-bucket geometry

### 11.1 The finding

The gate netted a bucket only when BOTH marks' clauses passed. When a band sits far enough above the
float that the FAIR mark is projection-cap-bound from day 0 (buyer-side iff r > float·lev/(lev−1);
pool-side mirror r < float·lev/(lev+1)), the AND failed for the bucket's whole life — so the ACCRUED
mark, whose own clauses pass and which would net exactly, also paid the dispersion-width corner
bracket on BOTH mint and burn. Instrumented on the steady-state dispersed 2× book: 65% of
enumerated-gate evaluations were accOk-only (0% fairOk-only, 35% both-fail), the pool-level burn
`min(fairLower, accruedLower)` bound on the ACCRUED leg 15/15 evaluations, and the honest-LP
round-trip tax read **~190 mint + ~209 burn ≈ ~399 bps of fair** over the calm control (~0). The
regime populates whenever rates move meaningfully during a term — exactly when LP exits cluster.

### 11.2 The fix — a routing split, no new math

`priceBucketForPool` evaluates the two (already mark-local) clause sets independently and nets each
mark on its own: `BucketPriceResult.netted` → a `nettedFlags` bitfield (bit0 accrued, bit1 fair),
`_nettedTrio(p, bucket, r, accOk, fairOk)` writes only the flagged marks' outputs, and the
`_nettedMarks` twin skips the unflagged mark's tail (the projected remaining legs + the fair-side
margin keys) over the one shared prelude. The consumer (`_activeBucketBounds`) selects per mark:
netted trio under a set bit, `composeBounds` from the SAME dual range under a clear bit.
`buyerCapBinds = accGainOvershoot > 0` uniformly — `anyBucketCapBinds`/forceDeallocate semantics are
bit-identical. Soundness rests on the same per-mark premise the gate always used ("no cap can bind
on mark M ⟹ M's netted point == M's true per-swap sum"); each clause set is mark-local (the accrued
gate cap backs off the pool-side liquidation reward; the fair bracket never carried liqExt).

Evidence (`NettingIndexResidual`): four deterministic routing pins (accOk-only, fairOk-only via the
reward-window sweep — its one organic trigger, both-pass trio identity, both-fail bracket identity
vs `BucketBoundsRef`) plus a 2048-run forced-population containment fuzz across all three
conventions whose parameter ranges guarantee the accOk-only regime, so the routing bits are asserted
on every draw. The reward-window backstop pin also asserts bit1 stays set while bit0 flips.

### 11.3 The geometry consequence — uniform 6 windows × 9 bands (EIP-7825)

The new binding gas worst case is the single-mark book (enumeration + fair fold + netted trio + one
composeBounds); measured isolated, SpotCompound's 72-sub-bucket ceiling breached the 16,777,216
post-Fusaka per-tx hard cap (16.845M). Rather than a convention-asymmetric trim, the geometry is now
UNIFORM: `MAX_ACTIVE_WINDOWS = 6` (7 active windows) and one 9-band ladder for every convention —
Cumulative gains the (18.5,28] narrow band and the >28% open cap, `rateBandIndex`/`isNarrowBand`
lose their convention branches, ceiling = 7×9 = **63 sub-buckets** everywhere. High-rate Cumulative
cohorts now net in (18.5,28] instead of paying the open-cap bracket (the ~1700bp-scale tax Part 6
measured there). Isolated worsts on the 63-bucket books: **Cumulative 16.29M (binding, ~484k under
the hard cap)**, SpotCompound 14.78M, SpotRate 13.92M; budgets re-based (WORST 15.7M/14.25M, CALM
15.1M/13.45M). M15 time-spread dust re-measured at the wider 61d windows: $11.40 on $2M.

Alongside: `_negFoldEscapeCover` gained a magnitude-keyed second term (the entry-time dip, keyed to
the floor magnitude yLo², joining the span-keyed bump; both via ln(1+y)² ≤ 2y² on the seam-bail
region → n·(ySpan² + yLo²)/4) — closing a pre-existing soundness-margin gap the containment fuzz
surfaced (a real-arithmetic shortfall scaling with notional and rate², not rounding dust). E512-clean
production books pay zero (engages only when the folded rate floor is negative).

### 11.4 Measured after (same `DbgHonestLpRoundTrip` probes, 63-bucket geometry)

- **Steady-state 2× (the headline):** dispersed totalSpread **110–230 bps vs calm control 8–12**
  (days 92–122; the pre-fix read was ~399 vs ~0). The pre-onset/above-float channel is gone; the
  residual is the both-fail population — post-onset cap-binding buckets paying the Part 8 bracket —
  plus the tranche-phase oscillation visible in the day-to-day alternation. `capBinds` stays true
  throughout (the both-fail buckets carry accrued overshoots), so the forceDeallocate posture is
  unchanged, and the burn-side reclaim (~209 → ~50 bps of the calm gap at day 92) landed on the
  accrued leg exactly as the 15/15 min()-leg instrumentation predicted.
- **Pre-onset side-split probes:** every book — CALM-CTL, BAND4-only, BANDS56-only — now prints
  the SAME schedule (totalSpread 0/25/39/48 bps at days 18/30/45/60, `capBinds` false, values equal
  across books to ~1 bp). The 10% fair-bind-threshold split Part 8 needed to explain is simply gone.
- **Single-tranche 2×:** 0–171 bps pre-onset (days 18–60), onset day 70, 197–241 bps late-life —
  the surviving curve is the Part 8 bracket regime on genuinely cap-bound buckets.
- **Cap-bind attack surface (`DbgCapBindTax` test A):** cap-bind-attributable incumbent dilution
  stays CLOSED at every leverage (dispersed ≤ calm: 106.5 vs 106.8 / 39.4 vs 106.3 / 0 vs 48.3
  tokens; attacker round-trip at 3× still a 140-token LOSS).
- **Open-cap crossing not reopened:** `DbgFeeBandingTaxTradeoff` 4/4 green, round-trips 31–35 bps
  (≤100 holds) with the scenarios landing in bands 6/7 of the uniform ladder.

Full gate 2476/0 (+2 pre-existing skips); identity/containment/routing cluster 143/143.

## Part 12 — Float-path scenarios (2026-08-05): the tax under moving rates

Every number above was measured under a **constant** 5% float. But the fair-bind thresholds are
float-keyed (buyer-side r > float·lev/(lev−1), pool-side r < float·lev/(lev+1)), so a moving float
repopulates the cap-bound set mid-life — the regime where LP exits actually cluster. The
`DbgHonestLpRoundTrip` FLOAT-PATH section steps the environment mid-run (exact piecewise-constant on
all three conventions: the mock's Cumulative projection is re-anchored at each step and the market
index accrues the pre-step window before the switch). All runs 2×, dispersed vs calm control;
read the **differential** — the step moves NAV genuinely in both books.

**Shock down 5% → 2.5% at day 45** (bands 4–6 cross the buyer-side threshold mid-life —
the scenario the per-mark gate was built for): dispersed totalSpread 0/49/64 pre-step
(days 18/30/42) → 69/75/88/103/115 (days 48–85); calm 0/25/34 → 38–69. Differential grows only
24 → 46 bps across the step: the newly fair-bound buckets keep netting their accrued marks
(per-mark routing), and late-life lands **below** the constant-float single-tranche curve
(115 vs 197–241 at day 85) despite an earlier accrued onset (`capBinds` day 65 vs 70).

**Shock up 5% → 8% at day 45** (bands 1–3 cross the pool-side threshold) — **the adverse
direction**: dispersed 78/174/199/276/294 vs calm 42/78/85/101/113 (days 48–85), differential
36 → **181 bps**. Rising rates put the below-float half of the book into pool-side fair binding
while buyer-gain overshoots accumulate toward the accrued caps (`capBinds` flips day 75) — the
both-fail bracket population, populated harder than any static book measured. This is the
residual's true worst case, and it is bounded near the static both-fail range, not a blow-up.

**Trend vs shock (path-shape independence):** the −0.5pp-per-10-days drift to the same 2.5%
terminal float lands within 1 bp of the day-45 shock at day 85 (116 vs 115 dispersed, 70 vs 69
calm). The tax is keyed to the terminal (float, book-age) state, not the path taken to it.

**Steady-state book, shock at day 96:** dispersed 118–121 pre-step → **206** at day 98, decaying
to 126–171 as post-shock tranches roll in and pre-shock cohorts expire; calm control flat at
5–11 bps throughout (also confirming the step mechanics leak nothing by themselves). The rolling
book takes a transient ~+85 bps spread bump, not a persistent regime shift.

**Convention independence holds off the constant-rate path:** the SpotCompound shock-down clone
prints spread schedules bit-identical to Cumulative (realized round-trips within 3 bps).

## Part 13 — Liquidation books (2026-08-05): keeper latency IS the residual tax

The `DbgHonestLpRoundTrip` LIQUIDATION-BOOK battery reruns the Part 12 shock books with a
permissionless keeper of configurable latency sweeping `liquidateSwap` (E507 = skip), plus a
snapshot-and-revert count of the currently-liquidatable population at each probe. Liquidation is
accrued-based, so the projection-cap-bound members that drive the bracket tax become liquidatable
days later — the two populations are nearly the same set, offset by the time it takes accrued
losses to catch the projection. All 2×, dispersed.

**Shock down 5% → 2.5% (buyer-side binding):**

| totalSpread (bps) | day 48 | 55 | 65 | 75 | 85 |
|---|---|---|---|---|---|
| no keeper (liquidatables linger, 3→8 open) | 69 | 75 | 88 | 103 | 115 |
| keeper every 10 days | 0 | 0 | 2 | 2 | 0 |
| keeper daily | 0 | 0 | 0 | 0 | 0 |

With a prompt keeper the book nets EXACTLY (spread 0, `capBinds` false for the whole post-shock
life, dispersed ≡ calm control, realized round-trips negative — pure carry). Even 10-day latency
holds it at ≤2 bps: a member's fair-bound-but-not-yet-liquidatable transit window is only days
wide on the buyer side, so the bracket population barely exists when sweeps are regular.

**Shock up 5% → 8% (pool-side binding, the Part 12 adverse direction):** no keeper
78/174/199/276/294; keeper daily 0/0/13/48/42. ~85% reclaimed; the 13–48 bps residual is the
pool-side transit window, which is wider than the buyer side's (pool backing is thicker relative
to the post-shock loss rate, so members linger fair-bound before accrued losses catch up).

**Reading:** the post-onset both-fail residual measured everywhere above (110–230 static,
~181 differential in the up-shock path) is not an intrinsic cost of the bracket math — it is
almost entirely attributable to liquidatable or near-liquidatable members still sitting in the
book. A prompt keeper (the bounty is buyer-prefunded and LP-neutral) is worth more honest-LP
bps than any remaining contract-side lever, confirming the operational-lever hypothesis with
numbers: worst measured book 294 → ≤48, buyer-side books → 0.

## Part 14 — Entry-time × entry-index corner (2026-10-27): solvent buckets that bracket without an adverse move

**Mechanism.** `SwapFormulas._dualPnlRanges` enumerates entry time and entry index as independent
box axes, so the bracket includes corners that pair one member's entry time with another member's
entry index. No swap holds such a pair. At that corner one leg accrues over a span the other leg
does not, overstating the member's accrued P&L by about the reference index growth between the
two entries, less the fixed accrual over the same gap. Once that exceeds the member's collateral
or backing (about `swapRate × swapTerm / leverage`), the buyer cap appears to bind. The bucket then
brackets, `anyBucketCapBinds` returns true and the vault adapter's permissionless `forceDeallocate`
refuses with E421, while no member is liquidatable. The Chebyshev mass cap cannot help: it clamps
only rate and fee, and two equal members put half the notional at each extreme.

**Trigger.** The reference index grows by more than about `swapRate × swapTerm / leverage` between
two same-band entries in one bucket window.

- **Flat rates:** entries more than `swapTerm / leverage` apart. Only markets with
  `bucketInterval > swapTerm / leverage` allow that. At the E729 floor interval (`swapTerm / 6`,
  which all 30/60/90d production markets use) it means leverage above 6. The production 1d markets
  (8x, 6h windows, 3h onset) meet it on ordinary flow; the 30/60/90d markets (2x or less) do not.
  Audit reproduction on 1d/8x/6h: two equal 50B-notional BUY_FIXED swaps in one band, 3.5h apart,
  with 10M of LP collateral at 17% utilization. Burn price 0.8288 against a fair price of 1.0031,
  mint price 1.1747. The same swaps 2.5h apart net.
- **A rate spike inside one window:** reaches every tenor. Audit reproduction on 30d/2x/5d: a 2-day
  reference spike from 4.5% to 35% between two equal same-band swaps takes a 1M LP's exit from
  925.3k (fair) to 833.6k (−9.9%); a 25% spike does not trigger it. On 90d/1.75x/15d a 6-day spike
  to 40% gives −9.6%.

**Scope and duration.** Only buckets whose same-band entries span the index growth are affected;
buckets entered wholly before or wholly after a spike are not. Entry points never change, so the
bracket does not clear when rates revert. It clears when the members at one end of the spread leave
(maturity, early exit, liquidation) and the box re-certifies, up to one swap term. The figures above
are single-bucket books; on a full book the pool-level discount scales with the affected buckets'
share of the locked backing.

**Guidance.**

- LP exits should carry `minCollateralOut` / `maxSharesToRedeem` set against the fair mark
  (`getPoolSharePrice`). A limit derived from the burn quote already includes the discount and will
  not revert.
- Vault curators: on markets with `bucketInterval > swapTerm / leverage` (the 1d/8x markets) the
  state recurs on ordinary flow and keeps the adapter's `forceDeallocate` closed (E421); see
  `docs/vault-adapter-integration.md`.
- Market creators should keep `bucketInterval ≤ swapTerm / leverage` (leverage ≤ 6 at the default
  `swapTerm / 6` interval) unless the bracket is accepted.

**Not fixed.** Closing it needs a joint time/index bound, for example splitting a bucket's time
range on the monotone index history so each half's box only pairs nearby times and indices.
Extending the mass cap to the time and index axes does not help (equal members).
