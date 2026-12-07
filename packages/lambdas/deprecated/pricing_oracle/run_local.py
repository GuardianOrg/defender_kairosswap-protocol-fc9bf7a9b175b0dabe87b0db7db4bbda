#!/usr/bin/env python3
"""
Local runner for the Fixed Rate Pricing Oracle.
Allows running individual pipeline stages for testing and debugging.

Usage:
    # Run full pipeline (dry run, no on-chain posting)
    python run_local.py full --dry-run

    # Run only for a specific market/network
    python run_local.py full --market aave_usdc --network base --dry-run

    # Run individual stages
    python run_local.py fetch-defillama --market aave_usdc --network base
    python run_local.py fetch-rpc --market aave_usdc --network base
    python run_local.py calibrate --market aave_usdc --network base
    python run_local.py forecast --market aave_usdc --network base
    python run_local.py post --market aave_usdc --network base --dry-run

    # List configured markets
    python run_local.py list-markets
"""

import argparse
import json
import logging
import sys
import time

import numpy as np
import pandas as pd

# Add the pricing_oracle package to the path
sys.path.insert(0, ".")

from config import (
    MARKETS,
    MODEL_CONFIG,
    NETWORK_CONFIGS,
    TENOR_BUCKETS_SECONDS,
    MarketConfig,
    ProtocolType,
    get_rpc_url,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[logging.StreamHandler(sys.stdout)],
)
logger = logging.getLogger("run_local")

WAD = 1e18


def _resolve_market(args) -> MarketConfig:
    """Find the matching MarketConfig from CLI args."""
    matches = [
        m for m in MARKETS
        if m.rate_name == args.market and m.network == args.network
    ]
    if not matches:
        available = [f"{m.rate_name}@{m.network}" for m in MARKETS]
        logger.error(f"No market found for {args.market}@{args.network}")
        logger.error(f"Available: {available}")
        sys.exit(1)
    return matches[0]


def cmd_list_markets(args):
    """List all configured markets."""
    print(f"\n{'Market':<25} {'Network':<10} {'Chain':<8} {'Protocol':<14} {'Oracle Address':<44} {'DefiLlama Pool'}")
    print("-" * 150)
    for m in MARKETS:
        addr = m.oracle_address or "(not deployed)"
        print(f"{m.rate_name:<25} {m.network:<10} {m.chain_id:<8} {m.protocol_type:<14} {addr:<44} {m.defillama_pool_id}")
    print()


def cmd_fetch_defillama(args):
    """Fetch DefiLlama historical data for a market."""
    from data.defillama import fetch_pool_history

    market = _resolve_market(args)
    label = f"{market.rate_name}@{market.network}"

    logger.info(f"Fetching DefiLlama data for {label} (pool: {market.defillama_pool_id})")
    df = fetch_pool_history(market.defillama_pool_id, label)

    if df.empty:
        logger.error("No data returned")
        return

    print(f"\n{len(df)} daily points fetched")
    print(f"Date range: {df['timestamp'].min()} → {df['timestamp'].max()}")
    print(f"\nLast 5 rows:")
    print(df.tail().to_string(index=False))
    print(f"\nAPY stats: mean={df['apy_base'].mean():.2f}%, "
          f"min={df['apy_base'].min():.2f}%, max={df['apy_base'].max():.2f}%")


def cmd_fetch_rpc(args):
    """Fetch archive RPC intraday data for a market."""
    from handler import ARCHIVE_FETCH_FNS

    market = _resolve_market(args)
    label = f"{market.rate_name}@{market.network}"
    net_config = NETWORK_CONFIGS.get(market.network, {})
    blocks_per_day = net_config.get("blocks_per_day", 43200)

    days = args.days or 7  # Default to 7 days for local testing

    logger.info(f"Fetching archive RPC data for {label} ({days} days)")

    fetch_fn = ARCHIVE_FETCH_FNS[market.protocol_type]
    df = fetch_fn(
        market.network,
        protocol_addresses=market.protocol_addresses,
        lookback_days=days,
        sample_interval_blocks=MODEL_CONFIG.archive_rpc_sample_interval_blocks,
        blocks_per_day=blocks_per_day,
    )

    if df.empty:
        logger.error("No data returned")
        return

    print(f"\n{len(df)} intraday points fetched")
    print(f"Date range: {df['timestamp'].min()} → {df['timestamp'].max()}")
    print(f"\nLast 5 rows:")
    print(df.tail().to_string(index=False))

    rate_col = "rate_wad"
    rates_pct = df[rate_col].astype(float) / WAD * 100
    print(f"\nRate stats: mean={rates_pct.mean():.2f}%, "
          f"min={rates_pct.min():.2f}%, max={rates_pct.max():.2f}%")

    if "utilization" in df.columns:
        print(f"Utilization: mean={df['utilization'].mean():.2%}, "
              f"current={df['utilization'].iloc[-1]:.2%}")


def cmd_calibrate(args):
    """Run model calibration on cached or fetched data."""
    from data.defillama import apy_to_apr_wad, fetch_pool_history
    from data.preprocessing import interpolate_gaps, merge_rate_sources, remove_outliers, resample_to_hourly
    from models.arima import fit_arima, fit_garch
    from models.cir import calibrate as calibrate_cir
    from models.regime import detect_regime
    from models.structural import calibrate_utilization_model

    market = _resolve_market(args)
    label = f"{market.rate_name}@{market.network}"

    logger.info(f"Calibrating models for {label}")

    # Fetch DefiLlama data
    dl_data = fetch_pool_history(market.defillama_pool_id, label)
    if dl_data.empty:
        logger.error("No DefiLlama data — cannot calibrate")
        return

    merged = merge_rate_sources(dl_data, pd.DataFrame(), label)
    merged = remove_outliers(merged, "rate_wad")
    hourly = resample_to_hourly(merged)
    hourly = interpolate_gaps(hourly)

    if len(hourly) < 100:
        logger.error(f"Insufficient data ({len(hourly)} points)")
        return

    rates_wad = hourly["rate_wad"].values.astype(np.int64)
    r0_wad = int(rates_wad[-1])

    print(f"\nData: {len(rates_wad)} hourly points, current rate: {r0_wad / WAD * 100:.2f}%")

    # CIR
    window_days = MODEL_CONFIG.get_cir_window_days(market.protocol_type)
    window_pts = window_days * 24
    cir_data = rates_wad[-window_pts:] if len(rates_wad) > window_pts else rates_wad
    cir_params = calibrate_cir(cir_data, dt_years=1 / 8760)
    if cir_params:
        print(f"\nCIR: kappa={cir_params.kappa:.4f}, theta={cir_params.theta * 100:.2f}%, sigma={cir_params.sigma:.4f}")
    else:
        print("\nCIR: calibration failed")

    # ARIMA
    arima_data = rates_wad[-720:] if len(rates_wad) > 720 else rates_wad
    arima_result = fit_arima(arima_data, max_order=MODEL_CONFIG.arima_max_order)
    if arima_result:
        print(f"ARIMA{arima_result.order}: AIC={arima_result.aic:.2f}, std={arima_result.forecast_std:.6f}")
    else:
        print("ARIMA: fitting failed")

    # GARCH
    garch_result = fit_garch(arima_data, p=MODEL_CONFIG.garch_p, q=MODEL_CONFIG.garch_q)
    if garch_result:
        print(f"GARCH(1,1): alpha={garch_result.alpha:.4f}, beta={garch_result.beta:.4f}")
    else:
        print("GARCH: fitting failed")

    # Regime
    regime_signals = detect_regime(rates_wad, protocol_type=market.protocol_type)
    print(f"Regime: {regime_signals.regime.value}")


def cmd_forecast(args):
    """Run the full forecast (without posting)."""
    from handler import run_pipeline_for_market
    from data.factors import calculate_btc_realized_vol, fetch_btc_price_history

    market = _resolve_market(args)

    btc_prices = fetch_btc_price_history(days=90)
    btc_vol = calculate_btc_realized_vol(btc_prices) if not btc_prices.empty else None

    forecasts = run_pipeline_for_market(market=market, btc_vol=btc_vol, dry_run=True)

    if forecasts:
        print(f"\n{'Tenor':<8} {'Rate':>8} {'CI Low':>8} {'CI High':>8} {'StdDev':>8}")
        print("-" * 44)
        for f in forecasts:
            days = f.tenor_seconds // 86400
            print(
                f"{days:>4}d   "
                f"{f.base_rate_wad / WAD * 100:>7.2f}%"
                f"{f.ci_lower_wad / WAD * 100:>7.2f}%"
                f"{f.ci_upper_wad / WAD * 100:>7.2f}%"
                f"{f.std_dev_wad / WAD * 100:>7.3f}%"
            )


def cmd_post(args):
    """Post forecasts on-chain (or dry run)."""
    from handler import run_pipeline_for_market
    from data.factors import calculate_btc_realized_vol, fetch_btc_price_history

    market = _resolve_market(args)

    if not market.oracle_address:
        logger.error(f"No oracle address set for {market.rate_name}@{market.network}")
        logger.error("Set ORACLE_ADDRESS_* env var or update config.py")
        sys.exit(1)

    btc_prices = fetch_btc_price_history(days=90)
    btc_vol = calculate_btc_realized_vol(btc_prices) if not btc_prices.empty else None

    forecasts = run_pipeline_for_market(market=market, btc_vol=btc_vol, dry_run=args.dry_run)
    if forecasts:
        logger.info("Forecasts posted successfully" if not args.dry_run else "Dry run complete")


def cmd_full(args):
    """Run the full Lambda handler locally."""
    # Override RPC lookback if --days specified (faster local testing)
    if hasattr(args, "days") and args.days:
        from config import MODEL_CONFIG
        MODEL_CONFIG.archive_rpc_lookback_days = args.days
        logger.info(f"Overriding archive RPC lookback to {args.days} days")

    from handler import lambda_handler

    event = {"dry_run": args.dry_run}
    if args.network:
        event["network"] = args.network
    if args.market:
        event["market"] = args.market

    result = lambda_handler(event=event)
    print(f"\nResult: {json.dumps(result, indent=2)}")


def main():
    parser = argparse.ArgumentParser(
        description="Local runner for Fixed Rate Pricing Oracle",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    subparsers = parser.add_subparsers(dest="command", help="Command to run")

    # list-markets
    subparsers.add_parser("list-markets", help="List configured markets")

    # fetch-defillama
    p = subparsers.add_parser("fetch-defillama", help="Fetch DefiLlama data")
    p.add_argument("--market", required=True, help="Market name (e.g. aave_usdc)")
    p.add_argument("--network", default="base", help="Network (default: base)")

    # fetch-rpc
    p = subparsers.add_parser("fetch-rpc", help="Fetch archive RPC data")
    p.add_argument("--market", required=True, help="Market name")
    p.add_argument("--network", default="base", help="Network")
    p.add_argument("--days", type=int, help="Lookback days (default: 7)")

    # calibrate
    p = subparsers.add_parser("calibrate", help="Run model calibration")
    p.add_argument("--market", required=True, help="Market name")
    p.add_argument("--network", default="base", help="Network")

    # forecast
    p = subparsers.add_parser("forecast", help="Run forecast (no posting)")
    p.add_argument("--market", required=True, help="Market name")
    p.add_argument("--network", default="base", help="Network")

    # post
    p = subparsers.add_parser("post", help="Post forecasts on-chain")
    p.add_argument("--market", required=True, help="Market name")
    p.add_argument("--network", default="base", help="Network")
    p.add_argument("--dry-run", action="store_true", help="Simulate without sending tx")

    # full
    p = subparsers.add_parser("full", help="Run full pipeline")
    p.add_argument("--market", help="Filter to specific market")
    p.add_argument("--network", help="Filter to specific network")
    p.add_argument("--dry-run", action="store_true", help="Simulate without sending tx")
    p.add_argument("--days", type=int, help="Override archive RPC lookback days")

    args = parser.parse_args()

    if not args.command:
        parser.print_help()
        sys.exit(1)

    commands = {
        "list-markets": cmd_list_markets,
        "fetch-defillama": cmd_fetch_defillama,
        "fetch-rpc": cmd_fetch_rpc,
        "calibrate": cmd_calibrate,
        "forecast": cmd_forecast,
        "post": cmd_post,
        "full": cmd_full,
    }

    start = time.time()
    commands[args.command](args)
    elapsed = time.time() - start
    logger.info(f"Completed in {elapsed:.1f}s")


if __name__ == "__main__":
    main()
