# Aave USDC Borrow — 1-Day Test Market — Parameter Proposal

> Proposes the `createMarket` parameter set for a **1-day swapTerm** Aave V3 USDC variable-borrow pair (BUY_FIXED + BUY_FLOATING) on Ethereum mainnet, USDC swap token. Unlike the [30/60/90d launch markets](aave_launch_markets.md), this market's goal is **protocol familiarization**: let users exercise every flow (open, settle, early exit, liquidation, LP supply/withdraw) with small dollar amounts, at the lowest possible fee load, without opening a pool-drain vector. Capital efficiency and LP yield are non-goals.
>
> **Data note (Aug 2026).** All empirical numbers come from the Aave V3 USDC mainnet variable-borrow index, hourly, **Jan 27 2023 – Aug 28 2026**: the committed calibration panel (`research/aave/v1/cache/aave_v3_usdc_mainnet_variable_borrow_index.csv` on `baseRate_model`, through May 8 2026) extended to the present by archive-RPC sampling of `getReserveNormalizedVariableDebt` at ~2h cadence. Live state at writing: 12h-TWAR base rate **3.96%**, Aave free liquidity **≈ $196M**, IRM `base=0, slope1=4%, slope2=10%, u*=90%`.

## 1. Scope

| | |
|---|---|
| **Reference rate** | Aave V3 USDC variable-borrow cumulative index (Ethereum mainnet) |
| **Swap token** | USDC (Ethereum mainnet) |
| **Markets** | 1 pair (BUY_FIXED + BUY_FLOATING) at 1d → 2 sub-markets |
| **Purpose** | Test/familiarization market; fees minimized; pool deliberately small |

## 2. Per-Market Parameters (both sides)

| Parameter | Value | Note |
|---|---|---|
| `swapTerm` | 86,400 (1d) | |
| `bucketInterval` | 14,400 (4h) | E729 floor = `swapTerm / 6` — finest legal |
| `numBuckets` | 8 | E705 minimum (7) + 1 settlement-lag slot |
| `leverageMultiplier` | `8e18` (8x) | §5 — sized from the 1-day Δ distribution |
| `utilFeeSlopeWad` | `0` | §4 drag law; evaluated and rejected as a safeguard in §7 |
| `kinkUtilization` | `0.85e18` (85%) | wall kept: withdrawal cushion + pin deterrent |
| `maxKinkFeeWad` | `0.20e18` (20%) | |
| `earlyExitAllowed` / `earlyExitFee` | `true` / `2.5e17` (25%) | flow coverage; economics immaterial at 1d |
| `liquidationIncentive` | `2e16` (2%) | protocol-standard; keeper does the volume anyway |
| `lpWhitelistEnabled` | `false` | §7 — permissionless, with the pool-TVL ceiling monitored |
| `minCollateral` | `5e6` (5 USDC) | same spam floor as launch markets |
| `rateConvention` | `Cumulative (0)` | same `CumulativeIndexBorrowAave` reference oracle |
| risk premium (oracle-side) | **signal-keyed per side, 10bp anchor** (5bp floor / spike ratchet) | §6 — not a `createMarket` param, but the binding design choice |

## 3. How much does the rate actually move in a day? (the market-viability question)

**Method.** For every hour `t` in the panel: `base(t)` = annualized index growth over `[t−12h, t]` (what `IndexBaseRateV1` quotes with its 12h TWAR window; the 1d tenor bump is sub-bp), `realized(t)` = annualized growth over `[t, t+24h]` (what Cumulative-convention settlement pays), `Δ(t) = realized − base`. Log-annualized; differs from the contracts' simple annualization by <1bp at these rate levels.

**Distribution of Δ (bp):**

| Window | n (hrs) | p50 \|Δ\| | p90 | p95 | p99 | p99.9 | max | share ≤25bp | ≤100bp | ≤200bp |
|---|---|---|---|---|---|---|---|---|---|---|
| Full history (2023–) | 29,822 | 10.0 | 191 | 314 | 639 | 1,301 | 2,114 | 67% | 83% | 91% |
| Last 12 months | 7,357 | 5.6 | 35 | 65 | 180 | 825 | 999 | 83% | 97% | 99% |
| Last 6 months | 2,947 | 14.6 | 56 | 98 | 370 | 956 | 999 | 68% | 95% | 98% |
| Last 90 days | 1,064 | 23.7 | 39 | 57 | 301 | 426 | 462 | 57% | 98% | 99% |

**Answer to "is base vs realized always within 1%?" — no, but almost.** Over the last 12 months, 97.2% of entry-hours realized within ±1pp of the quoted base, and 83% within ±25bp. The median day moves the 24h TWAR only **~6bp** off a 12h-TWAR entry quote (12-month basis). At 1x this market would indeed be dull. Three structural exceptions:

1. **The current regime is livelier than the 12-month average.** The rate has been sitting *at* the IRM kink (~4.0%), where marginal utilization moves price on `slope2` (100bp of rate per 1% utilization above the kink) instead of `slope1/u*` (~4.4bp per 1%). Median daily |Δ| over the last 90 days is **~24bp** — 4× the 12-month median. **This regime is scheduled to shift**: the Aug 2026 Risk-Steward adjustments (slope1 +25bp staged; Uopt temporarily 90%→92%) push utilization *below* the kink at execution — expect chop to collapse toward the calm column until utilization re-climbs, then resume on a steeper wall (`slope2/(1−u*)` = 125bp per 1% util at the 92% kink). The USDe-migration window the Uopt buffer absorbs is itself an elevated up-move period (proposal anticipates excursions above Uopt).
2. **Tails are episode-shaped, not Gaussian.** ~1% of entry-hours see |Δ| > 1.8pp (12mo) — these cluster into a handful of utilization spike/crash episodes per year, not evenly-spread bad days.
3. **The extremes are bounded by the IRM.** The worst up-moves saturate at `slope2`: +10pp (base ~3.5–3.8% → realized ~13.5–14.0%, e.g. 2023-11-13, **2026-04-19**). The worst down-moves are larger (−9 to −21pp) but only from *elevated* entry bases — they are spike-peak entries reverting (2023-07-31: base 31.4% → realized 10.3%). At today's ~4% base the reachable down-move is small (rate floor is 0 ⇒ Δ ≥ −base); the reachable up-move is +10pp.

## 4. The 1-day fee-drag law (why this market must be near-free)

All swap-rate fees (`riskPremium`, `utilFee`, and the upfront protocol fee — each quoted as APY on notional) accrue over the term, while buyer collateral is `(base + fees) × T / M` of notional. At `T = 1d` the fees consume, **per day, even when rates don't move at all**:

```
drag = M × fees / (base + fees)      … fraction of buyer collateral, per term
```

At the live 3.96% base:

| fees (rp + utilFee + protocol) | 4x | 8x | 12x |
|---|---|---|---|
| 5bp | 5% | 10% | 15% |
| **10bp** | 10% | **20%** | 30% |
| 25bp | 24% | 48% | 71% |
| 59bp (live Victory `lo` quote at kink) | 56% | **104% — liquidated at Δ=0** | 158% |

Two consequences:

- **The production Victory premiums (~0.6–2.7pp) are structurally incompatible with a levered 1-day market.** Any `rp > base/(M−1)` (≈57bp at 8x) liquidates the buyer on an unchanged rate. This is not a calibration detail — it's the reason this market needs its own premium posture (§6).
- **The fee hurdle is also the buyer's break-even move.** A buyer profits only when the rate moves ≥ `fees` in their favor. With median daily |Δ| ~6–24bp, fees must sit well under ~15bp for the median day to be winnable at all. Hence `utilFeeSlopeWad = 0`, protocol fee set to 0 for this market, and the 10bp premium anchor (§6.1).

## 5. `leverageMultiplier` — 8x

Menu at the recommended `rp = 10bp` (the §6.1 calm-state anchor; per-entry base, fee = 0, last-12-months panel; buyer/pool liquidation = % of entry-hours whose 1d term breaches; P&L rows at rp = 0):

| | 4x | **8x** | 12x |
|---|---|---|---|
| Buyer cushion (Δ to liquidation, at 4% base) | ±91bp | **±41bp** | ±24bp |
| Pool cushion (Δ to pool-side liq) | ±110bp | **±60bp** | ±43bp |
| Fee drag per term @10bp | 10% | **20%** | 30% |
| Buyer liq. freq (per side) | 0.5–0.7% | **2.8–3.1%** | ~7% |
| Pool-side breach freq (per side) | 0.3–0.7% | **~2.0%** | 2.7–3.3% |
| Days with \|P&L\| ≥ 25% of collateral | 14% | **29%** | 37% |
| Days with \|P&L\| ≥ 100% (total win / liquidation) | 1.1% | **4.9%** | 8.3% |

- **8x makes the market playable in the current regime**: the last-90-days median move (~24bp) swings ~half the buyer's collateral in a day; roughly 1 in 3 days moves P&L ≥ 25%; liquidations occur often enough (~3%/side/day, i.e. every ~2 weeks per continuously-open position) that testers will actually see the liquidation flow work — with $5-ish stakes.
- **12x adds little play value for double the drag and pool-breach rate**: the extra excitement comes almost entirely from fee-drag noise, and the buyer cushion (24bp) sinks below the current-regime median daily move — liquidation stops being an event and becomes the default outcome.
- **Protocol max is 12x** (`Utils.MAX_LEVERAGE`); 8x passes E713.
- **Pool-side breaches are NOT tail events here** (~2%/side of entry-hours over 12 months, clustered into a few episodes/year). This is a deliberate departure from the launch-market standard ("pool-side unreachable") and is acceptable **only because the pool is capped small** (§7) — the worst case is bounded by test-pool TVL, not by the parameter set.

### Expected buyer experience — daily ROC distribution at 8x / 10bp

Every entry-hour of the panel replayed through the settlement math (fee drag included; losses floor at **−100%** via buyer liquidation, gains cap at **+~98%** of collateral where pool-side backing exhausts — `base/(base+rp)`). Both sides shown as a range:

| Regime | p25 | median | p75 | p90 | p95 | win rate | liquidated (−100%) | capped win (+~98%) |
|---|---|---|---|---|---|---|---|---|
| Current (last 90d, at-kink chop) | −59 to −66% | −13 to −25% | +24 to +27% | +38 to +40% | +46 to +53% | ~45% | ~3.5% | ~2% |
| Trailing 12mo (mostly calm) | −27% | −17 to −19% | −6 to −9% | +19 to +24% | +37 to +47% | ~18% | ~3% | ~2% |

*(Table assumes a flat 10bp quote; under the §6.1 signal-keyed premium the honest win rates compress to ~31% / ~14% (§6.2) — the flat-quote win rate includes the harvestable edge §6.3 documents.)*

**By side / market direction.** Realized-above-quote and realized-below-quote hours are nearly balanced (53% rose in the 90d window, 46% over 12mo), so the two sides' win rates track within a few points — direction is not hiding a skew:

| Win rate per side | BUY_FIXED (wins when rates rise) | BUY_FLOATING (wins when rates fall) |
|---|---|---|
| Flat 10bp quote — 90d / 12mo | 47% / 17% | 44% / 19% |
| §6.1 signal-keyed quote — 90d / 12mo | 31% / 13% | 31% / 15% |

The conditioning variable that *does* separate outcomes is the entry signal state (distance of the quote from its trailing mean, and spot-vs-quote gap), which is exactly what the §6.1 premium prices; conditional on the signals, side choice is near-symmetric.

Read: on a typical current-regime day a buyer lands in **−60%…+30%**, centered near the −20%-ish premium drag if the rate does nothing; a correct directional call normally pays **+20–55%**; episode days resolve to the ±~100% bounds. Expected value is mildly negative by construction (the drag funds LPs) — the market sells a realistic protocol tour, not a +EV game. Win rates are regime-sensitive: at-kink chop pays a right call ~every other day; in the calm 12-month average only ~18% of days clear even a 10bp hurdle in a given direction.

## 6. Risk premium — signal-keyed per-side quotes around a 10bp anchor

> Superseded designs are kept in §6.3 for the audit trail. The shipped model is §6.1.

### 6.1 The model

Per-side quotes, refreshed ~hourly, from three inputs the Lambda already reads (`base12h` = the quoted 12h-TWAR base, `mean72h` = its trailing 72h mean, `spot2h` = 2h TWAR):

```
sigRev = base12h − mean72h          (mean-reversion signal; >0 favors BUY_FLOATING)
sigMom = spot2h − base12h           (quote-lag momentum signal; >0 favors BUY_FIXED)

rp_up (BUY_FIXED)    = clamp( 10bp − κ_rev·sigRev + κ_mom·sigMom , floor_min, ratchet )
rp_lo (BUY_FLOATING) = clamp( 10bp + κ_rev·sigRev − κ_mom·sigMom , floor_min, ratchet )
```

- **Anchor 10bp** — the calm-state price (both signals ≈ 0 → both sides quote ~10bp; drag ≈ 20%/day at 8x, §4).
- **κ_rev = 0.5** (backtest-calibrated); **κ_mom ~0.25–0.5, calibrate before launch** (at 0.5 both attack bots die at −15 to −42%/trade, but the momentum term's noise over-taxes honest BUY_FLOATING in chop — tune down).
- **floor_min = 5bp** — model-risk margin against unmodeled signals; a side's quote falls toward it only when *both* signals mark that side disfavored. **Raised to ≥ the scheduled step size on both sides during Risk-Steward execution windows (§6.4).**
- **Ratchet (spike-state cap):** `rp_lo` additionally floored by the [realized-gap floor](../research/aave-base-rate-manipulation-cost.md): `min((r_trailing − (base+slope1))⁺, slope2)`, anchor read live from the IRM strategy contract. At 8x any quote above ~57bp makes new entries instantly-liquidatable — intended: during a live spike the premium is an entry circuit-breaker on the reversion-harvest side; calm-state users never see it. Optional up-side analog keyed to utilization *change/excess* (not level — §7).

### 6.2 What it costs honest users, what it buys

Closing the timing exploits compresses honest win rates from 45%→~31% (chop regime) and 18%→~14% (12mo) vs a flat 10bp quote — unavoidable by conservation: the flat-quote win rate was itself partly the LP-funded timing edge, collected by lucky random entrants. In exchange, both measured attack strategies go negative (reversion timer +20% → ≤−4%/trade; momentum sniper +15% → ≤−15%/trade at κ_mom=0.5). Roughly half of honest entries still pay ≤ the 10bp anchor. All knobs are oracle-side and live-tunable — monitor grinder PnL and adjust κ.

### 6.3 Rejected alternatives (evidence)

- **Flat 10bp (original proposal): systematically minable.** Fading the quote vs its 72h mean backtests at **+20% ROC/trade, ~88% win, ~90% of hours tradeable** in the chop regime (overlapping 24h horizons ⇒ ~30 independent days — noisy but decisively positive); a 12h-quote-lag momentum variant clears +15–19%/trade at ~70% win across the full year. Pool-bounded, but grinds the seed TVL in days-to-weeks.
- **Flat 25–50bp: kills the bots and the market.** 48–100%/day drag at 8x (§4); the median honest day becomes a coin-flip-sized loss.
- **Shorter base-oracle TWAR window: makes it worse** (+32%/trade, 93% win at 2h) — the harvest is the rate's own daily mean reversion, not oracle lag; smoothing is a partial defense. **Keep the 12h window.**
- **Unconditional zero premium on the reversion-disfavored side:** best honest UX measured (12mo win rates 26%/35%), but feeds the momentum sniper +6 to +7.5%/trade (its entries sit precisely on that side), makes scheduled steward steps free directional entries, and has LPs writing trend-day insurance for free (that side wins 9–19% of hours at avg +26–42% ROC with zero premium income). The §6.1 netting keeps most of the honest upside without these holes; κ_mom sets the exact point on that trade-off.

### 6.4 Scheduled-jump rule (Aug 2026 Risk-Steward window)

The [stablecoin IRM adjustments](https://governance.aave.com/t/risk-stewards-august-2026-stablecoin-interest-rate-adjustments/25519) stage slope1 +25bp for Core USDC in ~10bp steps at announced times — each a *predictable* spot-rate jump worth `8×(step − rp)/(base+rp)` to a sniper. The 10bp anchor exactly neutralizes 10bp steps; during execution windows raise `floor_min` to ≥ the step size on both sides, and widen or pause if steps stack (e.g. the Uopt revert landing with a slope1 step).

### 6.5 Implementation (verified against the code)

Lives in the existing Victory Lambda, not a new system. `postRiskPremiums` has no activation delay (the "timelock" is signed-post + cadence + per-post delta bounds; zero premiums are explicitly legal), and the adapter already has the quorum RPC layer, an hourly archive block-walk, the live IRM read, and an on-chain `getRateByTenor` read to source `base12h`. New work: a pure model module + extending the block-walk to the borrow index (~200–400 lines), Lambda schedule 12h → hourly, and — because cadence/delta bounds are per-oracle-instance and shared across the full tenor vector — a **dedicated `RiskRateOracle` + 1d sided wrappers for this market** (deploy-script work; cadence ≤ 1h, delta bound ≥ slope2), keeping the production 30/60/90d oracle's protections untouched. **Fallback if none of this ships: a flat ~25bp floor and accept the drag** — re-derive §4/§5 numbers in that case.

## 7. Why the pool can't be drained — and the pool-size ceiling that makes it true

The [manipulation analysis](../research/aave-base-rate-manipulation-cost.md) that makes the 30/60/90d markets urgent works **for** us at 1d:

- **The time-mismatch lever is gone.** The launch-market attack buys a 30–90d annuity with a 12h pin (`N*/L ≈ 0.005–0.015`). At `T = 1d` the pin must span the position itself: break-even notional is `N* ≈ 0.45·L` (entry-side 12h pin) to `0.9·L` (settlement-side 24h pin) — i.e. **~$90–180M of swap notional against today's $196M free liquidity**, vs ~$1–3M for the launch tenors.
- **Attacker gross profit is capped at pool TVL** regardless of notional: manipulated gains land as pool-side liquidations, which pay out at most the backing the pool allocated. Leverage doesn't change the cap, only how little backing supports how much notional.
- **The pin has a hard price.** Pinning Aave USDC utilization to 100% costs carry ≈ `L × 9% × t/YEAR`: **≈ $24k for 12h, ≈ $48k for 24h** at today's `L = $196M` (scales with L; elastic-liquidity response roughly doubles it).

**Organic spike-timing (no manipulation) is also measured −EV.** The free version of the attack — watch public utilization, open max BUY_FIXED "before the kink," collect the spike — fails on the data: entering whenever util ≥ 88/90/92/95% averages **−21 to −51% ROC/trade** (high utilization is chronic — 38% of 2023–26 hours ≥88% — already reflected in the entry quote, and mean-reverts against the position), and the best creep-timing rule found (util rising ≥4pp in 12h toward the kink) scrapes +1.4%/trade on ~38 events/year — noise, and the best of several tested rules. The spikes that pay (Apr 2026, Nov 2023 class) launched from calm-looking states via sudden liquidity shocks with no visible precursor. **The result is even stronger in the current regime (last 90d, RPC-extended utilization panel): utilization sits pinned at the kink (p25–p95 = 89.6–92.7%), so "u ≥ 88%" is true 92% of hours and selects nothing (−28%/tr ≈ the all-hours control), sharper filters are increasingly toxic (u≥92%: −50%/tr; u≥95%: −77%/tr, 7% win — buying the local top), and the creep signal never fires.** Capacity is capped anyway: the kink fee wall makes entries past 85% pool utilization cost >500%/day of collateral, so cheap capacity ≈ 85% of pool TVL. Optional hardening: a utilization-keyed term on the up-side quote — but keyed to utilization *excess/change*, not level, since level is chronically at-kink and would be a flat tax. (A `utilFeeSlopeWad` > 0 was evaluated for this role and rejected: it keys on KairosSwap-pool utilization — blind to every attack signal — and costs honest buyers ~2% of collateral per bp of fee at 1d/8x; the >kink wall already punishes capacity-hogging with far better targeting.)

⇒ **Drain-proof condition: keep test-pool TVL below the 12h pin cost — operationally, < ~$20k.** Below that line, every manipulation strategy has cost > maximum possible extraction, with no assumptions about the premium model at all. The premium ratchet (§6.1) then covers the *organic* spike-reversion channel, and the §3 episode losses stay bounded to a pool that is small by intent.

Practical enforcement: seed the pool with protocol LP (~$5–10k), leave `lpWhitelistEnabled = false` so users can test LP flows, and monitor TVL; if organic LP supply approaches ~$20k, either raise the premium floor or stand up the whitelist variant in a successor market. (Setting `lpWhitelistEnabled = true` with protocol-only LPs is the deterministic-cap alternative if the market will run unattended — at the cost of losing LP-flow testing.)

## 8. Remaining parameters — notes where 1d changes the reasoning

- **Buckets (4h × 8).** Same E729-floor logic as the launch markets. Note the whole book self-expires daily, so mispriced cohorts age out in one day by construction.
- **Netting-gate caveat at 8x (honest limitation).** The mint/burn cap-bind thresholds are `float × M/(M−1)` (buyer side) and `float × M/(M+1)` (pool side) = ±12.5–14.3% *relative* at 8x — **narrower than the ±~23% half-width of the 9-band geometric ladder**. Unlike the 2x launch markets (where the float's whole band nets exactly), in-band entry dispersion here *can* trip the conservative brackets and open a mint/burn spread. Accepted for a test market: cohorts live one day, cap-bound ≈ liquidatable (so the keeper sweep reclaims it), and the pool is small. The CI tax ceilings (pinned at 1.5–3x) do not cover 8x — do not quote the "0 bps realistic-book" result for this market.
- **`minCollateral` 5 USDC ⇒ min notional ≈ $370k** (`5 × 8 × 365 / 0.0396`). The large figure is a mechanical artifact of 1-day accrual — per-notional cashflow is `rate/365` — not real exposure: $5 of collateral, $5 of LP backing, cents of daily cashflow. Fine to ship; worth a frontend explainer so the notional readout doesn't alarm testers.
- **Liquidation ops: the keeper must run ~hourly, not daily.** Terms are 24h and buyer cushions are ~41bp, so liquidatable states appear and resolve intraday. Bounty floor is $0.10 (sub-breakeven, as at launch); at observed breach rates and test-scale swap counts, keeper cost is dollars per day at the 1–1.5 gwei benchmark. The launch markets' daily-sweep guidance is insufficient here.
- **Oracle ops.** `IndexBaseRateV1` (12h window) serves any tenor via `getRateByTenor` — no new base-rate deployment needed; wire per-tenor UOWs with `defaultTenorSeconds = 86400`. Poke cadence ≤ 4h so the ring always brackets the TWAR boundary. Premium wrappers: one `UpgradableSidedPremiumOracle` per side pinned to tenor 1d, routing to the **dedicated 1d `RiskRateOracle` (§6.5)**, not the production instance; the Lambda config needs a market row for it (the mainnet Aave row is currently `active: false`) with the §6.1 model active before `createMarket`.
- **Early exit `true`/25%.** Kept for flow coverage. At 1d the settlement amounts are cents; adverse selection is not a real channel.
- **Protocol fee: set to 0 for this market's swaps if the global setting allows; otherwise keep ≤ 5bp.** It enters the §4 drag law identically to `rp` (`protocolFee = notional × feeRate × T/YEAR`, [SwapCore.sol:960](../packages/hardhat/contracts/SwapCore.sol#L960)).

## 9. Pre-Launch Checklist

- [ ] Post the 1d premium (signal-keyed per §6.1 preferred; static floor only if the §6.5 prerequisites fail) and confirm `isValid = true` for both sides.
- [ ] If using a zero/near-zero disfavored-side quote (§6.1), verify a 0-value premium post flows through `RiskRateOracle` → sided wrapper → SwapCore end-to-end (no zero-guard reverts) on a fork.
- [ ] Deploy the dedicated 1d premium stack (§6.5): its own `RiskRateOracle` (cadence ≤ 1h, per-post delta bound ≥ slope2) + two sided wrappers pinned to 86,400s; switch the Lambda schedule to hourly. If not shipped, widen the flat floor to ~25bp and re-derive the §4/§5 drag numbers.
- [ ] Implement the §6.1 spike-state ratchet (realized-gap floor clamp) in the Lambda model; if consciously deferred, **document that organic-spike pool losses are accepted within the capped pool — don't default silently.**
- [ ] Verify protocol fee ≈ 0 for this market; re-derive §4 drag if not.
- [ ] Validate params against `Utils.validateMarketParams` on a fork (E703/704/705/713/729 pass by construction: 8 × 4h ≥ 24h + 4h; 4h × 6 = 24h).
- [ ] Poke cadence ≤ 4h wired for the shared `IndexBaseRateV1` ring; UOWs at `defaultTenorSeconds = 86400`.
- [ ] Keeper on ~hourly cadence covering liquidation + settlement sweeps **before first LP deposit**.
- [ ] Seed protocol LP $5–10k; alert on pool TVL ≥ $20k (the §7 drain-proof ceiling at current Aave liquidity — re-derive if `L` moves materially from $196M).
- [ ] Re-quote the §3 tables at deploy time if the rate regime has left the kink (the 90-day numbers are regime-sensitive).
- [ ] Read current IRM params (slope1, Uopt) from the strategy contract, not from docs/forum posts — the Aug 2026 steward changes execute in staged steps; confirm the calm-state premium ≥ the live step size (§6.4 scheduled-jump rule) and decide whether to launch during or after the USDe-migration window.

## 10. References

- [aave_launch_markets.md](aave_launch_markets.md) — 30/60/90d parameter framework this doc departs from (and why)
- [CLAUDE.md](CLAUDE.md) — methodology; §3.2/§3.5 frameworks used above
- [research/aave-base-rate-manipulation-cost.md](../research/aave-base-rate-manipulation-cost.md) — pin-attack mechanics, realized-gap floor (§6.1), and the 1-day `N*/L ≈ 0.5` observation this market is built on
- [IndexBaseRateV1.sol](../packages/hardhat/contracts/oracles/BaseRateAverageIndex/IndexBaseRateV1.sol) — 12h TWAR window, arbitrary-tenor `getRateByTenor`
- [SwapFormulas.sol](../packages/hardhat/contracts/lib/SwapFormulas.sol) — collateral/threshold formulas behind §4–§5
- Data: committed hourly panel (`baseRate_model` branch) + archive-RPC extension to 2026-08-28; analysis script + extended CSV in session scratchpad (regenerable)
