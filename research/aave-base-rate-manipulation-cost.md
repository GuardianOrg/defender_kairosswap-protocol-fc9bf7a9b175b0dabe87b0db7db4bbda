# Cost of Manipulation — `IndexBaseRateV1` (Aave)

> Sibling to [`morpho-base-rate-manipulation-cost.md`](./morpho-base-rate-manipulation-cost.md), shorter because the Aave model is simpler — but the **conclusion is sharper and more urgent**: the planned 30/60/90d Aave markets are the *most exposed* configuration in either analysis, and they need the risk-premium ratchet (and/or pool-sizing) **at launch**, not as a follow-up. The Morpho doc carries the shared mechanics (collateral capital, LP-payout liquidity gate, profitability framing, pool-sizing); this doc covers what's different for Aave and re-derives the numbers that change.
>
> **Launch config:** 30 / 60 / 90d markets on Aave V3 USDC. **IRM:** `base = 0`, `slope1 = 4%`, `slope2 = 10%`, optimal utilization `u* = 90%`.

## 1. The model — and why it's both simpler and more fragile

The Aave base rate is [`IndexBaseRateV1`](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/IndexBaseRateV1.sol) over [`CumulativeIndexBorrowAave`](../packages/hardhat/contracts/oracles/cumulativeIndex/CumulativeIndexBorrowAave.sol) (Aave V3 USDC variable borrow index). It is a **pure trailing realized rate**:

```
r           = ln(liveIdx / historicalIdx) · YEAR / twarWindowSec      (continuously-compounded)
baseRate(T) = (exp(r · T / YEAR) − 1) · YEAR / T                       (APY per tenor)
```

That's the whole model. Vs `MorphoBaseRateV1` it drops everything that protected the Morpho long end:

| | Morpho | Aave (`IndexBaseRateV1`) |
|---|---|---|
| Inputs | `spotIdx` **blended with** `apyAtTarget` via `w(T)` | `spotIdx` only (the realized TWAR) |
| `rateAtTarget` / adaptive curve | yes → a second (slow-drift) vector | **none** → single vector |
| `w(T)` mean-reversion de-weighting | yes → long tenors protected | **none** → full pass-through to all tenors |
| Defensive clamp `[apy/4, apy·4]` | yes | **none** (only an Aave-R0 floor, which clamps *up*) |
| TWAR window | 24h | **12h** (~2× cheaper to inflate) |
| Launch swap terms | 30 / 60 / 90d | **30 / 60 / 90d** |

Consequences:

- **One attack vector.** No `rateAtTarget` to drag → no slow-drift or combined attack. The only lever is the `spotIdx` push: pin Aave utilization high to inflate the trailing realized borrow rate over the 12h window. Manipulation resistance is identical to Morpho (flash loans / same-block churn don't move the accrued index; only sustained borrowing does).
- **Full pass-through to every tenor.** `baseRate(T) ≈ r` for the relevant ranges — the `(e^{rT/Y}−1)·Y/T` term is only a small convexity bump (a few % at 90d), so `Δ baseRate(T) ≈ Δr` at *every* tenor with **no `w(T)` shrinkage and no clamp.** Where Morpho de-weights the manipulable signal at long tenors, Aave passes it through at full strength — and the launch terms *are* the long tenors.

## 2. Attack & cost (single vector)

Same mechanics as Morpho §2: borrow up to the Aave free liquidity `L = availableLiquidity`, pin utilization at ~100%, hold for the **full 12h window** to inflate the trailing rate (`t_attack = 12h = 0.5 day`).

With the live IRM curve, the spike is **self-bounded by `slope2`**:

```
rate at optimal util (anchor) = base + slope1            = 4%
rate at 100% util             = base + slope1 + slope2   = 14%
max achievable spike  Δr      = slope2                   = 10pp
```

So a full pin can lift the trailing rate from ~4% to ~14% — `Δr ≤ 10pp`, and it cannot go higher (utilization caps at 100%). That flat `slope2` is the *one* natural mitigant: max damage is +10pp on baseRate, vs an uncapped curve.

Carry cost (static, full 12h pin to ~100% util, `r_spike = 14%`, `y_alt = 5%` → `r_pay = 9%`):

```
Cost ≈ L · r_pay · t_attack / YEAR = L · 0.09 · (0.5 / 365) ≈ L · 0.012%
```

| Aave free liquidity `L` | Static carry | Elastic (~2×) | Collateral req. (≈ `L / 0.73`) |
|---|---|---|---|
| $100M | ~$12K | ~$26K | ~$137M |
| $1B | ~$123K | ~$261K | ~$1.37B |

The carry is **tiny** — cheaper than Morpho's `spotIdx` attack ($41K/$100M at 24h) because of the 12h window *and* the low ~14% pinned rate. Collateral capital is the same gate as Morpho §1.5 (cbBTC at 73% max LTV → ~1.37·`L`, scales with `L`, sits in a volatile asset for the window).

## 3. Base-rate impact

No `w(T)`, no clamp → the spike passes straight through:

```
Δ baseRate(T) ≈ Δr ≈ 10pp   for all T   (no de-weighting, no ceiling)
```

A full 12h pin moves **every tenor's baseRate by ~+10pp** (4% → ~14%). Contrast Morpho, where a +15pp `spotIdx` push moved 30d by only +3.59pp and 90d by +1.22pp after `w(T)`. Per unit of realized-rate manipulation the Aave model is far more exposed; the spike is bounded (10pp) but that bound applies *equally to 90d*, where Morpho would have absorbed all but ~1.2pp.

## 4. Profitability — the launch terms are the danger

Reusing Morpho §7 (`BUY_FLOATING` locks the inflated fixed rate; profit = `N · Δ baseRate · T/YEAR`; break-even `N*/L = (r_pay · t_attack)/(Δ baseRate · T)`), and substituting Aave's `Δ baseRate ≈ Δr` with `r_pay/Δr ≈ 9/10 = 0.9`, the break-even collapses to:

```
N* / L ≈ 0.9 · (t_attack / T) = 0.9 · (12h / swapTerm)
```

| Aave launch market | `Δ baseRate` (full pin) | upside per $1 `N` | **`N*/L`** | vs Morpho same tenor (0.14) |
|---|---|---|---|---|
| **30-day** | +10pp | 0.82% | **≈ 0.015** | **~9× cheaper to attack** |
| **60-day** | +10pp | 1.64% | **≈ 0.0075** | **~19× cheaper** |
| **90-day** | +10pp | 2.47% | **≈ 0.005** | **~28× cheaper** |

**This is the most exposed configuration in either analysis.** An attacker needs swap notional of only **~1.5% / 0.75% / 0.5%** of the Aave free liquidity to break even — and Aave V3 USDC liquidity is large, so that's a *low* relative bar. Three compounding reasons, all absent in Morpho:

1. **No `w(T)`** — the full 10pp hits every tenor (Morpho's 30d only saw 24% of the shift).
2. **12h window** — half the carry of Morpho's 24h.
3. **Long terms** — the 30/60/90d swap gives the full time-mismatch lever (a 12h manipulation buys a 30–90d annuity), the same lever that made Morpho cheap, here with none of Morpho's offsetting protections.

For contrast, a hypothetical **1-day** Aave market would have `N*/L ≈ 0.5` (the short term erases the lever) — but that is **not** the launch config, so it doesn't help.

Everything else from Morpho §7 carries over: the LP-pool payout gate (`min Kairos pool collateral = manip cost`), `max profit ≈ pool − cost`, and Aave collateral (~1.37·`L` at 73% LTV) as the entry barrier. ROC scales with the bet size `N` just as in Morpho — and because per-notional upside here is ~3× Morpho's (full pass-through) while `N*` is ~9–28× lower, the Aave launch markets are *materially more attractive to attack per dollar of manipulation*.

## 5. Defense — same ratchet, one component, simpler anchor, deploy at launch

The §9 ratchet applies directly and is simpler here (one vector, no tenor split):

```
riskPremium(T) = clamp( κ · (r_trailing − R_anchor)⁺, floor, cap )
   κ        ≈ 1.25
   R_anchor = base + slope1 = 4%        (Aave's rate at optimal utilization)
   cap      = slope2 = 10pp             (the max a full pin can add — Aave's own ceiling)
```

- **No `w(T)` factor.** The shift passes through at full strength, so the premium is *not* tenor-de-weighted — apply the same gap-derived premium to every tenor (if anything, scale slightly *up* for longer tenors for the convexity bump). This is the inverse of Morpho, where the premium shrank with tenor.
- **Anchor = `base + slope1`** (rate at optimal util), readable from the reserve's interest-rate-strategy contract — the direct analog of Morpho's `apyAtTarget`. Normal conditions sit near optimal, so `r_trailing ≈ 4%` → premium ≈ 0 (no honest-user overcharge). A full pin drives `r_trailing → 14%` → gap → 10pp → cap.
- **Cap = `slope2`** (10pp). Because the spike is bounded by `slope2`, a premium capped at `slope2` *fully* neutralizes the worst single-pin attack (edge = `Δr − premium → 0`). Clean and complete for this vector.
- **No second component** — there is no `rateAtTarget` drift, so all of Morpho §9.4 is unnecessary.
- **Lambda spec** = Morpho §9.1 minus the `w(T)` factor: compute `r_trailing` from the Aave index over 12h, read `base + slope1` from the IRM strategy, take the gap, write the capped premium; same staleness fail-safe. The launch markets already wire `fixedRiskPremiumOracle` / `floatingRiskPremiumOracle`, so the hook exists.
- **Pool-sizing** (Morpho §7.8 / §8 item 5) applies identically, with the (lower) Aave manip-cost threshold — but given the low `N*/L`, the premium should be the primary defense and pool-sizing the backstop.

**Because the launch terms are long, this premium is required at launch — the markets are not self-protected by a short term the way a 1-day market would be.**

## 6. Does the current production premium prevent this? Not yet — the coverage gap and the fix

The live Aave premium is the **Victory model** ([`packages/lambdas/pricing_oracle_victory/`](../packages/lambdas/pricing_oracle_victory/)): an actuarial, utilization-bucketed premium, *not* a static spread or vol model. It reads 12h-averaged utilization `u_incept`, maps it to a normalized distance-to-kink `x_norm = (u − u_kink)/(1 − u_kink)`, looks up pre-calibrated p05/p95 forward-rate-path quantiles for that `(bucket, tenor)`, scales them by the live IRM slopes (`s_above = slope2/(1−u_kink)`, `s_below = slope1/u_kink`), and emits a two-sided premium. The downside (`lo`) premium widens the fixed-receiver (BUY_FLOATING) bid — directionally the right defense, and it *does* react to utilization.

**But it under-covers a deliberate pin, because the extreme bucket is uncalibrated.** A full 100%-util pin maps to `x_norm = 1.0` → the `>+50` bucket, which has **`n = 0` samples at every tenor** (USDC never pins to 100% organically, so there is no history to calibrate). With no anchor there, the lookup clamps to the highest *populated* bucket — `[+20,+50)`, which averages only **~92.5% utilization** (`n = 201`, `mu_above_p05 ≈ −0.025`). So for *any* utilization above ~92.5% the Victory `lo` premium **saturates at ~2.7pp** (the `[+20,+50)` quantile scaled by the live `s_above = slope2/(1−u_kink) = 1.0`) and stops responding, while `baseRate` keeps climbing with the real rate toward 14%.

Net: at a full pin the premium covers `~2.7pp` of the `~10pp` edge — about a quarter. A BUY_FLOATING buyer locks `14% − 2.7% = 11.3%`, pays ~4% floating on reversion → **~7pp net, paid out of the LP pool.** Because it's keyed on utilization *level* (intent-agnostic), the same gap opens during *organic* high-util episodes, not just deliberate attacks — every sustained high-util period is a standing reversion-harvest window for fixed-receivers at LP expense.

### 6.1 The fix — a realized-gap floor on the `lo` side

Take the larger of the actuarial premium and a gap term sized to the *actual* manipulation, capped at `slope2`:

```
lo_premium = max(
    victory_lo,                                       # existing model, unchanged
    min( (r_trailing − (base + slope1))⁺ , slope2 )   # realized-gap floor, capped at slope2
)
```

- **`r_trailing`** = the 12h trailing realized borrow rate — the *same* quantity that drives `baseRate` (compute from the Aave variable-debt index, as the oracle does).
- **`base + slope1`** = rate at optimal utilization = the anchor (**4%** today).
- **`slope2`** = cap (**10pp**) — the most a full pin can ever add.

Every input is already read by the Lambda. It is purely additive (a `max`): the Victory model keeps pricing organic volatility, and the floor guarantees the manipulation coverage the calibration cannot provide.

### 6.2 Worked example — final `lo` premium by utilization (30d tenor)

`base = 0`, `slope1 = 4%`, `slope2 = 10%`, `u_kink = 90%`. All values are the downside (`lo`) premium — the haircut on the fixed rate a BUY_FLOATING buyer locks:

| Utilization | Aave rate (= `baseRate`) | Victory `lo` (today) | Gap floor (new) | **FINAL `lo` (with fix)** | Buyer edge if rate reverts to 4% |
|---|---|---|---|---|---|
| 50% | 2.22% | 0.66% | 0.00% | **0.66%** | n/a (low-util) |
| 80% | 3.56% | 0.62% | 0.00% | **0.62%** | n/a |
| 90% (kink) | 4.00% | 0.59% | 0.00% | **0.59%** | ~0 |
| 92% | 6.00% | 2.69% | 2.00% | **2.69%** | −0.69pp (Victory over-covers) |
| 95% | 9.00% | 2.69% | 5.00% | **5.00%** | **0** |
| 97% | 11.00% | 2.69% | 7.00% | **7.00%** | **0** |
| 99% | 13.00% | 2.69% | 9.00% | **9.00%** | **0** |
| **100%** | **14.00%** | **2.69%** | **10.00%** | **10.00%** | **0** |

Behavior:

- **Below ~93% util the fix is inert** — Victory is already higher, so `max(·)` returns Victory unchanged. Honest/normal conditions see no new charge (crossover at ~92.7% util, where the gap reaches Victory's frozen 2.69%).
- **Above ~93% the floor takes over**, ramping with the real rate to the full **10pp at 100%** (capped at `slope2`), where Victory alone stays stuck at 2.69%.
- **The buyer's reversion edge collapses to ~0** — the floor pins the locked fixed rate at the 4% anchor (`14% − 10% = 4%`), vs the ~7pp left open today.
- The floor is **tenor-independent** (it's a rate gap; the Victory `lo` is similar across tenors), so the FINAL column is ~the same for 60d/90d — the cash impact still scales by `T/YEAR`.
- It **only ever raises** the premium (`max`), so it cannot reduce protection the Victory model already provides — and it needs the staleness fail-safe (§5 / Morpho §9.6): a stale premium must fall back on-chain to the `slope2` cap so a dead Lambda can't reopen the hole.

## 7. Summary — Aave vs Morpho

| | Morpho `MorphoBaseRateV1` | Aave `IndexBaseRateV1` (launch) |
|---|---|---|
| Attack vectors | 2 (spotIdx + rateAtTarget) | **1 (trailing rate)** |
| Long-tenor protection | `w(T)` de-weighting + clamp | **none** |
| Window | 24h | 12h (~2× cheaper to inflate) |
| Max single-pin `Δ baseRate` | ~3.6pp (30d) after `w(T)` | **~10pp at every tenor** (= slope2) |
| Carry cost (static, $100M) | ~$41K | **~$12K** |
| Swap terms | 30/60/90d | 30/60/90d |
| Break-even `N*/L` (30d) | 0.14 | **~0.015 (~9× cheaper)** |
| Break-even `N*/L` (90d) | 0.14 | **~0.005 (~28× cheaper)** |
| Defense | 2-component ratchet + pool-sizing | **1-component ratchet** (anchor `base+slope1`, cap `slope2`) + pool-sizing |

**Bottom line:** the Aave model is simpler to reason about and to defend (one vector, anchor = `base+slope1`, cap = `slope2`), and the flat `slope2 = 10%` bounds the worst single-pin shift to +10pp. But with **no `w(T)`, no clamp, a 12h window, and 30/60/90d launch terms**, the planned markets are **~9–28× cheaper to attack than the Morpho equivalents** — the most exposed setup in either doc. The production **Victory premium (§6) reacts in the right direction but under-covers a full pin (~2.7 of ~10pp)** because its extreme-utilization bucket is uncalibrated (`n = 0`), leaving ~7pp to BUY_FLOATING buyers at LP expense. **The concrete change to ship with the launch markets is the §6.1 realized-gap floor** (`lo_premium = max(victory, min((r_trailing − (base+slope1))⁺, slope2))`), which closes the gap, stays inert in normal conditions, and needs only the staleness fail-safe on-chain — with pool-sizing as the backstop.
