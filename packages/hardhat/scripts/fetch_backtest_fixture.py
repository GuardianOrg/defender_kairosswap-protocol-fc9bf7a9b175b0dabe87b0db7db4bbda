#!/usr/bin/env python3
"""
Fetch historical rates from DefiLlama and format as a Foundry-readable JSON fixture.

Output format is designed for direct parsing via Foundry's stdJson:
- Flat arrays of uint256 (decimal strings) for timestamps and rates
- Per-tenor realized TWAR arrays (computed from the same rate series)

The resulting JSON is consumed by test-foundry/OnchainRateModelBacktest.t.sol,
which replays the rates through the actual OnchainRateModel contract — NO
reimplementation of the CIR math in Python.

Usage:
    python fetch_backtest_fixture.py \\
        --pool-id 7e0661bf-8cf3-45e6-9424-31916d4c7b84 \\
        --name aave_usdc_base \\
        --days 365 \\
        --out test-foundry/fixtures/backtest_aave_usdc.json

The script is completely standalone (no dependencies on the lambda package),
so it can run in CI or locally with just `pip install requests`.
"""

import argparse
import json
import math
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Tuple

try:
    import requests
except ImportError:
    print("Missing dependency: pip install requests", file=sys.stderr)
    sys.exit(1)


DEFILLAMA_URL = "https://yields.llama.fi/chart/{pool_id}"
DEFILLAMA_LEND_BORROW_URL = "https://yields.llama.fi/lendBorrow"

# Tenor buckets in seconds (must match the contract's configured tenors)
DEFAULT_TENORS = [
    7 * 86400,    # 7d
    14 * 86400,   # 14d
    30 * 86400,   # 30d
    60 * 86400,   # 60d
    90 * 86400,   # 90d
    180 * 86400,  # 180d
    365 * 86400,  # 365d
]

WAD = 10**18
SECONDS_PER_DAY = 86400


def fetch_current_borrow_rate(pool_id: str) -> float | None:
    """
    Fetch the current borrow APY (apyBaseBorrow) for a pool from the
    DefiLlama /lendBorrow endpoint. Used to scale historical supply rates
    into approximate historical borrow rates.

    This mirrors what the production pricing lambda does
    (packages/lambdas/pricing_oracle/data/defillama.py::fetch_current_borrow_rate).
    """
    print(f"Fetching current borrow rate from {DEFILLAMA_LEND_BORROW_URL}", file=sys.stderr)
    try:
        resp = requests.get(DEFILLAMA_LEND_BORROW_URL, timeout=30)
        resp.raise_for_status()
        data = resp.json()
        if not isinstance(data, list):
            return None
        for entry in data:
            if entry.get("pool") == pool_id:
                val = entry.get("apyBaseBorrow")
                if isinstance(val, (int, float)) and val > 0:
                    return float(val)
                return None
    except Exception as exc:
        print(f"WARN: /lendBorrow lookup failed: {exc}", file=sys.stderr)
    return None


def fetch_pool_history(pool_id: str, rate_mode: str = "borrow") -> List[Tuple[int, float]]:
    """
    Fetch historical borrow-rate observations for a lending pool.

    DefiLlama's free /chart endpoint only exposes the supply APY (apyBase).
    To approximate the borrow rate, we:
      1. Pull the full historical supply-APY series
      2. Query /lendBorrow for the *current* supply:borrow ratio
      3. Scale every historical supply observation by that ratio

    This mirrors exactly what packages/lambdas/pricing_oracle runs in
    production (see handler.py — "Scale DefiLlama supply->borrow").
    The assumption is that the utilization curve is stable enough that
    today's ratio is representative over the lookback window.

    Returns (timestamp_unix, borrow_apy_pct) tuples sorted chronologically.
    """
    url = DEFILLAMA_URL.format(pool_id=pool_id)
    print(f"Fetching {url}", file=sys.stderr)
    response = requests.get(url, timeout=30)
    response.raise_for_status()
    payload = response.json()

    if payload.get("status") != "success":
        raise RuntimeError(f"DefiLlama returned non-success status: {payload.get('status')}")

    points = payload.get("data", [])
    if not points:
        raise RuntimeError(f"No data returned for pool {pool_id}")

    supply_series: List[Tuple[int, float]] = []
    for point in points:
        ts_raw = point.get("timestamp")
        if isinstance(ts_raw, str):
            ts = int(datetime.fromisoformat(ts_raw.replace("Z", "+00:00")).timestamp())
        else:
            ts = int(ts_raw)

        apy = point.get("apyBase")
        if apy is None or apy == 0:
            apy = point.get("apy", 0.0)
        if apy is None:
            continue

        supply_series.append((ts, float(apy)))

    supply_series.sort(key=lambda p: p[0])
    if not supply_series:
        return []

    if rate_mode == "supply":
        print("Using raw supply APY (rate_mode=supply)", file=sys.stderr)
        return supply_series

    # Scale supply -> borrow using the current ratio from /lendBorrow
    latest_supply = supply_series[-1][1]
    current_borrow = fetch_current_borrow_rate(pool_id)

    if current_borrow is not None and latest_supply > 0:
        ratio = current_borrow / latest_supply
        print(
            f"Scaled supply->borrow with ratio={ratio:.3f}x "
            f"(current borrow={current_borrow:.2f}% / supply={latest_supply:.2f}%)",
            file=sys.stderr,
        )
        return [(ts, apy * ratio) for ts, apy in supply_series]

    print(
        "WARN: no /lendBorrow data for this pool; falling back to raw supply APY.",
        file=sys.stderr,
    )
    return supply_series


def pct_to_wad(pct: float) -> int:
    """Convert a percentage (e.g., 5.2 for 5.2%) to WAD int (5.2e16)."""
    # pct=5.2 → 0.052 in decimal → 0.052 * 1e18 = 5.2e16
    return int(round(pct / 100.0 * WAD))


def compute_realized_twars(
    observations: List[Tuple[int, float]],
    tenors_seconds: List[int],
) -> Dict[int, List[int]]:
    """
    For each observation at timestamp t, compute the realized time-weighted
    average rate over [t, t + tenor] by averaging the observed rates in that
    window. Tenors where we don't have enough forward data get -1 as a sentinel.
    """
    n = len(observations)
    timestamps = [o[0] for o in observations]
    rates_wad = [pct_to_wad(o[1]) for o in observations]

    result: Dict[int, List[int]] = {}
    for tenor in tenors_seconds:
        twars: List[int] = []
        for i in range(n):
            target_end = timestamps[i] + tenor
            # Find end index j such that timestamps[j] >= target_end
            j = i
            while j < n and timestamps[j] < target_end:
                j += 1
            if j >= n:
                # Not enough forward data — sentinel
                twars.append(-1)
                continue
            # Average rates over [i, j]
            window = rates_wad[i:j+1]
            if not window:
                twars.append(rates_wad[i])
                continue
            twars.append(sum(window) // len(window))
        result[tenor] = twars
    return result


def build_fixture(
    name: str,
    pool_id: str,
    observations: List[Tuple[int, float]],
    tenors_seconds: List[int],
    initial_theta_wad: int,
    initial_sigma_wad: int,
    kappa_wad: int,
) -> dict:
    """
    Assemble the JSON fixture in a flat shape for stdJson parsing.

    Layout (Foundry-friendly — all primitive arrays at top level):
      name: str
      poolId: str
      count: uint
      timestamps: uint[]
      rates: uint[]      (WAD)
      tenors: uint[]     (seconds)
      realizedTwars_<tenor>: int[]  (WAD, -1 where we ran out of future data)
      initialThetaWad, initialSigmaWad, kappaWad: uint (seed params)
    """
    timestamps = [o[0] for o in observations]
    rates_wad = [pct_to_wad(o[1]) for o in observations]
    realized = compute_realized_twars(observations, tenors_seconds)

    tenor_keys = ["realized_7d", "realized_14d", "realized_30d", "realized_60d",
                  "realized_90d", "realized_180d", "realized_365d"]

    # dtSeconds is approximate — DefiLlama data is daily
    dt_seconds = 86400
    if len(timestamps) >= 2:
        dt_seconds = timestamps[1] - timestamps[0]

    fixture = {
        "name": name,
        "poolId": pool_id,
        "count": len(observations),
        "initialThetaWad": initial_theta_wad,
        "initialSigmaWad": initial_sigma_wad,
        "kappaWad": kappa_wad,
        "dtSeconds": dt_seconds,
        "timestamps": timestamps,
        "rates": rates_wad,
        "tenors": tenors_seconds,
    }
    for key, tenor in zip(tenor_keys, tenors_seconds):
        fixture[key] = realized[tenor]

    return fixture


def compute_initial_seed(rates_wad: List[int]) -> Tuple[int, int]:
    """
    Compute sensible initial theta and sigma from the first ~30 observations
    so the EWMA accumulators start with reasonable values (no cold-start bias).
    """
    seed_window = rates_wad[: min(30, len(rates_wad))]
    if not seed_window:
        return 0, 0
    mean = sum(seed_window) // len(seed_window)

    # Sample std dev, keeping WAD scale
    if len(seed_window) > 1:
        var_sum = sum((r - mean) ** 2 for r in seed_window) // len(seed_window)
        sigma = int(math.isqrt(var_sum))
    else:
        sigma = 0

    return mean, sigma


def main():
    parser = argparse.ArgumentParser(description="Fetch DefiLlama rate history for Foundry backtest")
    parser.add_argument("--pool-id", required=True, help="DefiLlama pool UUID")
    parser.add_argument("--name", required=True, help="Fixture name (e.g. aave_usdc_base)")
    parser.add_argument("--days", type=int, default=365, help="Number of days of history to keep")
    parser.add_argument("--out", required=True, help="Output JSON path")
    parser.add_argument("--kappa-wad", type=int, default=2 * WAD,
                        help="Initial kappa in WAD (default 2e18 = 2.0/yr)")
    parser.add_argument("--rate-mode", choices=["borrow", "supply"], default="borrow",
                        help="'borrow' scales supply APY by current borrow/supply ratio from /lendBorrow; "
                             "'supply' uses raw supply APY (useful when /lendBorrow is unavailable or "
                             "for pools without a borrow side like staking)")
    args = parser.parse_args()

    observations = fetch_pool_history(args.pool_id, rate_mode=args.rate_mode)
    if not observations:
        raise RuntimeError("No observations fetched")

    # Trim to last N days
    cutoff = observations[-1][0] - args.days * SECONDS_PER_DAY
    observations = [o for o in observations if o[0] >= cutoff]

    print(f"Using {len(observations)} observations from "
          f"{datetime.fromtimestamp(observations[0][0], tz=timezone.utc)} to "
          f"{datetime.fromtimestamp(observations[-1][0], tz=timezone.utc)}", file=sys.stderr)

    initial_rates_wad = [pct_to_wad(o[1]) for o in observations]
    initial_theta, initial_sigma = compute_initial_seed(initial_rates_wad)

    print(f"Seed: theta={initial_theta/WAD*100:.2f}%, sigma={initial_sigma/WAD*100:.2f}%",
          file=sys.stderr)

    fixture = build_fixture(
        name=args.name,
        pool_id=args.pool_id,
        observations=observations,
        tenors_seconds=DEFAULT_TENORS,
        initial_theta_wad=initial_theta,
        initial_sigma_wad=initial_sigma,
        kappa_wad=args.kappa_wad,
    )

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w") as f:
        json.dump(fixture, f, indent=2)
    print(f"Wrote fixture to {out_path} ({len(observations)} observations, "
          f"{len(DEFAULT_TENORS)} tenors)", file=sys.stderr)


if __name__ == "__main__":
    main()
