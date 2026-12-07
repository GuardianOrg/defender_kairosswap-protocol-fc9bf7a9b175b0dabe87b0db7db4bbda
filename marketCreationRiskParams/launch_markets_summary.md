# Launch Markets — Parameter Summary

> One-page summary of the proposed `createMarket` parameters for the three launch underlyings — **Aave borrow USDC**, **Aave supply USDC**, **Morpho borrow USDC** — Aave with 30d / 60d / 90d paired markets (BUY_FIXED + BUY_FLOATING), Morpho with 30d / 60d / 90d (re-based 2026-10-22) → 18 sub-markets, USDC swap token. **Goal**: maximum capital efficiency subject to safety — each leverage ladder is set as high as the live risk-premium band allows while keeping buyer liquidations rare (thresholds ~+40bp beyond the model's 90% band), LP backing out of reach, and mint/burn tax at ~0. Full rationale: [aave_launch_markets.md](aave_launch_markets.md) (framework + borrow markets), [aave_supply_launch_markets.md](aave_supply_launch_markets.md), [morpho_borrow_launch_markets.md](morpho_borrow_launch_markets.md).

## 1. Parameters

**Common to all 8 markets** (protocol-driven or uniform by design):

| Parameter | Value | Note |
|---|---|---|
| `bucketInterval` | `swapTerm / 6` → 5d / 10d / 15d by tenor | E729 floor = finest legal; precision comes from rate-banding + exact netting, not fine buckets |
| `numBuckets` | 8 | E705 minimum (7) + 1 settlement-lag slot |
| `utilFeeSlopeWad` / `kinkUtilization` | 1% / 85% | |
| `earlyExitAllowed` / `earlyExitFee` | `true` / 25% | forfeit-gains rule does most of the LP protection |
| `liquidationIncentive` | 2% | with $5 floor → keeper backstop for collateral $5–34 |
| `minCollateral` | 5 USDC | retail-priority; spam-deterrent |
| `lpWhitelistEnabled` | `false` | permissionless; Morpho BUY_FIXED pool depth is watched by a depth alert ([morpho_borrow_launch_markets.md §4.3](morpho_borrow_launch_markets.md)) |
| `rateConvention` | Cumulative (0) | all reference oracles are RAY cumulative indices |

**Per-underlying** (live base rates as of Aug 2026; premium provenance per column in the calibration-status note below):

| | Aave borrow | Aave supply | Morpho borrow (mainnet cbBTC/USDC, 30d / 60d / 90d) |
|---|---|---|---|
| Base rate (live, Aug 2026) | ~4.0% | ~3.3% | ~4.8% (live 2026-10-22; anchor 4.87%, util 90.1% vs 90% target) |
| `leverageMultiplier` 30/60/90d | **2x / 2x / 1.75x** | **1.75x / 1.75x / 1.5x** | **2x / 2x / 1.75x** |
| `maxKinkFeeWad` | 20% | 20% | **30%** |
| riskPremium up/lo, 30/60/90d (pp) | 1.26/0.53 · 1.16/0.63 · 1.43/0.73 (live model) | 1.11/0.51 · 0.96/0.62 · 1.21/0.72 (band-ratio-scaled) | 0.80/0.49 · 0.93/0.58 · 1.27/0.89 (current engine, live state) |
| Buyer cushion vs 90% band | +37 / +42 / +46bp | +47 / +57 / +68bp | +97 / +53 / +60bp |
| Min notional at $5 collateral | $3.0k / $1.5k / $0.9k | $3.2k / $1.6k / $0.9k | $2.5k / $1.3k / $0.7k |
| Reference oracle | `CumulativeIndexBorrowAave` | `CumulativeIndexSupplyAave` | `CumulativeIndexBorrowMorpho` |
| Base-rate oracle | `IndexBaseRateV1` + raw twin (borrow source) | `IndexBaseRateV1` + raw twin (supply source) | `MorphoBaseRateV1` + `RawMorphoBaseRateV1` (shared ring, E615) |

**Calibration status per column.** Aave-borrow premiums are the **live Victory-model quotes** (μ-table calibrated on Jan 2023 – Jun 2026, 34 IRM regimes; quoted at today's near-kink utilization — the normal, high-premium operating state). Aave-supply has no premium model yet: its quotes are the borrow quotes scaled by the *measured* supply/borrow deviation-band ratios (p95 ~0.85, p05 ~0.97 — supply moves almost as much as borrow in absolute bp on a smaller base, which is why its ladder sits a notch *below* borrow, not equal). Morpho's quotes are the **current production engine** (2026-10 premium reduction: shipped table `0d891676`, level 0.90, 20bp minimum width, strike-error charge) at the live 2026-10-22 state, with utilization at the 90% target. Its cushions are measured against a level-0.95 calibration on the panel refreshed through 2026-10-22. They hold across 80–90% utilization but turn negative for entries made above about 92%, a state seen in 2.4% of hours since 2025. Morpho's binding constraint is manipulation, not the band: the BUY_FIXED pools become profitable to attack at about $6–10k of LP collateral (gate bound; about $17–20k once Kairos's utilization fee is counted), so the markets launch permissionless with BUY_FIXED deposits open, a depth alert and gate escalation ([morpho_borrow_launch_markets.md §4.3](morpho_borrow_launch_markets.md)).

**Premium structure findings that shaped the ladders** (vs the earlier √T-symmetric placeholders): premiums are **asymmetric** (Aave: up ≈ 2× lo — up-side risk dominates near the kink; Morpho: up exceeds lo at the target state, and both widen sharply above target as the anchor ratchets) and **nearly flat across the 30–90d tenors** (measured 90% deviation bands: borrow +294/+350/+405bp up, −261/−322/−413bp down at 30/60/90d — mild growth, nowhere near √T). Flat tenor risk kills the "higher leverage at short tenors" premise, which is why the ladders are nearly uniform. The flatness is local, though: at 180/365d the same models quote steeply higher premiums (Aave up-side 2.45/3.48pp), giving binding M* ≈ 1.35/1.08 (Aave) and 1.46/1.26 (Morpho, Aug engine) — leveraged markets are not viable much past 90d under this collateral basis.

### Example buyer collateral

`collateral = notional × swapRate × (tenor/365) / M`, where `swapRate = base + utilFee + own-side premium` (the upfront protocol fee and the refundable liquidation bounty are additional). Per **$10,000 notional** at live rates/premiums and the proposed ladders, shown **BUY_FIXED / BUY_FLOATING**; collateral is linear in notional (×10 for $100k):

| Market (ladder 30/60/90d) | 30d | 60d | 90d |
|---|---|---|---|
| Aave borrow (2x / 2x / 1.75x) | $22 / $19 | $44 / $40 | $79 / $69 |
| Aave supply (1.75x / 1.75x / 1.5x) | $22 / $19 | $42 / $39 | $77 / $69 |
| Morpho (2x / 2x / 1.75x) | $24 / $23 | $49 / $46 | $88 / $82 |

Roughly 0.2–1.0% of notional. BUY_FLOATING posts less, since its own-side premium is the smaller lo.

## 2. Why liquidations should be rare

Every swap is priced **against the buyer**: the buyer pays `base + utilFee + riskPremium` (fees ride whichever leg the buyer pays), while LP backing only covers the base leg. Consequences, per side:

- **Pool-side liquidation (LPs lose backing) is far out of reach in the current regime — in both directions.** BUY_FIXED pools are exposed to rising rates (liq thresholds ~6.4–8.1% across the nine markets vs today's 3.3–4.0% bases), BUY_FLOATING pools to falling rates (thresholds from ~1.3% down to *below zero* — several corners are unreachable outright); the structure is symmetric because the buyer's fee+premium edge rides whichever leg the buyer pays. In each direction the pool cannot lose until realized rates move through that edge *and then* consume `base/M` of backing — thresholds sit **~2.1–3.3pp beyond the 90% deviation band** of realized term-TWAR. **Data basis**: hourly realized-TWAR-vs-entry deviation distributions, Jan 2023 – Jun 2026 for both Aave rates (full IRM-regime history, not just the calm recent window). **Honest tail note**: the worst ~1% of observed episodes — the 2023–24 rate spikes and their crashes, where 90d realized TWAR landed 7pp+ below entry — *would* have tested pool-side thresholds for swaps entered at spike peaks. The designed defense is that premiums are state-dependent (entries during spikes are charged much wider premiums, posting more collateral); replaying those episodes through the live pricing model is a pre-launch checklist item, and until then "unreachable" means *within the 90% band plus a wide margin*, not "never in any regime".
- **Buyer-side liquidation (buyer loses collateral, pool is made whole and profits) is the binding constraint**, and each ladder was sized so those thresholds sit **~+37–68bp outside the model's 90% band (Morpho: +53–117bp)** — the same episode-weighted, regime-conditioned quantiles the buyer is charged as premiums, so pricing and protection move together with the live state. Honest framing of that "90%": against the raw *pooled* 3.4-year deviation table — which mixes in the 2023–24 IRM regimes, whose above-kink steepness was ~5–6× today's — the Aave buyer thresholds sit nearer the ~85th–90th percentile of hourly entries. The tighter model band is regime conditioning (today's IRM mechanically can't produce 2023-sized moves per unit of utilization), not optimism; the episode-replay gate in §4 is what closes that gap honestly for the buyer side as well as the pool side. On Morpho the band is not the binding constraint at the target state. The residual is entries made above target, where AdaptiveCurve's ratchet widens the band past every cushion.
- **Term-averaging blunts spikes.** Liquidation keys on the TWAR from entry, not spot: a rate spike must *sustain* for most of a term to consume collateral. Short excursions — the common failure mode of rate markets — don't liquidate anyone. (This is also why the measured bands grow only mildly with tenor: persistent episodes dominate a 30d average nearly as much as a 90d one.)
- Two honest limits: long-tenor tails are estimated from few independent windows (hourly entries overlap; ~2 non-overlapping 365d windows exist), and Morpho's history (Jan 2025 – Oct 2026; ~20 independent 30d windows, 10 at 60d, 6 at 90d) is short, so its ladder stays at the Aave ladder despite ~3x/2.5x/2.1x of measured headroom.

## 3. Why mint/burn tax should be minimal

LP deposits price at a conservative upper bound (mint) and withdrawals at a conservative lower bound (burn); the spread between them is the LP's round-trip cost. Measured behavior ([aave_launch_markets.md §4.8](aave_launch_markets.md)):

- **Books clustered near the prevailing float pay exactly 0 bps** — measured at 1.5x, 2x, and 3x. When entry rates sit in the rate band holding the float and its neighbors, every sub-bucket's value nets exactly (per-mark netting gate) and the mint/burn spread vanishes. A stable base rate — the normal state for all three underlyings — produces exactly this book.
- **Tax requires far-from-float entries**: only swaps whose entry rate crosses `float × M/(M−1)` (buyer side) or `float × M/(M+1)` (pool side) are priced by conservative brackets. At the proposed ladders those thresholds clear the band holding the float and its neighbors on all nine markets — entries only become tax-exposed at rates ~2–3× the float (2x puts the buyer-side threshold at exactly 2× float; 1.75x at 2.33×; 1.5x at 3×).
- **When it does appear it is small and self-limiting**: proportional to the offending cohort's share of pool NAV (a spike-window's few swaps → a few bps), gone within one term as cohorts expire, and mostly reclaimed by the daily liquidation keeper (cap-bound and liquidatable populations nearly coincide — measured 0 bps buyer-side residual with a daily sweep).
- **Regression-proof**: CI enforces ceilings of 300 bps (adversarial dispersed book) / 25 bps (calm) on every commit; the adversarial number is a deliberately worst-case book, not an expected state.

**Expected tax by scenario** (measured on the honest-LP harness; round-trip cost in bps of an LP's deposit→withdraw cycle, paid once, not per day):

| Scenario | Expected round-trip tax |
|---|---|
| Rates stable — entries cluster in the bands around the float (the normal state) | **0 bps** (measured exactly at 1.5x, 2x, 3x) |
| Realistic stress — a rate spike/shock strands the spike-window cohorts far from the new float | few bps → low tens, transient (proportional to those cohorts' NAV share; decays within one term; keeper reclaims most) |
| Worst-case bound — every rate band occupied with dispersion, **no** keeper (adversarial book) | ~50–230 bps at the proposed ≤2x ladders, transient (the harness's ~440 bps row is a 3x book — no launch market runs 3x) |
| Same adversarial book **with** a daily keeper sweep | ~0 buyer-side; ≤48 bps pool-side |

The same daily keeper serves both sections: it backstops sub-breakeven liquidations ($5–34 collateral) *and* sweeps the cap-bound cohorts that would otherwise carry tax — one bot, both jobs, permissionless so anyone can run a redundant copy.

## 4. Before values lock (cross-market)

Remaining gates: **supply premium model** built (its column is currently borrow-scaled by measured band ratios) and the supply row activated in the Victory config; **Morpho** oracle stack deployed and re-quoted at deploy time, plus the BUY_FIXED depth controls ([morpho_borrow_launch_markets.md §4.3, §5](morpho_borrow_launch_markets.md)); **2023–24 episode replay** through the live pricing model to close both the pool-side tail note *and* the buyer-side pooled-vs-conditional percentile gap in §2; liquidation gas re-measured on current contracts. Per-doc checklists carry the details.
