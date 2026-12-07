"""Session 15 — what the post thresholds mean in the units of the thing they filter.

`POST_INCREASE_THRESHOLD_BPS = 5` / `POST_DECREASE_THRESHOLD_BPS = 15` were chosen
against a known behaviour: a large Aave USDC depositor cycling out and back in around
midnight, which the premium sometimes captured and sometimes did not. The bars are in
basis points of PREMIUM; the whale is in utilization. This converts, so the two can be
compared: how far does `u` have to move before each bar fires?

Run from the package root:  python review/thresholds.py
"""

from __future__ import annotations

import pathlib
import sys

_LAM = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_LAM))

import pytest  # noqa: E402

from models.risk_premium import cc_to_rate  # noqa: E402
from tests import replay  # noqa: E402
from tests.test_scenario_matrix import KEY, cc_at  # noqa: E402

from dataclasses import replace  # noqa: E402

UP_BAR, LO_BAR = 5.0, 15.0


def quotes_at(adapter, live, u):
    cc = cc_at(u)
    tenors = sorted(live.base_by_tenor) if live.base_by_tenor else list(adapter.tenors_days)
    st = replace(live,
                 base_by_tenor={d: cc_to_rate(cc, d) for d in tenors},
                 base_compounded=True)
    qs = sorted(adapter.compute_quotes(st), key=lambda q: q.tenor_days)
    return {q.tenor_days: (q.up_premium_apy * 1e4, q.lo_premium_apy * 1e4) for q in qs}


def main() -> None:
    mp = pytest.MonkeyPatch()
    try:
        adapter, live, _ = replay.live_state(KEY, mp)

        print("\nPREMIUM SENSITIVITY — how far u must move to trip each bar")
        print("Aave mainnet USDC, kink 0.92.  du_up = trips the 5bp bar, "
              "du_dn = trips the 15bp bar.\n")

        for u0 in (0.70, 0.85, 0.90, 0.92, 0.95):
            base = quotes_at(adapter, live, u0)
            # local slope d(premium_bp)/du, one-sided so the kink is not smeared
            h = 0.002
            hi = quotes_at(adapter, live, min(u0 + h, 0.9999))
            print(f"  u = {u0:.2f}")
            for t in sorted(base):
                for i, side in enumerate(("up", "lo")):
                    slope = (hi[t][i] - base[t][i]) / h          # bp per 1.00 of u
                    if abs(slope) < 1e-9:
                        print(f"     {t:>4}d {side}  flat")
                        continue
                    du_up = UP_BAR / abs(slope)
                    du_dn = LO_BAR / abs(slope)
                    print(f"     {t:>4}d {side}  {slope:9.1f} bp per 1.00 u"
                          f"   du_up {du_up * 100:6.2f}pp   du_dn {du_dn * 100:6.2f}pp")
            print()

        # What a round trip actually does: out and back to the same u.
        print("ROUND TRIP — u moves out by du and returns. Does the pair of bars "
              "leave the quote where it started?\n")
        for u0 in (0.70, 0.85, 0.90, 0.92):
            print(f"  from u = {u0:.2f}")
            for du in (0.001, 0.002, 0.005, 0.01, 0.02):
                a = quotes_at(adapter, live, u0)
                b = quotes_at(adapter, live, min(u0 + du, 0.9999))
                worst = max(abs(b[t][i] - a[t][i]) for t in a for i in (0, 1))
                if worst >= LO_BAR:
                    verdict = "both fire — full round trip posted, NO damping"
                elif worst >= UP_BAR:
                    verdict = "up fires, down does NOT — quote RATCHETS UP, stays"
                else:
                    verdict = "neither fires — damped, quote unchanged"
                print(f"     du {du * 100:4.1f}pp   swing {worst:7.1f}bp   {verdict}")
            print()
    finally:
        mp.undo()


if __name__ == "__main__":
    main()
