"""
Calibrate the signal-keyed premium (models/signal_premium) on a historical panel.

Offline, like `calibrate_aave` — pandas/numpy, run from a dev environment, never
in the Lambda runtime. Reads the hourly variable-borrow-index panel plus the IRM
regime history, reconstructs the three signals the runtime prices on, and sweeps
the kappa grid.

WHAT IS BEING TRADED OFF. The kappa terms exist to stop two measured attacks:
fading the quote against its own trailing mean (the reversion timer), and buying
the stale side when spot has run away from the 12h quote (the momentum sniper).
Raising kappa kills both. It also raises the premium on whichever side the signal
favours, which is the same thing as charging honest users more for the direction
more likely to pay. So the sweep reports both halves: what the attacks make, and
what a directionless buyer actually earned.

The honest half is scored on REALIZED RETURNS, not on whether a premium crossed
some threshold. Crossing `base/(M-1)` — where the fee alone consumes the buyer's
whole collateral over the term — turns out to mean opposite things on the two
sides: on the bid it is a median -100% outcome, on the offer it is mean +27%,
because the expensive side is the side more LIKELY to win and the offer's kappa
terms under-price that edge. Counting crossings scored those identically and
could not have selected kappa.

SCORED PER REGIME. A market can change character inside one panel: Aave USDC
spent three years drifting below its kink and then, from May 2026, sat pinned at
it, spiking above and never below. That is 8% of the rows and a different market.
Pooled, it is averaged away, and a rule that minimises attacker PnL runs to the
most aggressive corner of the grid — one the oracle's change cap rejects. So
`--regimes` splits the panel at the dates the market changed, and every
constraint must hold in every span: each timing strategy unprofitable (with a
margin for sampling noise), a directionless buyer inside the honest budget, and
the worst one-tick move under the deployed cap. Among the points that survive,
the one cheapest for a directionless buyer wins. That is the frontier the first
parameter set was hand-picked from, made the rule.

THE SIGNALS ARE REBUILT THE WAY THE RUNTIME BUILDS THEM — same 3h grid, same
TWAR window, same 72h mean of trailing TWARs, same 72h quiet median of 3h
windows, same calm level (the TWAR window with the market's routine cut out by
the clock, or the plain window on a market with none), same log-index ratio
formula (see `data.index_history`). Calibrating on a differently-derived
signal would tune a model that is not the one deployed, and the difference
would not show up in any test. The panel is hourly, so a 30-minute routine is
smeared across its hour and seen only on the days the sample lands inside it;
the cut is applied at each row's own clock all the same.

ONE MARKET PER RUN. `--pool` names the market the artifact is for and
`--routine` its scheduled flow (`data.index_history.ROUTINES`: the Aave
mainnet USDC nightly withdrawal, or `none`). The routine the signals are
built with is carried inside them, so every score in the sweep prices the
panel with the same routine the calm level was cut for — the registry's model
for the pool must declare the same one (`tests/test_registry.py`).

    python -m models.calibrate_signal \
        --pool aave-mainnet-usdc --routine aave-mainnet-usdc-nightly \
        --vbi research/data/aave/mainnet/usdc/raw/indices_1h.parquet \
        --irm research/data/aave/mainnet/usdc/raw/irm_regimes.parquet \
        --panel-source research/data/aave/mainnet/usdc/raw \
        --regimes 2026-01-22 2026-05-08 \
        --output models/signal_params_aave_mainnet_usdc.json

    python -m models.calibrate_signal \
        --pool aave-mainnet-usdt --routine none \
        --vbi research/data/aave/mainnet/usdt/raw/indices_1h.parquet \
        --irm research/data/aave/mainnet/usdt/raw/irm_regimes.parquet \
        --panel-source research/data/aave/mainnet/usdt/raw \
        --regimes 2026-01-05 2026-03-07 \
        --output models/signal_params_aave_mainnet_usdt.json

Parquet input needs pyarrow in the dev environment; the Lambda never reads the
panel. A `<name>.manifest.json` beside either input is recorded in the artifact.

HOW THE PARAMETERS WERE CHOSEN IS RECORDED. The artifact's `selection` block says
whether kappa came from the sweep's rule or was pinned on the command line, and
what was typed. To regenerate an artifact, pass its `selection.cli` values back.
Every shipped value must also lie on the sweep grid below, so that a pinned point
is one the sweep scored.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
from collections.abc import Sequence
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

from data.index_history import (
    MEAN_HOURS,
    QUIET_HOURS,
    ROUTINES,
    SPOT_HOURS,
    STEP_HOURS,
    TWAR_HOURS,
    Routine,
    calm_hours,
)
from models.calibrate_aave import read_panel_manifest
from models.signal_premium import OFFER_FLOOR_BAND, SignalParams, worst_one_tick_move

logger = logging.getLogger(__name__)

SECONDS_IN_YEAR = 365 * 24 * 3600

# The term and leverage every signal market runs at. Leverage sets the level at
# which a premium consumes the buyer's whole collateral over the term, so the
# honest-cost half of the sweep is meaningless without it.
TERM_DAYS = 1
LEVERAGE = 8.0

SCHEMA = "kairos.signal_params.v2"

# The sweep grid. The committed artifact's kappas must lie on it (pinned by
# `test_calibrate_signal`): a pinned value the sweep never scored has no
# attacker/honest numbers behind it, and the grid table is the only place those
# are compared side by side.
K_REV_GRID = tuple(float(v) for v in np.round(np.arange(0.0, 1.01, 0.1), 2))
K_MOM_GRID = tuple(float(v) for v in np.round(np.arange(0.0, 1.01, 0.05), 2))


# ── panel -> signals ──────────────────────────────────────────────────

def _read_table(path) -> pd.DataFrame:
    path = Path(path)
    if path.suffix == ".parquet":
        return pd.read_parquet(path)
    return pd.read_csv(path)


def _epoch_seconds(col: pd.Series) -> np.ndarray:
    """Timestamps (naive or tz-aware, strings or datetimes) as int64 seconds.

    pandas >= 3 parses at MICROSECOND resolution; go through an explicit
    datetime64[s] cast rather than dividing, which silently produced a
    1000x-compressed time axis (every window collapsed to zero length).
    """
    ts = pd.to_datetime(col, utc=True).dt.tz_convert(None)
    return ts.to_numpy().astype("datetime64[s]").astype("int64")


def load_panel(vbi_path, irm_path):
    """Hourly (timestamp, log index) plus the IRM parameters live at each row.

    Either input may be CSV or parquet. The index is a RAY, as a string or a
    float; only differences of its log are used, so the scale cancels."""
    d = _read_table(vbi_path).sort_values("timestamp").reset_index(drop=True)
    t = _epoch_seconds(d["timestamp"])
    L = np.log(d["variableBorrowIndex"].astype(float).to_numpy())

    spacing = float(np.median(np.diff(t)))
    if not (1800 <= spacing <= 7200):
        raise ValueError(
            f"panel spacing is {spacing:.0f}s — expected roughly hourly. The "
            "windows below are built in seconds and would be wrong."
        )

    irm = _read_table(irm_path).sort_values("start_timestamp").reset_index(drop=True)
    starts = _epoch_seconds(irm["start_timestamp"])
    at = np.clip(np.searchsorted(starts, t, side="right") - 1, 0, len(irm) - 1)
    return {
        "t": t, "L": L,
        "u_kink": irm["u_kink"].to_numpy()[at],
        "r0": irm["base_rate"].to_numpy()[at],
        "r1": irm["slope1"].to_numpy()[at],
        "r2": irm["slope2"].to_numpy()[at],
    }


def routine_cut_times_vec(t: np.ndarray, routine: Routine) -> tuple[np.ndarray, np.ndarray]:
    """`data.index_history.routine_cut_times` for every row at once."""
    day = t - t % 86400
    start, end = routine.cut_utc
    t_start, t_end = day + start * 60, day + end * 60
    t_start = np.where(t_start > t, t_start - 86400, t_start)
    t_end = np.where(t_end > t, t_end - 86400, t_end)
    return t_start, t_end


def build_signals(panel: dict, routine: Routine | None) -> dict:
    """spot2h / base / mean72h / quiet / calm / calm_spot, exactly as `data.index_history`
    derives them for a market with this `routine` (None: no scheduled flow).

    The runtime samples a 3h grid, averages the trailing TWARs whose endpoints
    land on it, takes the median of the 3h windows tiling the last 72h, and cuts
    the routine's slot out of the base window at two clock-aligned points; here
    the same offsets and clock times are interpolated onto the panel's hourly
    index. Identical construction, different sampling substrate.

    The routine rides along in the result (`sig["routine"]`) so that `quote`
    prices every row inside the same routine's window the calm level was cut
    for; the two cannot be mixed from different markets.
    """
    t, L = panel["t"], panel["L"]
    lat = lambda ts: np.interp(ts, t, L)

    def window_ending_at(offset_h: int, hours: int) -> np.ndarray:
        end = t - offset_h * 3600
        return (lat(end) - lat(end - hours * 3600)) * SECONDS_IN_YEAR / (hours * 3600)

    spot = (L - lat(t - SPOT_HOURS * 3600)) * SECONDS_IN_YEAR / (SPOT_HOURS * 3600)
    base = window_ending_at(0, TWAR_HOURS)
    mean = np.mean([window_ending_at(o, TWAR_HOURS)
                    for o in range(0, MEAN_HOURS + 1, STEP_HOURS)], axis=0)
    quiet = np.median([window_ending_at(o, STEP_HOURS)
                       for o in range(0, QUIET_HOURS, STEP_HOURS)], axis=0)

    # The calm level: the base window's growth minus the growth over the
    # routine's slot, over the hours kept. Where the row sits inside that slot
    # the cut is split across both ends of the window (see `routine_cut_times`).
    # No routine, nothing cut: the calm level is the base window.
    if routine is not None:
        t_start, t_end = routine_cut_times_vec(t, routine)
        whole = t_end > t_start
        cut_growth = np.where(
            whole,
            lat(t_end) - lat(t_start),
            (lat(t_end) - lat(t - TWAR_HOURS * 3600)) + (L - lat(t_start)),
        )
        calm = ((L - lat(t - TWAR_HOURS * 3600) - cut_growth)
                * SECONDS_IN_YEAR / (calm_hours(routine) * 3600))
        # The calm spot (`calm_spot_start`): the last SPOT_HOURS of clock time
        # outside the slot — inside it, the 2h before it; less than 2h past it,
        # the hours since plus the rest from just before it; otherwise the spot.
        #
        # Cut on the panel's own rows, not at the clock: the rows sit at :xx
        # past the hour, so interpolating the index AT 23:00 spreads the row
        # holding the spike's start over the minutes before it, and a 2h
        # average carries 20-40bp of that (the 22h calm level dilutes it to
        # nothing). The runtime reads a block at 23:00 and has no row to
        # smear; here the slot's ends move out to the nearest row outside it,
        # which never holds the spike (it starts at 23:20 at the earliest and
        # is over by 00:40), and the 2h is made up from further back.
        spot_s = SPOT_HOURS * 3600
        last = len(t) - 1
        row_start = t[np.clip(np.searchsorted(t, t_start, side="right") - 1, 0, last)]
        row_end = t[np.clip(np.searchsorted(t, t_end, side="left"), 0, last)]
        since_cut = t - row_end
        calm_spot_growth = np.where(
            ~whole,
            lat(row_start) - lat(row_start - spot_s),
            np.where(
                (t - t_end < spot_s) & (since_cut > 0),
                (lat(row_start) - lat(row_start - (spot_s - since_cut))) + (L - lat(row_end)),
                np.where(t - t_end < spot_s,
                         lat(row_start) - lat(row_start - spot_s),
                         L - lat(t - spot_s)),
            ),
        )
        calm_spot = calm_spot_growth * SECONDS_IN_YEAR / spot_s
    else:
        calm = base
        calm_spot = spot

    # Drop the warm-up: rows whose windows reach back before the panel starts are
    # interpolating against a flat edge, not measuring a rate.
    warm = t > t[0] + (MEAN_HOURS + TWAR_HOURS + STEP_HOURS) * 3600
    out = {k: v[warm] for k, v in panel.items()}
    out.update(spot2h=spot[warm], base=base[warm], mean72h=mean[warm],
               quiet=quiet[warm], calm=calm[warm], calm_spot=calm_spot[warm])
    # The momentum reference: the higher of the two spike-free levels.
    out["ref"] = np.maximum(out["quiet"], out["calm"])
    out["routine"] = routine
    return out


def _subset(sig: dict, mask: np.ndarray) -> dict:
    return {k: (v[mask] if isinstance(v, np.ndarray) else v) for k, v in sig.items()}


def regime_spans(t: np.ndarray, boundaries: Sequence[str]) -> list[tuple[str, np.ndarray]]:
    """Consecutive spans of the panel, split at ISO dates; each labelled by the
    date it starts. Every span must hold at least one row."""
    cuts = sorted(int(pd.Timestamp(b).value // 10**9) for b in boundaries)
    edges = [int(t[0]), *cuts, int(t[-1]) + 1]
    spans = []
    for a, b in zip(edges, edges[1:]):
        mask = (t >= a) & (t < b)
        start = pd.to_datetime(a, unit="s").date()
        if not mask.any():
            raise ValueError(f"regime boundary at {start} leaves an empty span")
        spans.append((f"from_{start}", mask))
    return spans


# ── the model, vectorised over the whole panel ────────────────────────

def routine_guard_spot(sig: dict) -> np.ndarray:
    """The spot the two spot-keyed guards see, row by row — `compute_signal_premium`'s
    routine window, vectorised: inside the routine's window (by each row's own
    timestamp) at most the routine's allowance is shaved off the spot's rise
    above the calm spot; a spot at or below it, or any row outside the window,
    passes through untouched. A market with no routine has no window,
    and every row passes through."""
    routine = sig["routine"]
    if routine is None:
        return sig["spot2h"]
    minute = (sig["t"] // 60) % (24 * 60)
    start, end = routine.window_utc
    active = ((minute >= start) | (minute < end)) if start > end else ((minute >= start) & (minute < end))
    allowance = (np.maximum(sig["r0"] + sig["r1"] + sig["r2"] - sig["ref"], 0.0)
                 * routine.max_minutes / (SPOT_HOURS * 60))
    shave = np.minimum(allowance, np.maximum(sig["spot2h"] - sig["calm_spot"], 0.0))
    return np.where(active, sig["spot2h"] - shave, sig["spot2h"])


def quote(sig: dict, params: SignalParams) -> tuple[np.ndarray, np.ndarray]:
    """Posted up/lo premiums for every row. Mirrors `compute_signal_premium`,
    routine window included (each row is priced at its own clock); the
    composition step is skipped because it is a sub-bp tenor-bump refinement
    at 1 day and identical on both sides of every comparison here."""
    guard_spot = routine_guard_spot(sig)
    rev = sig["base"] - sig["mean72h"]
    mom = guard_spot - sig["ref"]
    up = params.anchor - params.k_rev * rev + params.k_mom * mom
    lo = params.anchor + params.k_rev * rev - params.k_mom * mom
    kink = sig["r0"] + sig["r1"]
    # `reversion_floor`: the strike's gap over the quiet level (capped at the kink
    # rate and at the calm spot) plus the routine's lift on the strike window (`routine_strike_lift_cc`),
    # on top of the anchor.
    routine = sig["routine"]
    if routine is not None:
        allowance = (np.maximum(sig["r0"] + sig["r1"] + sig["r2"] - sig["quiet"], 0.0)
                     * routine.max_minutes / (TWAR_HOURS * 60))
        lift = np.minimum(np.maximum(sig["base"] - sig["calm"], 0.0), allowance)
    else:
        lift = 0.0
    level = np.minimum(np.minimum(sig["quiet"], kink), sig["calm_spot"])
    gap = np.minimum(sig["base"] - (level + lift), sig["r2"])   # signed
    offer = np.minimum(
        np.maximum(sig["mean72h"] - np.maximum(sig["base"], kink), 0.0), sig["r2"],
    )
    # `offer_floor_ramp`: the gap counts in full at or above the kink rate and
    # fades to nothing OFFER_FLOOR_BAND below it.
    offer = offer * np.clip((sig["base"] - (kink - OFFER_FLOOR_BAND)) / OFFER_FLOOR_BAND, 0.0, 1.0)
    up = np.maximum(up, offer)
    lo = np.maximum(lo, params.anchor + gap)
    return np.maximum(up, params.floor_min), np.maximum(lo, params.floor_min)


def realized_forward_rate(sig: dict) -> np.ndarray:
    """The rate a swap opened at each row actually settles against: the realized
    TWAR over the term ahead. NaN where the term runs past the panel."""
    t, L = sig["t"], sig["L"]
    end = t + TERM_DAYS * 24 * 3600
    fwd = (np.interp(end, t, L) - L) * SECONDS_IN_YEAR / (TERM_DAYS * 24 * 3600)
    return np.where(end <= t[-1], fwd, np.nan)


def roc(entry_premium, base, realized, side: str) -> np.ndarray:
    """Buyer return on collateral over one term.

    Collateral is `(base + premium) * T / M` of notional and the payoff is the
    realized-vs-fixed difference over the same T, so the term cancels and the
    return is `M * (move - premium) / (base + premium)`.

    Floored at -100%: the buyer is liquidated and cannot lose more than they
    posted. Capped at `base / (base + premium)` — the pool locked
    `notional * base * T / (M * YEAR)` to back this swap and cannot pay out more
    than that, which as a fraction of the buyer's slightly larger collateral is
    just `base / (base + premium)`, i.e. ~98% at a 4% base and a 10bp premium.

    The cap carries NO factor of M. Leverage scales the buyer's stake and the
    pool's backing identically, so it cancels; including it once made the tail
    eight times too generous, which inflated every measured attack and would have
    calibrated kappa higher than the risk warrants.
    """
    move = (realized - base) if side == "up" else (base - realized)
    r = LEVERAGE * (move - entry_premium) / (base + entry_premium)
    return np.clip(r, -1.0, base / (base + entry_premium))


# ── the two measured attacks ──────────────────────────────────────────

def attack_pnl(sig: dict, up, lo, realized) -> dict:
    """Mean ROC per trade for each timing strategy the flat quote was minable by.

    Reversion timer: when the quote sits above its own trailing mean, take the
    side that wins if it reverts down (BUY_FLOATING, priced by `lo`).
    Momentum sniper: when spot has run above the stale quote, buy fixed.
    Both mirrored for the opposite sign.

    The sniper keys on spot versus the STRIKE, not versus the reference the
    engine prices momentum against: that is what a trader sees, and under a
    scheduled spike it is exactly the trade the strike reference over-charged and
    the calm one must still leave unprofitable.
    """
    ok = np.isfinite(realized)
    rev, mom = sig["base"] - sig["mean72h"], sig["spot2h"] - sig["base"]
    base = sig["base"]
    out = {}
    for name, mask, side, prem in (
        ("reversion_hi", ok & (rev > 0.0010), "lo", lo),    # quote rich -> fade down
        ("reversion_lo", ok & (rev < -0.0010), "up", up),   # quote cheap -> fade up
        ("momentum_hi", ok & (mom > 0.0010), "up", up),     # spot leads -> buy fixed
        ("momentum_lo", ok & (mom < -0.0010), "lo", lo),
    ):
        r = roc(prem[mask], base[mask], realized[mask], side)
        out[name] = {"trades": int(mask.sum()),
                     "mean_roc": float(np.mean(r)) if mask.sum() else 0.0,
                     "win_rate": float(np.mean(r > 0)) if mask.sum() else 0.0}
    out["worst_mean_roc"] = max(v["mean_roc"] for k, v in out.items() if k != "worst_mean_roc")
    return out


def honest_cost(sig: dict, up, lo, realized) -> dict:
    """What the same kappa costs a user who is not timing anything.

    SCORED ON REALIZED OUTCOMES, not on a threshold crossing. An earlier version
    counted hours where a premium reached `base/(M-1)` — the level at which the
    fee consumes the buyer's whole collateral over the term with no rate move —
    and called those "unusable". Measured against what actually happened, that
    label was wrong, and wrong in OPPOSITE directions on the two sides: crossing
    it on the bid meant a median outcome of −100%, while crossing it on the offer
    was mean +27% ROC, because the expensive side is the side the signal marks as
    more LIKELY to win and the offer's kappa terms under-price that edge rather
    than over-pricing it. A metric that scores a near-certain loss and a
    positive-expectancy lottery as the same cost cannot select kappa.

    So the cost axis is the buyer's realized return, per side. `full_collateral`
    is kept as a secondary diagnostic under a name that says only what it
    measures. `beyond_reach` is the usability question asked honestly: how often
    the premium demands a favourable move larger than 95% of days actually
    deliver — punitive on either side, whatever the expectancy.
    """
    ok = np.isfinite(realized)
    base = sig["base"]
    move_p95 = float(np.quantile(np.abs(realized[ok] - base[ok]), 0.95))

    out = {}
    for tag, prem, side in (("up", up, "up"), ("lo", lo, "lo")):
        r = roc(prem[ok], base[ok], realized[ok], side)
        out[f"mean_roc_{tag}"] = float(np.mean(r))
        out[f"win_rate_{tag}"] = float(np.mean(r > 0))
        out[f"ruin_rate_{tag}"] = float(np.mean(r < -0.9))
        out[f"beyond_reach_{tag}"] = float(np.mean(prem > move_p95))
        out[f"full_collateral_{tag}"] = float(np.mean(prem >= base / (LEVERAGE - 1.0)))

    # One scalar for the selection: the return to a user who picks a direction
    # without an edge, i.e. the average of the two sides.
    out["honest_mean_roc"] = 0.5 * (out["mean_roc_up"] + out["mean_roc_lo"])
    out["honest_ruin_rate"] = 0.5 * (out["ruin_rate_up"] + out["ruin_rate_lo"])
    out["beyond_reach_either"] = float(np.mean((up > move_p95) | (lo > move_p95)))
    out["move_p95_bp"] = move_p95 * 1e4
    out["median_spread_bp"] = float(np.median(up + lo) * 1e4)
    return out


def _live_irm(sig: dict) -> dict:
    """The curve in force at the panel's last row — what a post today moves along."""
    return dict(r0=float(sig["r0"][-1]), r1=float(sig["r1"][-1]), r2=float(sig["r2"][-1]))


def sweep(sig: dict, k_revs, k_moms, anchor: float, floor_min: float,
          regimes: Sequence[str] = ()) -> pd.DataFrame:
    """Every grid point scored on the pooled panel and, when `regimes` is given,
    on each span separately (`worst_attack_roc__<span>`, `honest_mean_roc__<span>`).
    `one_tick_move_apy` is the worst single-post move at the live curve.
    """
    rows = []
    realized = realized_forward_rate(sig)
    spans = regime_spans(sig["t"], regimes) if regimes else []
    live = _live_irm(sig)
    for kr in k_revs:
        for km in k_moms:
            p = SignalParams(anchor=anchor, k_rev=kr, k_mom=km, floor_min=floor_min)
            up, lo = quote(sig, p)
            a, h = attack_pnl(sig, up, lo, realized), honest_cost(sig, up, lo, realized)
            row = {"k_rev": kr, "k_mom": km,
                   "worst_attack_roc": a["worst_mean_roc"],
                   **{f"atk_{k}": v["mean_roc"] for k, v in a.items()
                      if isinstance(v, dict)},
                   **h,
                   "one_tick_move_apy": worst_one_tick_move(p, **live)}
            for label, m in spans:
                s = _subset(sig, m)
                row[f"worst_attack_roc__{label}"] = attack_pnl(s, up[m], lo[m], realized[m])["worst_mean_roc"]
                row[f"honest_mean_roc__{label}"] = honest_cost(s, up[m], lo[m], realized[m])["honest_mean_roc"]
            rows.append(row)
    return pd.DataFrame(rows)


def choose(grid: pd.DataFrame, min_honest_roc: float, max_attack_roc: float,
           max_one_tick_move: float | None) -> pd.Series:
    """The grid point cheapest for a directionless buyer among those that defend
    everywhere.

    Feasible means: every timing strategy's mean ROC at or below
    `max_attack_roc` in every regime AND pooled, a directionless buyer at or
    above `min_honest_roc` in every regime AND pooled, and a worst one-tick move
    the deployed change cap clears. Ties go to the smaller kappas, which distort
    honest quotes least. Raises rather than returning the least-bad point.
    """
    worst_cols = [c for c in grid.columns if c.startswith("worst_attack_roc")]
    honest_cols = [c for c in grid.columns if c.startswith("honest_mean_roc")]
    ok = grid[(grid[worst_cols] <= max_attack_roc).all(axis=1)
              & (grid[honest_cols] >= min_honest_roc).all(axis=1)]
    if max_one_tick_move is not None:
        ok = ok[ok.one_tick_move_apy <= max_one_tick_move]
    if ok.empty:
        raise ValueError(
            f"no (k_rev, k_mom) keeps every timing strategy at or below "
            f"{max_attack_roc:+.0%} mean ROC while leaving a directionless buyer above "
            f"{min_honest_roc:.0%} in every regime at {LEVERAGE:g}x"
            + (f" with a one-tick move under {max_one_tick_move:.0%}" if max_one_tick_move else "")
            + ". Either loosen a budget, lower the leverage this market runs at, or "
            "accept that the defence and the market are not compatible here."
        )
    keys, order = ["honest_mean_roc", "k_rev", "k_mom"], [False, True, True]
    return ok.sort_values(keys, ascending=order).iloc[0]


# ── artifact ──────────────────────────────────────────────────────────

def _sha256(path) -> str | None:
    p = Path(path)
    if not p.is_file():
        return None
    return "sha256:" + hashlib.sha256(p.read_bytes()).hexdigest()


def routine_record(routine: Routine | None) -> dict | None:
    """The routine as the artifact records it — its numbers, not its name, so
    the record still says what was cut if the named routine is ever retuned."""
    if routine is None:
        return None
    return {"cut_utc": list(routine.cut_utc), "window_utc": list(routine.window_utc),
            "max_minutes": routine.max_minutes}


def build_artifact(params: SignalParams, sig: dict, panel_paths: dict,
                   diagnostics: dict, selection: dict, *, pool: str,
                   source: str) -> dict:
    art = {
        "schema": SCHEMA,
        "pool": pool,
        "side": "borrow",
        "term_days": TERM_DAYS,
        "leverage": LEVERAGE,
        "params": asdict(params),
        # How `params` were arrived at: the sweep's rule or a hand pin, plus what
        # was typed. Provenance, not content — deliberately outside the hash.
        "selection": selection,
        "panel": {
            # File NAMES plus where they live, not the paths this run happened to
            # read. A committed artifact recording someone's temp directory is not
            # a provenance record — the next person cannot re-run it.
            **{k: Path(v).name for k, v in panel_paths.items()},
            "source": source,
            # Which bytes were read, and the research pipeline's receipt for them
            # (`<name>.manifest.json`, whitelisted by `read_panel_manifest`). Kept
            # OUT of the content hash, as in `calibrate_aave`: that hash answers
            # "same numbers?", these answer "same data?".
            "sha256": {k: _sha256(v) for k, v in panel_paths.items()},
            "manifests": {k: m for k, v in panel_paths.items()
                          if (m := read_panel_manifest(v))},
            "rows": int(len(sig["t"])),
            "from": str(pd.to_datetime(sig["t"][0], unit="s")),
            "to": str(pd.to_datetime(sig["t"][-1], unit="s")),
        },
        # The scheduled flow the signals were built with (`data.index_history.
        # Routine`), or null. Provenance beside `selection`: the registry's model
        # for this pool must declare the same routine, and the test that checks
        # it reads this record.
        "routine": routine_record(sig["routine"]),
        "diagnostics": diagnostics,
        "calibrated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
    }
    art["content_hash"] = _hash(art)
    return art


def _hash(art: dict) -> str:
    """Hash the calibration CONTENT — the parameters and the panel they came
    from — independent of `calibrated_at`, so re-running on the same inputs
    reproduces the same hash.

    `selection`, `routine`, `diagnostics` and the panel's file hashes and
    manifests are outside it on purpose: they describe how the parameters were
    chosen, what the signals were built with, what they scored and which bytes
    were read, not what the Lambda prices on. Recording provenance on an
    existing artifact therefore keeps its hash."""
    payload = {k: art[k] for k in ("schema", "pool", "side", "term_days",
                                   "leverage", "params")}
    payload["panel_rows"] = art["panel"]["rows"]
    payload["panel_span"] = [art["panel"]["from"], art["panel"]["to"]]
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(canonical.encode()).hexdigest()


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pool", required=True, metavar="NAME",
                    help="the market the artifact is for, e.g. aave-mainnet-usdt")
    ap.add_argument("--routine", required=True, choices=sorted(ROUTINES),
                    help="the market's scheduled flow (data.index_history.ROUTINES), "
                         "or none; the registry's model for the pool must declare the same")
    ap.add_argument("--vbi", required=True, help="hourly variableBorrowIndex panel (.parquet or .csv)")
    ap.add_argument("--irm", required=True, help="IRM regime history (.parquet or .csv)")
    ap.add_argument("--output", required=True, help="the artifact to write (models/signal_params_<pool>.json)")
    ap.add_argument("--panel-source", required=True,
                    help="where the panel files live in the repo, recorded in the artifact")
    # Defaults are the shipped values, so the artifact regenerates from its own
    # `selection.cli` record without a second copy of the numbers living here.
    ap.add_argument("--anchor", type=float, default=SignalParams().anchor)
    ap.add_argument("--floor-min", type=float, default=SignalParams().floor_min)
    # Carried into the artifact, never swept: the panel has no base-rate ring, so
    # the strike error it tolerates is a runtime term (models.signal_premium).
    ap.add_argument("--strike-error-tolerance", type=float,
                    default=SignalParams().strike_error_tolerance)
    ap.add_argument("--k-rev", type=float, default=None,
                    help="pin k_rev instead of choosing from the sweep (with --k-mom)")
    ap.add_argument("--k-mom", type=float, default=None)
    ap.add_argument("--regimes", nargs="*", default=[], metavar="YYYY-MM-DD",
                    help="dates where the market changed character; every constraint "
                         "must hold in every span they cut")
    ap.add_argument("--min-honest-roc", type=float, default=-0.30,
                    help="worst acceptable mean realized ROC for a directionless "
                         "buyer (negative by design: the drag funds LPs)")
    ap.add_argument("--max-attack-roc", type=float, default=-0.01,
                    help="every timing strategy's mean ROC must sit at or below this "
                         "in every regime — a margin under zero, against sampling noise")
    ap.add_argument("--max-one-tick-move", type=float, default=0.20,
                    help="the deployed oracle's maxRateChangeWad as a fraction; a point "
                         "whose worst one-tick move exceeds it cannot land a guard in "
                         "one post and is excluded")
    ap.add_argument("--sweep-only", action="store_true",
                    help="print the grid and exit without writing an artifact")
    args = ap.parse_args()
    if (args.k_rev is None) != (args.k_mom is None):
        ap.error("--k-rev and --k-mom must be pinned together, or neither")
    pinned = args.k_rev is not None

    routine = ROUTINES[args.routine]
    panel = load_panel(args.vbi, args.irm)
    sig = build_signals(panel, routine)
    logger.info("%s (routine: %s): %d rows, %s -> %s", args.pool, args.routine, len(sig["t"]),
                pd.to_datetime(sig["t"][0], unit="s").date(),
                pd.to_datetime(sig["t"][-1], unit="s").date())
    if not args.regimes and not pinned:
        logger.warning(
            "no --regimes: selecting on the pooled panel. A regime that is a small "
            "share of the rows is averaged away here; pass the dates where the "
            "market changed character."
        )

    grid = sweep(sig, K_REV_GRID, K_MOM_GRID, args.anchor, args.floor_min, args.regimes)
    pd.set_option("display.width", 250)
    logger.info("\n%s", grid.to_string(index=False, float_format=lambda v: f"{v:.4f}"))

    if args.sweep_only:
        return

    if pinned:
        kr, km = args.k_rev, args.k_mom
    else:
        try:
            best = choose(grid, args.min_honest_roc, args.max_attack_roc, args.max_one_tick_move)
        except ValueError as e:
            raise SystemExit(str(e)) from None
        kr, km = float(best.k_rev), float(best.k_mom)

    params = SignalParams(anchor=args.anchor, k_rev=kr, k_mom=km, floor_min=args.floor_min,
                          strike_error_tolerance=args.strike_error_tolerance)
    up, lo = quote(sig, params)
    realized = realized_forward_rate(sig)
    spans = regime_spans(sig["t"], args.regimes) if args.regimes else []
    diagnostics = {
        "attacks": attack_pnl(sig, up, lo, realized),
        "honest": honest_cost(sig, up, lo, realized),
        "one_tick_move_apy": worst_one_tick_move(params, **_live_irm(sig)),
        "regimes": {
            label: {"rows": int(m.sum()),
                    "attacks": attack_pnl(_subset(sig, m), up[m], lo[m], realized[m]),
                    "honest": honest_cost(_subset(sig, m), up[m], lo[m], realized[m])}
            for label, m in spans
        },
    }
    selection = {
        "method": "pinned" if pinned else "sweep",
        # What was typed — enough to regenerate this artifact from its own record.
        "cli": {"pool": args.pool, "routine": args.routine,
                "anchor": args.anchor, "floor_min": args.floor_min,
                "strike_error_tolerance": args.strike_error_tolerance,
                "k_rev": kr, "k_mom": km,
                "regimes": list(args.regimes),
                "min_honest_roc": args.min_honest_roc,
                "max_attack_roc": args.max_attack_roc,
                "max_one_tick_move": args.max_one_tick_move},
        "grid": {"k_rev": [K_REV_GRID[0], K_REV_GRID[-1], round(K_REV_GRID[1] - K_REV_GRID[0], 4)],
                 "k_mom": [K_MOM_GRID[0], K_MOM_GRID[-1], round(K_MOM_GRID[1] - K_MOM_GRID[0], 4)]},
    }
    art = build_artifact(params, sig, {"vbi": str(args.vbi), "irm": str(args.irm)},
                         diagnostics, selection, pool=args.pool, source=args.panel_source)
    Path(args.output).write_text(json.dumps(art, indent=2))
    logger.info("\nchose k_rev=%.2f k_mom=%.2f -> %s (%s)", kr, km,
                args.output, art["content_hash"])


if __name__ == "__main__":
    main()
