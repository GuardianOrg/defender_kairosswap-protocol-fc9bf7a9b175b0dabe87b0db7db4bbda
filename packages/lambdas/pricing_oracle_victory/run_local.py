#!/usr/bin/env python3
"""
Local runner for the Victory Risk Premium Oracle.

Usage:
    # replay one chain of a checked-in schedule file (dry run)
    python run_local.py --event deploy/schedules.prod.json --chain base --dry-run

    # one oracle, by hand
    python run_local.py --network mainnet --model-key aaveUsdcBorrow \
        --oracle 0x9D2A... --tenors 1,30,60,90,180,365 --dry-run
"""

import argparse
import json
import os
import sys

# Load .env.local before any other imports so env vars are available to config.py
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), ".env.local"))

# Default AWS profile for local runs
if not os.environ.get("AWS_PROFILE"):
    os.environ["AWS_PROFILE"] = "kairos"

# Add this directory to path so imports work
sys.path.insert(0, os.path.dirname(__file__))

import logging

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)],
)

from handler import lambda_handler  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description="Local runner for the multi-oracle Risk Premium Oracle")
    parser.add_argument("--dry-run", action="store_true", help="Simulate without sending tx")
    parser.add_argument("--event", type=str, help="Schedule file (deploy/schedules.<env>.json) to replay")
    parser.add_argument("--chain", type=str, help="Which chain of --event to run (default: the first)")
    parser.add_argument("--network", type=str, help="Chain to read+post on (single-oracle form)")
    parser.add_argument("--model-key", dest="model_key", type=str, help="models.registry key, e.g. aaveUsdcBorrow")
    parser.add_argument("--oracle", type=str, help="RiskRateOracle address (riskPremiumContract)")
    parser.add_argument("--tenors", type=str, help="Comma list of tenor days, e.g. 1,30,90")
    args = parser.parse_args()

    if args.event:
        import schedules
        doc = schedules.load(args.event)
        chains = [c for c in schedules.chains(doc) if c["entries"]]
        if args.chain:
            chains = [c for c in chains if c["network"] == args.chain]
        if not chains:
            raise SystemExit(f"no enabled chain {args.chain or ''!r} in {args.event}")
        event = schedules.payload(chains[0])
    else:
        if not (args.network and args.model_key and args.tenors):
            raise SystemExit("need --event, or --network + --model-key + --tenors")
        event = {"network": args.network, "modelKey": args.model_key, "tenors": args.tenors}
        if args.oracle:
            event["riskPremiumContract"] = args.oracle
    event["dry_run"] = args.dry_run

    result = lambda_handler(event=event)
    print(f"\nResult: {json.dumps(result, indent=2)}")


if __name__ == "__main__":
    main()
