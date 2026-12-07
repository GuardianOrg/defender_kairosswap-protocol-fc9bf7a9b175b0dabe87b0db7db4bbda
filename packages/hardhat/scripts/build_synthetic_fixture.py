#!/usr/bin/env python3
"""
Generate a synthetic CIR rate series for deterministic backtest fixtures.

The output file is committed to the repo and consumed by the Foundry
backtest test. This lets CI run the backtest without network access.

The CIR process is: dr = κ(θ - r)dt + σ√r dW, simulated via Euler-Maruyama.

Usage:
    python build_synthetic_fixture.py --out test-foundry/fixtures/backtest_synth.json
"""

import argparse
import json
import math
import random
import sys
from pathlib import Path
from typing import Dict, List

WAD = 10**18
SECONDS_PER_DAY = 86400

DEFAULT_TENORS = [
    7 * 86400,
    14 * 86400,
    30 * 86400,
    60 * 86400,
    90 * 86400,
    180 * 86400,
    365 * 86400,
]


def simulate_cir(
    r0: float,
    kappa: float,
    theta: float,
    sigma: float,
    num_steps: int,
    dt_years: float,
    seed: int,
) -> List[float]:
    """Simulate a CIR path. Returns rates as floats (decimal, e.g. 0.05 = 5%)."""
    rng = random.Random(seed)
    rates = [r0]
    r = r0
    for _ in range(num_steps - 1):
        r = max(r, 1e-8)
        # Box-Muller
        u1, u2 = rng.random(), rng.random()
        z = math.sqrt(-2 * math.log(u1)) * math.cos(2 * math.pi * u2)
        drift = kappa * (theta - r) * dt_years
        diffusion = sigma * math.sqrt(r) * math.sqrt(dt_years) * z
        r = max(r + drift + diffusion, 1e-8)
        rates.append(r)
    return rates


def compute_realized_twars(
    rates_wad: List[int],
    timestamps: List[int],
    tenors_seconds: List[int],
) -> Dict[int, List[int]]:
    n = len(rates_wad)
    result: Dict[int, List[int]] = {}
    for tenor in tenors_seconds:
        twars: List[int] = []
        for i in range(n):
            target_end = timestamps[i] + tenor
            j = i
            while j < n and timestamps[j] < target_end:
                j += 1
            if j >= n:
                twars.append(-1)
                continue
            window = rates_wad[i:j + 1]
            twars.append(sum(window) // len(window))
        result[tenor] = twars
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--days", type=int, default=365)
    parser.add_argument("--dt-hours", type=int, default=24, help="Time step in hours")
    parser.add_argument("--theta", type=float, default=0.05, help="Long-run mean (decimal)")
    parser.add_argument("--kappa", type=float, default=2.0, help="Mean reversion (per year)")
    parser.add_argument("--sigma", type=float, default=0.15, help="Volatility coefficient")
    parser.add_argument("--r0", type=float, default=0.05, help="Starting rate")
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    # Feller condition check
    if 2 * args.kappa * args.theta <= args.sigma ** 2:
        print(f"WARN: Feller condition violated (2κθ={2*args.kappa*args.theta:.4f} "
              f"<= σ²={args.sigma**2:.4f}). Rate can hit zero.", file=sys.stderr)

    dt_seconds = args.dt_hours * 3600
    total_seconds = args.days * SECONDS_PER_DAY
    num_steps = total_seconds // dt_seconds
    dt_years = dt_seconds / (365 * SECONDS_PER_DAY)

    rates_decimal = simulate_cir(
        r0=args.r0,
        kappa=args.kappa,
        theta=args.theta,
        sigma=args.sigma,
        num_steps=num_steps,
        dt_years=dt_years,
        seed=args.seed,
    )

    # Start at epoch-ish timestamp to be deterministic
    start_ts = 1_700_000_000
    timestamps = [start_ts + i * dt_seconds for i in range(num_steps)]
    rates_wad = [int(r * WAD) for r in rates_decimal]

    # Seed from first 30 observations
    seed_window = rates_wad[:30]
    mean = sum(seed_window) // len(seed_window)
    var_sum = sum((r - mean) ** 2 for r in seed_window) // len(seed_window)
    sigma_seed = int(math.isqrt(var_sum))

    print(f"Generated {num_steps} steps @ {args.dt_hours}h", file=sys.stderr)
    print(f"Rate range: {min(rates_decimal)*100:.2f}% - {max(rates_decimal)*100:.2f}%",
          file=sys.stderr)
    print(f"Seed: theta={mean/WAD*100:.2f}%, sigma={sigma_seed/WAD*100:.2f}%",
          file=sys.stderr)

    realized = compute_realized_twars(rates_wad, timestamps, DEFAULT_TENORS)

    # Foundry's stdJson parses flat top-level arrays cleanest. We emit one
    # separate key per tenor instead of a nested 2D array.
    tenor_keys = ["realized_7d", "realized_14d", "realized_30d", "realized_60d",
                  "realized_90d", "realized_180d", "realized_365d"]

    fixture = {
        "name": f"synth_cir_{args.seed}",
        "poolId": "synthetic",
        "count": num_steps,
        "initialThetaWad": mean,
        "initialSigmaWad": sigma_seed,
        "kappaWad": int(args.kappa * WAD),
        "dtSeconds": dt_seconds,
        "timestamps": timestamps,
        "rates": rates_wad,
        "tenors": DEFAULT_TENORS,
    }
    for key, tenor in zip(tenor_keys, DEFAULT_TENORS):
        fixture[key] = realized[tenor]

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w") as f:
        json.dump(fixture, f, indent=2)
    print(f"Wrote {out_path}", file=sys.stderr)


if __name__ == "__main__":
    main()
