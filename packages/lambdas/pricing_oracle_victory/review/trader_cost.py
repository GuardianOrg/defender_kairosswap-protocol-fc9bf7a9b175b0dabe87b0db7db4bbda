"""Session 15 — add up everything a trader pays on one leg, once.

The risk premium, the utilization fee and (later) the settlement surcharge all land
additively on the same rate:

    SwapCore.buySwap:  swapRate = baseRate + utilizationFee + riskPremium
    charge          =  notional * swapRate * term / (leverage * YEAR)

Three independently-designed layers summing into one number that nobody has ever
printed. This prints it, so we can see whether they double-count or leave a gap.

The utilization fee is SwapCore's, not the lambda's — its curve is per-market and
minted at `createMarket`, so no mainnet market exists to read yet. The values used
here are the ones the deploy tooling has been using
(`deploy/dev/15_deploy_base_USDC_markets.ts`); if launch picks different ones, rerun.

    python review/trader_cost.py
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import replace

_LAM = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_LAM))

import pytest  # noqa: E402

from models.risk_premium import cc_to_rate  # noqa: E402
from tests import replay  # noqa: E402
from tests.test_scenario_matrix import KEY, cc_at  # noqa: E402

# SwapCore market fee curve (deploy/dev/15_deploy_base_USDC_markets.ts).
UTIL_SLOPE, UTIL_KINK, MAX_KINK_FEE = 0.01, 0.90, 0.05
YEAR = 365.0


def util_fee(uk: float) -> float:
    """`SwapFormulas.calculateUtilizationFee` at a point — linear below the kink,
    quadratic above. The contract charges the path-independent INTEGRAL over
    [uPre, uPost]; a marginal buy converges to this pointwise value, which is the
    right thing for a per-unit cost comparison.

    `uk` is the KAIROS pool's utilization — `lockedCollateral / totalCollateral` on
    the market — and has nothing to do with Aave's `u`. They are two different pools
    and the two kinks (0.90 here, 0.92 on Aave) are unrelated numbers that happen to
    sit near each other. Feeding Aave's `u` into this curve is a mistake that reads
    plausibly, which is exactly why the two are separate arguments below."""
    if uk <= UTIL_KINK:
        return UTIL_SLOPE * uk
    excess = (uk - UTIL_KINK) / (1.0 - UTIL_KINK)
    return UTIL_SLOPE * UTIL_KINK + MAX_KINK_FEE * excess ** 2


def main() -> None:
    mp = pytest.MonkeyPatch()
    try:
        adapter, live, _ = replay.live_state(KEY, mp)
        tenors = sorted(live.base_by_tenor) if live.base_by_tenor else list(adapter.tenors_days)

        print("\nUTILIZATION FEE — SwapCore's, driven by the KAIROS pool, not Aave's")
        for uk in (0.0, 0.25, 0.50, 0.75, 0.90, 0.95, 0.99):
            print(f"   kairos u {uk:>5.2f}  ->  {util_fee(uk) * 1e4:>7.1f}bp")

        print("\nTOTAL COST ON THE BUY_FIXED LEG — Aave mainnet USDC")
        print("swapRate = baseRate + utilFee + riskPremium, charged pro-rata over the term.")
        print("Leverage 1x; every column scales down by the leverage multiplier.")
        print("Aave u drives base + premium. Kairos u drives the fee — held at 0.50")
        print("(50bp) here so the two axes stay separable; add the row above for others.\n")

        FEE_BP = util_fee(0.50) * 1e4
        print(f"{'aave u':>7} {'tenor':>6} {'base':>9} {'utilFee':>9} {'premium':>9} "
              f"{'TOTAL':>9}   {'premium as':>11}  {'cost on $1M':>12}")
        print(f"{'':>7} {'':>6} {'(bp)':>9} {'(bp)':>9} {'(bp)':>9} {'(bp)':>9}   "
              f"{'% of total':>11}  {'over term':>12}")

        for u in (0.70, 0.90, 0.92, 0.95):
            cc = cc_at(u)
            st = replace(live,
                         base_by_tenor={d: cc_to_rate(cc, d) for d in tenors},
                         base_compounded=True)
            quotes = sorted(adapter.compute_quotes(st), key=lambda q: q.tenor_days)
            print()
            for q in quotes:
                base_bp = st.base_by_tenor[q.tenor_days] * 1e4
                prem_bp = q.up_premium_apy * 1e4
                total_bp = base_bp + FEE_BP + prem_bp
                share = prem_bp / total_bp * 100.0
                dollars = 1_000_000 * (total_bp / 1e4) * (q.tenor_days / YEAR)
                print(f"{u:>7.2f} {q.tenor_days:>5}d {base_bp:>9.1f} {FEE_BP:>9.1f} "
                      f"{prem_bp:>9.1f} {total_bp:>9.1f}   {share:>10.1f}%  "
                      f"${dollars:>11,.0f}")

        print("\nThe settlement surcharge is a FOURTH additive term on the same leg. It ships"
              "\nin observe mode (GATE.md §0) so it is 0bp today; when enforced it adds on top"
              "\nof the premium column above, not inside it.\n")
    finally:
        mp.undo()


if __name__ == "__main__":
    main()
