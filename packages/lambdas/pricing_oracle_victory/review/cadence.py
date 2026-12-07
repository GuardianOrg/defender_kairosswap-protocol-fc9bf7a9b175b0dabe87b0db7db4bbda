"""Session 15 — is 5bp / 15bp / 6h the right setting to launch with?

The thresholds were argued from behaviour ("post readily on a rise, reluctantly on a
fall"). What nobody had was the consequence: **how often does that actually post, and
how stale does the quote get in between.** Both are answerable from data we already
have — 3.5 years of hourly Aave mainnet USDC utilization in the datakit panel — driven
through the real model and the real `decide_post`.

    python review/cadence.py

CAVEAT, and it only cuts one way. The panel is HOURLY; the lambda ticks every 15
minutes. Sub-hour round trips are invisible here, so every post count below is a
LOWER bound. Read it as "at least this many".
"""

from __future__ import annotations

import pathlib
import sys
from dataclasses import replace

_LAM = pathlib.Path(__file__).resolve().parents[1]
_REPO = pathlib.Path(__file__).resolve().parents[4]
sys.path.insert(0, str(_LAM))

import pandas as pd  # noqa: E402
import pytest  # noqa: E402

from models.risk_premium import cc_to_rate  # noqa: E402
from output.posting_policy import decide_post  # noqa: E402
from tests import replay  # noqa: E402
from tests.test_scenario_matrix import KEY  # noqa: E402

PANEL = _REPO / ("research/data/aave/mainnet/usdc/derived/panel_1h.parquet")

# What a post costs, so the count converts to money. Gas is the dominant unknown;
# these are round numbers to scale from, not a measurement.
GAS_UNITS = 400_000
SETTINGS = [
    (5.0, 15.0, 6.0, "shipped"),
    (5.0, 5.0, 6.0, "symmetric at the low bar"),
    (15.0, 15.0, 6.0, "symmetric at the high bar"),
    (10.0, 30.0, 6.0, "same asymmetry, doubled"),
    (25.0, 75.0, 6.0, "same asymmetry, 5x"),
    (5.0, 15.0, 12.0, "shipped bars, 12h heartbeat"),
]


def premiums_at(adapter, live, cc, tenors):
    st = replace(live,
                 base_by_tenor={d: cc_to_rate(cc, d) for d in tenors},
                 base_compounded=True)
    return {q.tenor_days: (q.up_premium_apy, q.lo_premium_apy)
            for q in adapter.compute_quotes(st)}


def simulate(series, up_bar, lo_bar, heartbeat_h):
    """Walk the history hour by hour through the real drift gate. Returns
    (posts, max_staleness_hours, worst_unposted_drift_bp)."""
    stored, last_ts, posts, worst_age, worst_drift = {}, None, 0, 0.0, 0.0
    for ts, targets in series:
        now = int(ts.timestamp())
        d = decide_post(targets, stored, now,
                        threshold_bps=up_bar,
                        heartbeat_sec=heartbeat_h * 3600.0,
                        decrease_threshold_bps=lo_bar)
        if d.should_post:
            posts += 1
            stored = {t: (u, lo, now) for t, (u, lo) in targets.items()}
            last_ts = now
        else:
            worst_drift = max(worst_drift, d.max_delta_bps)
            if last_ts is not None:
                worst_age = max(worst_age, (now - last_ts) / 3600.0)
    return posts, worst_age, worst_drift


def main() -> None:
    if not PANEL.is_file():
        print(f"panel not found: {PANEL}")
        return
    panel = pd.read_parquet(PANEL)

    mp = pytest.MonkeyPatch()
    try:
        adapter, live, _ = replay.live_state(KEY, mp)
        tenors = sorted(live.base_by_tenor) if live.base_by_tenor else list(adapter.tenors_days)

        # One model evaluation per hour, off that hour's own IRM curve — the panel
        # carries 34 IRM regimes and the premium is a function of where u sits on the
        # CURRENT curve, not on today's.
        print(f"\npricing {len(panel):,} hours "
              f"({panel['timestamp'].min():%Y-%m-%d} .. {panel['timestamp'].max():%Y-%m-%d}) ...")
        series = []
        for row in panel.itertuples(index=False):
            u, kink = float(row.utilization), float(row.u_kink)
            cc = (float(row.base_rate) + float(row.slope1) * u / kink if u <= kink
                  else float(row.base_rate) + float(row.slope1)
                  + float(row.slope2) * (u - kink) / (1.0 - kink))
            series.append((row.timestamp, premiums_at(adapter, live, cc, tenors)))

        days = (panel["timestamp"].max() - panel["timestamp"].min()).total_seconds() / 86400
        print(f"{days:,.0f} days of history\n")
        print(f"{'up/down/hb':>20}  {'posts':>8} {'per day':>8} {'max gap':>9} "
              f"{'worst unposted':>15}  {'$/mo @30gwei':>13}")
        print(f"{'':>20}  {'':>8} {'':>8} {'(h)':>9} {'drift (bp)':>15}  "
              f"{'$3k ETH':>13}")

        for up_bar, lo_bar, hb, label in SETTINGS:
            posts, worst_age, worst_drift = simulate(series, up_bar, lo_bar, hb)
            per_day = posts / days
            # ticks are 4x the panel's hourly resolution → the count is a lower bound
            usd = per_day * 30 * GAS_UNITS * 30e-9 * 3000
            print(f"{f'{up_bar:g}/{lo_bar:g}/{hb:g}h':>20}  {posts:>8,} {per_day:>8.1f} "
                  f"{worst_age:>9.1f} {worst_drift:>15.1f}  ${usd:>12,.0f}   {label}")

        print("\nHourly panel, 15-minute ticks: every count is a LOWER bound.")
        print("Base is ~1000x cheaper than mainnet — read the dollar column as mainnet only.\n")
    finally:
        mp.undo()


if __name__ == "__main__":
    main()
