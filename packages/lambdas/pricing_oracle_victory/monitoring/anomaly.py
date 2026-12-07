"""
Anomaly detectors — pure, stateless checks the handler runs each tick to
surface rare-but-significant conditions as dedicated Slack alerts (separate
from the routine post card).

Both functions are I/O-free so they unit-test directly; the Slack rendering
lives in ``monitoring/slack.py`` and the wiring in ``handler.py``.
"""

from __future__ import annotations


def irm_diverged(
    live: dict[str, float],
    expected: dict[str, float],
    tol: float = 1e-6,
) -> bool:
    """True if live Aave IRM params differ from the premium table calibration baseline.

    ``live`` and ``expected`` are ``{"u_kink", "slope1", "slope2", "base_rate"}``
    as fractions; ``expected`` is the last-acknowledged IRM. Any difference means
    Aave changed the IRM — a heads-up to inspect, not a pricing change (premiums
    always use live IRM). ``base_rate`` (r0) doesn't enter pricing but is checked
    so *any* IRM-parameter change is surfaced. ``tol`` absorbs float-read noise.
    """
    return any(
        abs(live[k] - expected[k]) > tol
        for k in ("u_kink", "slope1", "slope2", "base_rate")
    )


def aave_pool_diverged(
    live: dict[str, int],
    expected: dict[str, int],
) -> list[str]:
    """Fields whose live Aave pool/reserve value differs from the acknowledged
    baseline, sorted. Exact integer compares (revision / bps — no float
    tolerance, unlike ``irm_diverged``). Empty list ⇒ no drift. Only keys in
    BOTH dicts are compared, so a partial baseline never false-alarms on a field
    it doesn't list.
    """
    return sorted(k for k in expected if k in live and live[k] != expected[k])


def extrapolated_tenors(
    premium_table: dict,
    x_norm: float,
    only: set[int] | None = None,
) -> list[int]:
    """Tenors whose premium is flat-extrapolated because ``x_norm`` lies beyond
    the premium table's populated bucket support.

    For each tenor, the support is the span of `state_norm_mean` over cells with
    ``n >= n_min``. ``x_norm`` outside ``[min, max]`` means the lookup falls
    back to the nearest calibrated cell (flat extrapolation) — reliable pricing
    needs recalibration to extend support into the current regime. Boundary
    values are *inside* support (not flagged), matching the lookup's behavior.

    ``only`` restricts the check to posted tenors (the rest are irrelevant).
    """
    n_min = premium_table.get("n_min", 0)
    out: list[int] = []
    for tenor, block in premium_table.get("buckets", {}).items():
        t = int(tenor)
        if only is not None and t not in only:
            continue
        anchors = [
            c["state_norm_mean"]
            for c in block.values()
            if c.get("n", 0) >= n_min and c.get("state_norm_mean") is not None
        ]
        if anchors and not (min(anchors) <= x_norm <= max(anchors)):
            out.append(t)
    return sorted(out)
