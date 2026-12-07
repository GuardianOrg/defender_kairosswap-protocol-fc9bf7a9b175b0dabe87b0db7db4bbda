#!/usr/bin/env python3
"""
Replay u_incept + bid/offer at past block heights — postmortem helper.

Usage:
    python scripts/replay_u_incept.py
    python scripts/replay_u_incept.py --hours-back 0 12 24 36

For each anchor (hours-ago from chain head), fetches mainnet Aave V3 USDC
utilization over the preceding 12 hourly samples, averages → u_incept,
buckets, and computes baseRate (APY) + per-tenor up/lo/bid/offer.

Reads ETH_NODE_URL_MAINNET from .env.local. No AWS access required.
"""
from __future__ import annotations

import argparse
import math
import os
import sys
from pathlib import Path

from dotenv import load_dotenv

LAMBDA_DIR = Path(__file__).resolve().parents[1]
load_dotenv(LAMBDA_DIR / ".env.local")
sys.path.insert(0, str(LAMBDA_DIR))

from web3 import Web3

from data.aave_live import (
    AAVE_DEPLOYMENTS,
    fetch_irm_params,
    fetch_u_incept,
)
from models.risk_premium import compute_risk_premiums, load_premium_table

# Mainnet shortcuts for this replay script. The lambda resolves these per-market
# via AAVE_DEPLOYMENTS[network] + the config row's marketId; this debug tool is
# mainnet-USDC-only, so it pins them here.
_MAINNET = AAVE_DEPLOYMENTS["mainnet"]
AAVE_V3_POOL = _MAINNET["pool"]
AAVE_V3_DATA_PROVIDER = _MAINNET["data_provider"]
SOURCE_BLOCKS_PER_HOUR = _MAINNET["blocks_per_hour"]
USDC_ASSET = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"  # mainnet USDC


def fetch_u_incept_at(w3: Web3, head_block: int, hours: int = 12) -> float:
    """The lambda's u_incept read, anchored at an arbitrary head block."""
    return fetch_u_incept(
        w3, AAVE_V3_POOL, AAVE_V3_DATA_PROVIDER, USDC_ASSET,
        hours=hours, blocks_per_hour=SOURCE_BLOCKS_PER_HOUR, head_block=head_block,
    ).u_incept


def base_rate(u: float, u_kink: float, slope1: float, slope2: float, r0: float = 0.0):
    """Aave V3 IRM piecewise-linear borrow rate. Returns (apr, apy)."""
    if u <= u_kink:
        apr = r0 + (u / u_kink) * slope1
    else:
        apr = r0 + slope1 + ((u - u_kink) / (1.0 - u_kink)) * slope2
    apy = math.exp(apr) - 1.0
    return apr, apy


def x_norm(u: float, u_kink: float) -> float:
    diff = u - u_kink
    return diff / (1.0 - u_kink) if u >= u_kink else diff / u_kink


def main():
    parser = argparse.ArgumentParser(description=__doc__.strip())
    parser.add_argument(
        "--hours-back", type=int, nargs="+", default=[0, 12, 24],
        help="Hours-ago anchors (default: 0 12 24)",
    )
    args = parser.parse_args()

    rpc = os.environ.get("ETH_NODE_URL_MAINNET", "")
    if not rpc:
        raise SystemExit("ETH_NODE_URL_MAINNET missing — check .env.local")

    w3 = Web3(Web3.HTTPProvider(rpc))
    head = w3.eth.block_number
    irm = fetch_irm_params(w3, AAVE_V3_POOL, USDC_ASSET)
    mu = load_premium_table()

    print(f"head block .... {head}")
    print(
        f"IRM ........... u_kink={irm.u_kink:.4f}  "
        f"slope1={irm.slope1*100:.2f}%  slope2={irm.slope2*100:.2f}%  "
        f"strategy={irm.irm_address[:10]}..",
    )
    print()

    for hb in args.hours_back:
        anchor = head - hb * SOURCE_BLOCKS_PER_HOUR
        u = fetch_u_incept_at(w3, anchor)
        x = x_norm(u, irm.u_kink) * 100
        apr, apy = base_rate(u, irm.u_kink, irm.slope1, irm.slope2)
        quotes = compute_risk_premiums(
            u_incept=u, u_kink=irm.u_kink,
            r1=irm.slope1, r2=irm.slope2, premium_table=mu,
        )
        print(f"── {hb:>2}h ago  block={anchor}  u_incept={u:.6f}  "
              f"x_norm={x:+.2f}%  baseRate_APY={apy*100:.4f}%")
        print(f"   {'tenor':>5}  {'bucket':>10}  "
              f"{'up%':>6}  {'rgm+%':>6}  {'lo%':>6}  {'rgm−%':>6}  "
              f"{'bid%':>6}  {'offer%':>7}  {'spread%':>7}")
        for q in quotes:
            up = q["up_premium_apy"]
            lo = q["lo_premium_apy"]
            rgm_pos = q["regime_pos_apy"]
            rgm_neg = q["regime_neg_apy"]
            bid = apy - lo
            offer = apy + up
            print(
                f"   {q['tenor_days']:>4}d  {q['bucket']:>10}  "
                f"{up*100:>5.2f}  {rgm_pos*100:>5.2f}  "
                f"{lo*100:>5.2f}  {rgm_neg*100:>5.2f}  "
                f"{bid*100:>5.2f}  {offer*100:>6.2f}  {(offer-bid)*100:>6.2f}",
            )
        print()


if __name__ == "__main__":
    main()
