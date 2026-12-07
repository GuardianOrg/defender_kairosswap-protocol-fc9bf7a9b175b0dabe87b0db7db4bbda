# Bucket netting — launch checklist & audit-scope notes

Companion to `lp-withdraw-tax-findings.md` (mechanism/measurements) and
`netting-margin-closed-form.md` (margin derivation). This file records the two standing items
that are **not** code defects but must be consciously carried: the empirical residual in the
netting margin (audit scope) and the per-market launch checks the compiled-in pricing geometry
implies.

## Audit scope: `nettingMargin`'s higher-order tail is fuzz-validated, not proven

`SwapFormulas.nettingMargin` is the sole soundness cover on the netted (danger-gate-passed)
mint/burn path. Its structure:

- The **leading term** (κ·Var(t) entry-time dispersion) is derived, not fitted — see
  `netting-margin-closed-form.md` and the `NettingMarginClosedForm.t.sol` dominance regression.
- The **O(1) safety multipliers** (2× fair, 0.5× accrued) and the linear/dust floor coefficients
  are empirical: the worst tail observed across the fuzz families is 0.19× base against the 0.5×
  accrued budget (~2.6× headroom), and the tail is non-monotone in rate.

Validated envelope (`NettingIndexResidual.t.sol`, 2k–10k-run fuzzes + deterministic grids):

| Dimension | Coverage |
|---|---|
| Conventions | Cumulative, SpotRate, SpotCompoundRate (SpotRate/SpotCompound accrued netting is moment-exact to dust; margins additionally cover the fair leg) |
| Terms | 90d / 180d / 365d (Cumulative grids); 365d (Spot fuzzes) |
| Bucket window W | [1h, term − 1d] — the full all-active netting domain. W = term is excluded as unreachable for a netted bucket: it forces either a member past maturity (expired-unsettled, E415-gated) or an entry-instant index contradicting the oracle snapshot |
| Rates | to 40% (the nettable band ladder tops out at 28% — deliberate over-coverage) |
| Members / notional | K ≤ 16, ≤ $5M per member |
| SpotCompound index regimes | deep-low to `SPOT_COMPOUND_NETTING_INDEX_FLOOR` (0.1%–1% of INITIAL) and 10–1000× INITIAL |
| Cumulative index scale | 1e21 (Morpho share-ratio inception) to 32 × RAY (`CumulativeIndexScaleEnvelope.t.sol`); not covered above that, see checklist item 4 |

**Accepted gap: rate dispersion on the accrued marks.** The envelope above validates entry-time
dispersion. It does not cover a Cumulative BUY_FIXED cohort whose entry rates spread across a
band: the accrued margin is keyed to Var(t) only, and the compound convexity correction stops at
second order in (B, t), so the third-order tail (mostly the mixed rate × entry-time terms) can push
`mintUpper` / `accruedLower` past the exact member sum in either direction. Measured worst case
at the band edges, as a share of locked LP backing: ~0.6 bp at 90d and ~1.8 bp at 365d, growing
with term; cohorts within a 1pp rate spread stay covered through 365d. An exiting LP collects only
its pro-rata share of the overstatement. BUY_FLOATING is unaffected (its fixed leg is linear).
Accepted for launch, including 365d markets: closing it needs a provable remainder term over the
rate box, judged not worth the added complexity at these magnitudes.

Open upgrade: a symbolic bound on the higher-order tail would move the margin from
fuzz-validated to proven. Until then, treat any change to the margin coefficients, the band
ladder, or `MAX_ACTIVE_WINDOWS` as requiring a re-run of the full `NettingIndexResidual` suite.

**Accepted gap: a departed member's stale box corner.** Value boxes widen on every add, and a
removal can only narrow them through `PoolInternalsLib.certifiedBoxTighten`. Its interval is
symmetric about the survivors' mean with a half-width set by the lightest survivor, so it removes a
departed extreme only on the side that survivor holds. When the departed member sat beyond the
heavier survivors (a small swap that settled, exited early or was liquidated next to a large one),
its corner stays in the box until the bucket empties. That costs nothing while every buyer cap is
clear of its bound, because the bucket nets. Once a cap can bind, the bracket prices the whole
bucket toward the stale corner: exiting LPs are under-paid and depositors over-charged, and the
difference stays with the remaining LPs. It is never an overpayment. Measured cost:
- A small member departing beyond the heavier survivor (the reported reversed-ordering case): a
  358 bp burn-price gap, about 381,667 USDC less on one LP's withdrawal.
- Simulated organic flow on a 90-day market: 0 in calm and moderately volatile regimes. In a
  volatile regime (rates moving ~0.25pp a day with 1–3pp jumps) the mean was 3–30 bp of pool
  value, with worst days of 2–3%.
- The same volatile regime on a 365-day market: a mean of 0.5–2% of pool value, with worst days
  of 3–7%. Longer terms are worse, because 61-day windows keep departed corners longer and caps
  bind over a longer life.

Closing it needs per-member state: a refresh that proves the exact member set (under separate
review), or notional bins.

## Launch checklist (per new market)

1. **Rate regime inside the nettable ladder.** `Utils.rateBandIndex` nets (1.5%, 28%] on every
   convention (geometric bands 1–7): lpRate ≤ 1.5% — including negatives — lands in open-cap
   band 0, and anything above 28% lands in open-cap band 8. Open-cap buckets are bracket-priced — sound, but with a wide
   mint/burn spread (~1700 bp on a calm book confined to an open cap: `DbgHighRateOpenCapTax`,
   measured on the pre-9-band layout where 14–18% still open-capped; that cohort now nets, but
   the cost shape is what any cohort left outside the ladder pays). The ladder is compiled into
   `Utils`; extending it is a library redeploy, not a market parameter. Before launching any
   market whose reference rate can run below 1.5% or above 28% for
   sustained periods (Spot/SpotCompound perp-funding markets especially), either accept the
   bracket spread for those regimes or extend the ladder first.
2. **Term ≤ 365 days.** The netting-margin validation envelope ends at 365-day terms. For a
   longer term, re-run `NettingIndexResidual` with that term added to the grids/fuzzes before
   launch.
3. Bucket geometry (E704/E705/E729) is enforced on-chain at `createMarket` — no manual check
   needed; `createMarkets.ts` derives compliant defaults (`ceil(term/7)` interval,
   `ceil(term/interval)+1` buckets).
4. **Cumulative reference index ≤ 32 × RAY for the market's lifetime.** This is required whenever a
   Cumulative reference source is onboarded or replaced, and it is not enforced on-chain. A
   Cumulative bucket rebuilds its harmonic entry index from per-swap floored terms
   `floor(n·RAY/I)`. The rebuild misvalues the float leg by up to `memberCount · I_now/RAY` atoms,
   and the only cover is `nettingMargin`'s flat `NETTING_DUST_PER_MEMBER = 64`. At 32 × RAY the
   worst case uses half of it (1,023 of 2,048 atoms for 32 members). At 128 × RAY it exceeds the
   floor, which lets an exiting BUY_FIXED LP over-withdraw and a BUY_FLOATING depositor dilute.
   Before launch:
   - read the adapter's current `getRate()` index and confirm it is ≤ 32e27;
   - project it over the longest plausible life of the source (worst sustained rate × years); at
     1.3 × RAY the limit is about `3.2 / rate` years away, so 32 years at 10%;
   - confirm the adapter's scaling. A source whose native unit is not RAY must be normalized *to*
     RAY or below, never scaled up past it. Share-ratio sources (Morpho, ~1e21) and RAY-native
     indexes (Aave ≈1.0–1.3 × RAY, Compound V3 scaled to ≈1 × RAY) all pass with wide headroom.

   A source that fails this check must not back a Cumulative market. Lifting the limit is a library
   change (scale the per-member floor by `ceil(I/RAY)` on both the netted and single-member paths,
   mint and burn), not a market parameter.
