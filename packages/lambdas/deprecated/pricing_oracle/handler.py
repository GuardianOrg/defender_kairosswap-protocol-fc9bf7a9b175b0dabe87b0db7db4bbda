"""
Lambda entry point for the Fixed Rate Pricing Oracle.
Orchestrates the full pipeline: data ingestion → model calibration → forecast → post on-chain.

Runs every 12 hours via EventBridge Scheduler.
"""

import gc
import json
import logging
import os
import sys
import time
from dataclasses import dataclass
from typing import Dict, List, Optional

import boto3
import numpy as np
import pandas as pd

from config import (
    COMPETING_YIELD_POOLS,
    FRED_FED_FUNDS,
    MARKETS,
    MODEL_CONFIG,
    NETWORK_CONFIGS,
    TENOR_BUCKETS_SECONDS,
    MarketConfig,
    ProtocolType,
)
from data.archive_rpc import RpcFetchResult, fetch_aave_rate_history, fetch_morpho_rate_history
from data.compound_rpc import fetch_compound_rate_history
from data.staking import fetch_staking_yield_history
from data.cache import load_dataframe, load_json, save_dataframe, save_json
from data.defillama import apy_to_apr_wad, fetch_current_borrow_rate, fetch_pool_history
from data.factors import (
    calculate_btc_realized_vol,
    compute_tvl_correlation,
    fetch_btc_price_history,
    fetch_fred_series,
    fetch_protocol_tvl,
    fetch_usdc_total_supply,
)
from data.preprocessing import (
    interpolate_gaps,
    merge_rate_sources,
    remove_outliers,
    resample_to_hourly,
)
from models.arima import fit_arima, fit_garch, fit_var, granger_causality_test
from models.cir import calibrate as calibrate_cir, calibrate_ckls
from models.ensemble import TenorForecast, apply_bias_correction, run_ensemble
from output.forecast import build_risk_rate_payload, format_risk_rate_summary
from output.poster import post_risk_rates
from models.compound_irm import fetch_compound_irm_params, compound_to_structural_params
from models.morpho_irm import MorphoIRMParams
from models.regime import Regime, detect_regime, fit_markov_regime_switching
from models.staking_structural import calibrate_staking_structural, StakingStructuralParams
from models.structural import calibrate_utilization_model
from monitoring.slack import (
    notify_dispatch,
    notify_error,
    notify_market_result,
    notify_risk_rate_result,
    notify_startup,
    notify_warning,
)
from monitoring.tracker import (
    check_adversarial_patterns,
    check_forecast_drift,
    check_multi_tier_alerts,
    deserialize_forecasts,
    log_forecast_to_s3,
    publish_cloudwatch_metrics,
    serialize_forecasts,
)
from output.forecast import (
    OnChainForecast,
    OraclePostPayload,
    build_post_payload,
    format_forecast_summary,
    validate_forecasts,
)
from output.poster import post_forecasts

# Configure logging
# Lambda runtime pre-configures the root logger; basicConfig is a no-op there.
# Explicitly set root logger level so logger.info() appears in CloudWatch.
logger = logging.getLogger()
logger.setLevel(logging.INFO)

WAD = 1e18

# ── 90s warez-style logging ─────────────────────────────────────────
BOX_W = 58  # inner width between ║...║


def _log_block(text: str):
    """Log a multi-line string, one logger.info per line."""
    for line in text.strip("\n").split("\n"):
        logger.info(line)


def _pad(text: str, w: int = BOX_W) -> str:
    """Pad/truncate text to exact width."""
    if len(text) >= w:
        return text[:w]
    return text + " " * (w - len(text))


def _wall(content: str) -> str:
    """Wrap content in box walls: ║content║"""
    return f"║{_pad(content)}║"


def _top():
    return "╔" + "═" * BOX_W + "╗"


def _bot():
    return "╚" + "═" * BOX_W + "╝"


def _mid():
    return "╠" + "═" * BOX_W + "╣"


def _section(title: str) -> str:
    """╟─── TITLE ─────────────────────────╢"""
    label = f"─── {title} "
    return "╟" + label + "─" * (BOX_W - len(label)) + "╢"


def _section_end() -> str:
    return "╟" + "─" * BOX_W + "╢"


def _dot(label: str, value: str, col: int = 24) -> str:
    """Dot-leader row: label .... value (left-aligned)."""
    prefix = f"  {label} "
    if len(prefix) >= col:
        return f"  {label} .. {value}"
    dots = "." * (col - len(prefix))
    return prefix + dots + f" {value}"


def _box_title_line(title: str) -> str:
    """░░ TITLE ░░░░░░░░░░░ (without walls)."""
    prefix = f"  ░░ {title} "
    suffix = "  "
    fill = BOX_W - len(prefix) - len(suffix)
    if fill < 0:
        return prefix[:BOX_W]
    return prefix + "░" * fill + suffix


_KAIROS_ART = [
    "╦╔═ ╔═╗ ╦ ╦═╗ ╔═╗ ╔═╗",
    "╠╩╗ ╠═╣ ║ ╠╦╝ ║ ║ ╚═╗",
    "╩ ╩ ╩ ╩ ╩ ╩╚═ ╚═╝ ╚═╝",
]


def _startup_banner(dry_run, markets, mc_paths, tenors):
    """Build the warez-style startup banner."""
    bar = "▓" * (BOX_W - 4)
    lines = [_top(), _wall(f"  {bar}  ")]
    for art in _KAIROS_ART:
        inner = f"  ▓  {art}"
        inner = inner + " " * (BOX_W - len(inner) - 3) + "▓  "
        lines.append(_wall(inner))
    title = "BORROW RATE PRICING ORACLE"
    inner_w = BOX_W - 8
    lines.append(_wall(f"  ▓ {title:^{inner_w}} ▓  "))
    lines.append(_wall(f"  {bar}  "))
    lines.append(_mid())
    mode = "DRY RUN" if dry_run else "LIVE"
    market_str = ", ".join(f"{m.rate_name}@{m.network}" for m in markets)
    tenor_str = " / ".join(f"{t}d" for t in tenors)
    lines.append(_wall(_dot("MODE", mode)))
    lines.append(_wall(_dot("MARKETS", market_str)))
    lines.append(_wall(_dot("MC PATHS", f"{mc_paths:,}")))
    lines.append(_wall(_dot("TENORS", tenor_str)))
    lines.append(_bot())
    return "\n".join(lines)


ARCHIVE_FETCH_FNS = {
    ProtocolType.AAVE_V3: fetch_aave_rate_history,
    ProtocolType.MORPHO: fetch_morpho_rate_history,
    ProtocolType.COMPOUND_V3: fetch_compound_rate_history,
    ProtocolType.ETH_STAKING: fetch_staking_yield_history,
}


def _get_archive_fetch_fn(market: MarketConfig):
    """Return the appropriate archive RPC fetch function for the market type."""
    fn = ARCHIVE_FETCH_FNS.get(market.protocol_type)
    if fn is None:
        raise ValueError(f"No archive fetch function for protocol_type={market.protocol_type}")
    return fn


@dataclass
class PreprocessedMarket:
    """Result of market preprocessing (Pass 1)."""

    market: MarketConfig
    rates_wad: np.ndarray
    r0_wad: int
    hourly: pd.DataFrame
    utilization: Optional[np.ndarray]
    market_label: str
    rpc_errors: int = 0
    rpc_total_blocks: int = 0


def preprocess_market(market: MarketConfig) -> Optional[PreprocessedMarket]:
    """
    Preprocess a single market: data ingestion, merge, cleaning.
    Returns PreprocessedMarket or None if insufficient data.
    """
    market_label = f"{market.rate_name}@{market.network}"
    logger.info(f"Preprocessing: {market_label}")

    # DefiLlama daily data
    dl_data = fetch_pool_history(market.defillama_pool_id, market_label)

    cache_key = f"{market.rate_name}_{market.network}_daily"
    cached = load_dataframe(cache_key)
    if cached is not None and not dl_data.empty:
        combined = pd.concat([cached, dl_data], ignore_index=True)
        combined = combined.drop_duplicates(subset=["timestamp"]).sort_values("timestamp")
        dl_data = combined.reset_index(drop=True)
    if not dl_data.empty:
        save_dataframe(dl_data, cache_key)

    # Archive RPC intraday data
    archive_data = pd.DataFrame()
    rpc_errors = 0
    rpc_total_blocks = 0
    rpc_cache_key = f"{market.rate_name}_{market.network}_rpc"
    try:
        net_config = NETWORK_CONFIGS.get(market.network, {})
        blocks_per_day = net_config.get("blocks_per_day", 43200)
        fetch_fn = _get_archive_fetch_fn(market)
        result = fetch_fn(
            market.network,
            protocol_addresses=market.protocol_addresses,
            lookback_days=MODEL_CONFIG.archive_rpc_lookback_days,
            sample_interval_blocks=MODEL_CONFIG.archive_rpc_sample_interval_blocks,
            blocks_per_day=blocks_per_day,
        )
        # Unwrap RpcFetchResult (staking returns plain DataFrame)
        if isinstance(result, RpcFetchResult):
            archive_data = result.df
            rpc_errors = result.errors
            rpc_total_blocks = result.total_blocks

            # Slack alerts for RPC failures (non-staking markets only)
            if rpc_total_blocks > 0 and archive_data.empty:
                notify_warning(
                    f"*{market_label}*: 0/{rpc_total_blocks} blocks returned — "
                    f"pipeline falling back to DefiLlama-only data",
                    context="RPC Total Failure",
                )
            elif rpc_total_blocks > 0 and result.failure_rate > 0.5:
                pct = result.failure_rate * 100
                notify_warning(
                    f"*{market_label}*: {rpc_errors}/{rpc_total_blocks} blocks failed "
                    f"({pct:.0f}%) — data quality degraded",
                    context="RPC High Failure Rate",
                )
        else:
            archive_data = result
    except Exception as e:
        logger.warning(f"Archive RPC fetch failed for {market_label}: {e}")
        notify_warning(
            f"*{market_label}*: Archive RPC fetch threw exception: {e}",
            context="RPC Fetch Exception",
        )

    cached_rpc = load_dataframe(rpc_cache_key)
    if cached_rpc is not None:
        if not archive_data.empty:
            combined_rpc = pd.concat([cached_rpc, archive_data], ignore_index=True)
            combined_rpc = combined_rpc.drop_duplicates(subset=["timestamp"]).sort_values("timestamp")
            archive_data = combined_rpc.reset_index(drop=True)
        else:
            archive_data = cached_rpc
    if not archive_data.empty:
        save_dataframe(archive_data, rpc_cache_key)

    # Scale DefiLlama supply rates → borrow rates using current ratio
    # Skip for ETH staking (staking yield has no borrow concept)
    borrow_rate_pct = None
    if market.protocol_type != ProtocolType.ETH_STAKING and not dl_data.empty:
        borrow_rate_pct = fetch_current_borrow_rate(market.defillama_pool_id)
        if borrow_rate_pct is not None and "apy_base" in dl_data.columns:
            latest_supply = dl_data["apy_base"].iloc[-1]
            if latest_supply > 0:
                ratio = borrow_rate_pct / latest_supply
                logger.info(
                    f"  Scaled DL supply→borrow: ratio={ratio:.2f}x "
                    f"({borrow_rate_pct:.2f}% / {latest_supply:.2f}%)"
                )
                dl_data["apy_base"] = dl_data["apy_base"] * ratio

    # Preprocess and merge
    merged = merge_rate_sources(dl_data, archive_data, market_label)
    if merged.empty:
        logger.error(f"No rate data available for {market_label} — aborting")
        return None

    merged = remove_outliers(merged, "rate_wad")
    hourly = resample_to_hourly(merged)
    hourly = interpolate_gaps(hourly)

    if hourly.empty or len(hourly) < 100:
        logger.error(f"Insufficient preprocessed data for {market_label} ({len(hourly)} points)")
        return None

    rates_wad = hourly["rate_wad"].values.astype(np.int64)
    r0_wad = int(rates_wad[-1])

    # Override r0 with current borrow rate from /lendBorrow if available
    if borrow_rate_pct is not None:
        r0_wad = apy_to_apr_wad(borrow_rate_pct)
        logger.info(f"  r0 set from /lendBorrow borrow rate: {borrow_rate_pct:.2f}%")

    utilization = None
    if not archive_data.empty and "utilization" in archive_data.columns:
        util_vals = archive_data["utilization"].dropna()
        if not util_vals.empty:
            utilization = util_vals.values

    logger.info(
        f"  Preprocessed: {len(rates_wad)} hourly points, "
        f"current rate: {r0_wad / WAD * 100:.2f}%"
    )

    return PreprocessedMarket(
        market=market,
        rates_wad=rates_wad,
        r0_wad=r0_wad,
        hourly=hourly,
        utilization=utilization,
        market_label=market_label,
        rpc_errors=rpc_errors,
        rpc_total_blocks=rpc_total_blocks,
    )


def run_pipeline_for_market(
    market: MarketConfig,
    btc_vol: Optional[float] = None,
    usdc_supply_delta: Optional[float] = None,
    fed_funds_rate: Optional[float] = None,
    competing_yield: Optional[float] = None,
    tvl_correlation: Optional[float] = None,
    dry_run: bool = False,
    preprocessed: Optional[PreprocessedMarket] = None,
    var_point_forecast: Optional[np.ndarray] = None,
    var_residuals: Optional[np.ndarray] = None,
    model_errors: Optional[Dict[str, float]] = None,
) -> Optional[List[TenorForecast]]:
    """
    Run the full forecasting pipeline for a single market.

    Steps:
    1. Fetch historical data (DefiLlama + archive RPC) — or use preprocessed
    2. Preprocess and merge
    3. Calibrate models
    4. Detect regime
    5. Run ensemble Monte Carlo
    6. Post to on-chain oracle
    """
    # Use preprocessed data if available, otherwise run ingestion
    if preprocessed is not None:
        market_label = preprocessed.market_label
        rates_wad = preprocessed.rates_wad
        r0_wad = preprocessed.r0_wad
        utilization = preprocessed.utilization
    else:
        preprocessed = preprocess_market(market)
        if preprocessed is None:
            return None
        market_label = preprocessed.market_label
        rates_wad = preprocessed.rates_wad
        r0_wad = preprocessed.r0_wad
        utilization = preprocessed.utilization

    # ── Pipeline header ──
    _log_block("\n".join([
        "",
        _top(),
        _wall(_box_title_line(f"BORROW RATE PIPELINE: {market_label.upper()}")),
        _mid(),
        _wall(""),
    ]))

    # ---- Step 3: Calibrate models ----
    ckls_fell_back = False
    window_days = MODEL_CONFIG.get_cir_window_days(market.protocol_type)
    window_points = window_days * 24
    cir_data = rates_wad[-window_points:] if len(rates_wad) > window_points else rates_wad
    cir_params = calibrate_ckls(cir_data, dt_years=1 / 8760)
    if cir_params is None:
        ckls_fell_back = True
        cir_params = calibrate_cir(cir_data, dt_years=1 / 8760)

    arima_data = rates_wad[-720:] if len(rates_wad) > 720 else rates_wad
    arima_result = fit_arima(arima_data, max_order=MODEL_CONFIG.arima_max_order)
    garch_result = fit_garch(arima_data, p=MODEL_CONFIG.garch_p, q=MODEL_CONFIG.garch_q)

    structural_params = None
    morpho_irm_params = None
    staking_structural_params = None
    compound_structural_override = False

    if market.protocol_type == ProtocolType.MORPHO:
        morpho_irm_params = MorphoIRMParams(
            speed=6.34e-6,
            target_utilization=0.9,
            rate_at_target=r0_wad / WAD,
            curve_steepness=4.0,
        )
    elif market.protocol_type == ProtocolType.COMPOUND_V3:
        # Use on-chain kink parameters for exact structural model
        try:
            comet_address = market.protocol_addresses.get("comet_usdc", "")
            irm_params = fetch_compound_irm_params(market.network, comet_address)
            if irm_params is not None and utilization is not None and len(utilization) > 10:
                structural_params = compound_to_structural_params(irm_params, utilization)
                compound_structural_override = True
            elif utilization is not None and len(utilization) > 50:
                struct_rates = rates_wad[-len(utilization):]
                structural_params = calibrate_utilization_model(struct_rates, utilization)
        except Exception as e:
            logger.warning(f"Compound IRM param fetch failed, falling back to regression: {e}")
            if utilization is not None and len(utilization) > 50:
                struct_rates = rates_wad[-len(utilization):]
                structural_params = calibrate_utilization_model(struct_rates, utilization)
    elif market.protocol_type == ProtocolType.ETH_STAKING:
        # Staking structural: gas price regression (single-factor)
        try:
            from data.staking import fetch_gas_price_history
            # Gas prices always from mainnet (MEV/tips drive execution-layer rewards)
            gas_df = fetch_gas_price_history("mainnet", num_days=180)

            if gas_df is not None and not gas_df.empty:
                yield_series = rates_wad.astype(float) / WAD
                gas_series = gas_df["base_fee_gwei"].values
                staking_structural_params = calibrate_staking_structural(
                    yield_series, gas_series
                )
        except Exception as e:
            logger.warning(f"Staking structural model calibration failed: {e}")
    elif utilization is not None and len(utilization) > 50:
        # Default: Aave-style utilization-based structural model
        struct_rates = rates_wad[-len(utilization):]
        structural_params = calibrate_utilization_model(struct_rates, utilization)

    # ── Calibration results ──
    cal_lines = [_wall("  [CALIBRATION]")]
    if ckls_fell_back:
        cal_lines.append(_wall("  ⚠ CKLS failed — falling back to CIR"))
    if cir_params:
        cal_lines.append(_wall(
            f"    CKLS ...... κ={cir_params.kappa:.2f}  θ={cir_params.theta * 100:.2f}%"
            f"  σ={cir_params.sigma:.3f}  γ={cir_params.gamma:.2f}"
        ))
    if arima_result:
        cal_lines.append(_wall(
            f"    ARIMA ..... {arima_result.order}"
            f" AIC={arima_result.aic:.0f}  σ={arima_result.forecast_std:.6f}"
        ))
    if garch_result:
        last_vol = float(garch_result.conditional_vol[-1]) if len(garch_result.conditional_vol) > 0 else 0
        cal_lines.append(_wall(
            f"    GARCH ..... α={garch_result.alpha:.2f}"
            f"  β={garch_result.beta:.2f}  vol={last_vol:.5f}"
        ))
    if structural_params:
        cal_lines.append(_wall(
            f"    Structural  slope_lo={structural_params.rate_slope_below:.2f}"
            f"  slope_hi={structural_params.rate_slope_above:.2f}"
        ))
    cal_lines.append(_wall(""))
    _log_block("\n".join(cal_lines))

    # ---- Step 4: Regime detection ----
    regime_signals = detect_regime(
        rates_wad,
        utilization=utilization,
        btc_vol=btc_vol,
        usdc_supply_delta=usdc_supply_delta,
        fed_funds_rate=fed_funds_rate,
        competing_yield=competing_yield,
        tvl_correlation=tvl_correlation,
        protocol_type=market.protocol_type,
    )

    # Markov regime-switching: statistical early warning overlay
    mrs_override = False
    mrs_probs_str = None
    try:
        mrs_result = fit_markov_regime_switching(rates_wad, n_regimes=3)
        if mrs_result is not None:
            mrs_probs_str = ", ".join(f"{p:.2f}" for p in mrs_result.current_regime_probs)
            crisis_prob = float(mrs_result.current_regime_probs[-1])
            trending_prob = float(mrs_result.current_regime_probs[1]) if mrs_result.n_regimes >= 3 else 0.0

            if regime_signals.regime == Regime.STABLE and (crisis_prob > 0.3 or trending_prob > 0.5):
                adjusted_composite = regime_signals.composite_score + 0.3 * crisis_prob + 0.15 * trending_prob
                from dataclasses import replace
                if adjusted_composite >= MODEL_CONFIG.regime_vol_zscore_crisis:
                    regime_signals = replace(regime_signals, regime=Regime.CRISIS, composite_score=adjusted_composite)
                    mrs_override = True
                elif adjusted_composite >= MODEL_CONFIG.regime_vol_zscore_trending:
                    regime_signals = replace(regime_signals, regime=Regime.TRENDING, composite_score=adjusted_composite)
                    mrs_override = True
    except Exception as e:
        logger.warning(f"Markov regime-switching failed: {e}")

    # ── Regime results ──
    regime_lines = [_wall("  [REGIME]")]
    regime_lines.append(_wall(
        f"    Heuristic . {regime_signals.regime.value.upper()}"
        f"  composite={regime_signals.composite_score:.3f}"
    ))
    if mrs_probs_str:
        override_note = f"override → {regime_signals.regime.value.upper()}" if mrs_override else "no override"
        regime_lines.append(_wall(f"    MRS ....... [{mrs_probs_str}] {override_note}"))
    regime_lines.append(_wall(""))
    _log_block("\n".join(regime_lines))

    # ---- Step 5: Ensemble Monte Carlo ----
    num_paths = MODEL_CONFIG.get_mc_num_paths(market.protocol_type)
    forecasts = run_ensemble(
        r0_wad=r0_wad,
        cir_params=cir_params,
        arima_result=arima_result,
        garch_result=garch_result,
        structural_params=structural_params,
        regime=regime_signals.regime,
        tenor_buckets=TENOR_BUCKETS_SECONDS,
        var_point_forecast=var_point_forecast,
        var_residuals=var_residuals,
        morpho_irm_params=morpho_irm_params,
        utilization=utilization,
        model_errors=model_errors,
        protocol_type=market.protocol_type,
        staking_structural_params=staking_structural_params,
        num_paths_override=num_paths,
    )

    # ---- Step 5b: Empirical bias correction ----
    # Uses shortest-tenor error history (tracked in adversarial monitoring below).
    # Only the shortest tenor's forecast-vs-realized error is meaningfully measurable
    # at each 12h run; longer tenors are attenuated via exponential decay in apply_bias_correction.
    bias_correction_applied = False
    bias_correction_magnitude = 0.0
    try:
        error_dir_key = f"error_direction_{market.rate_name}_{market.network}"
        bias_history = load_json(error_dir_key) or []

        forecasts, bias_correction_applied, bias_correction_magnitude = apply_bias_correction(
            forecasts,
            bias_history,
            min_observations=MODEL_CONFIG.bias_correction_min_observations,
            dampening=MODEL_CONFIG.bias_correction_dampening,
            decay_days=MODEL_CONFIG.bias_correction_decay_days,
        )
    except Exception as e:
        logger.warning(f"Bias correction failed: {e}")

    # ── Ensemble + forecast results ──
    max_tenor_h = max(t // 3600 for t in TENOR_BUCKETS_SECONDS)
    models_active = [
        ("CIR", cir_params is not None),
        ("ARIMA", arima_result is not None),
        ("Structural", structural_params is not None),
        ("VAR", var_point_forecast is not None),
    ]
    active_str = "  ".join(f"{n} ✓" if ok else f"{n} ✗" for n, ok in models_active)

    ens_lines = [_wall("  [ENSEMBLE]")]
    ens_lines.append(_wall(f"    {MODEL_CONFIG.mc_num_paths:,} paths × {max_tenor_h:,}h"))
    ens_lines.append(_wall(f"    {active_str}"))
    ens_lines.append(_wall(""))
    ens_lines.append(_wall("  [FORECAST]"))
    ens_lines.append(_wall(f"    {'Tenor':<8} {'Rate':>7}  {'CI Low':>7}  {'CI High':>7}  {'StdDev':>7}  {'Risk':>6}"))
    ens_lines.append(_wall(f"    {'─' * 5}   {'─' * 6}   {'─' * 6}   {'─' * 6}   {'─' * 6}   {'─' * 5}"))
    for f in forecasts:
        days = f.tenor_seconds // 86400
        ens_lines.append(_wall(
            f"    {days:>3}d    {f.base_rate_wad / WAD * 100:>6.2f}%  "
            f"{f.ci_lower_wad / WAD * 100:>6.2f}%  "
            f"{f.ci_upper_wad / WAD * 100:>6.2f}%  "
            f"{f.std_dev_wad / WAD * 100:>6.3f}%  "
            f"{f.risk_rate_wad / WAD * 100:>5.3f}%"
        ))
    if bias_correction_applied:
        ens_lines.append(_wall(f"  [BIAS CORRECTION] mean_bias={bias_correction_magnitude:.6f}"))
    ens_lines.append(_wall(""))
    _log_block("\n".join(ens_lines))

    # ---- Step 6: Validate, monitor, and post ----

    # Drift detection: compare with previous forecast (S3 cache, for drift warnings only)
    forecast_cache_key = f"forecast_prev_{market.rate_name}_{market.network}"
    prev_data = load_json(forecast_cache_key)
    prev_forecasts = deserialize_forecasts(prev_data) if prev_data else None
    drift_warnings = check_forecast_drift(market_label, forecasts, prev_forecasts)

    # Save current forecast for next run's drift comparison
    save_json(serialize_forecasts(forecasts), forecast_cache_key)

    # Read on-chain forecasts for circuit breaker validation (source of truth)
    onchain_forecasts = _read_onchain_forecasts(market)

    # Circuit breaker validation (σ check against on-chain state, not S3 cache)
    validation_errors = validate_forecasts(forecasts, onchain_forecasts=onchain_forecasts)

    # Lightweight backtest
    backtest_rmse = None
    try:
        from validation.backtest import fetch_realized_rates, run_walk_forward

        backtest_end = pd.Timestamp.now(tz="UTC")
        backtest_start = backtest_end - pd.Timedelta(days=30)
        realized = fetch_realized_rates(
            market.defillama_pool_id,
            start_date=backtest_start.strftime("%Y-%m-%d"),
            end_date=backtest_end.strftime("%Y-%m-%d"),
        )
        if not realized.empty and len(realized) > 5:
            history_key = f"forecast_history_{market.rate_name}_{market.network}"
            prev_history = load_json(history_key) or []

            current_record = {
                "timestamp": backtest_end.isoformat(),
                "forecasts": [
                    {
                        "tenor_seconds": fc.tenor_seconds,
                        "tenor_days": fc.tenor_seconds // 86400,
                        "base_rate_pct": fc.base_rate_wad / WAD * 100,
                        "ci_lower_pct": fc.ci_lower_wad / WAD * 100,
                        "ci_upper_pct": fc.ci_upper_wad / WAD * 100,
                    }
                    for fc in forecasts
                ],
            }
            prev_history.append(current_record)
            prev_history = prev_history[-60:]
            save_json(prev_history, history_key)

            if len(prev_history) > 5:
                wf_results = run_walk_forward(prev_history, realized, TENOR_BUCKETS_SECONDS)
                if wf_results:
                    avg_rmse = float(np.mean([m["rmse"] for m in wf_results.values()]))
                    backtest_rmse = avg_rmse
                    if avg_rmse > 0:
                        backtest_model_errors = {
                            "cir": avg_rmse,
                            "arima": avg_rmse,
                            "structural": avg_rmse,
                        }
                        errors_key = f"model_errors_{market.rate_name}_{market.network}"
                        save_json(backtest_model_errors, errors_key)
    except Exception as e:
        logger.warning(f"Lightweight backtest failed: {e}")

    # Multi-tier CI monitoring
    monitoring_alerts = []
    try:
        breach_key = f"breach_history_{market.rate_name}_{market.network}"
        breach_history = load_json(breach_key) or {}
        prev_regime_key = f"prev_regime_{market.rate_name}_{market.network}"
        prev_regime_data = load_json(prev_regime_key)
        prev_regime = prev_regime_data.get("regime") if prev_regime_data else None
        regime_changed = prev_regime is not None and prev_regime != regime_signals.regime.value
        save_json({"regime": regime_signals.regime.value}, prev_regime_key)

        monitoring_alerts = check_multi_tier_alerts(
            market_label, forecasts, r0_wad,
            breach_history=breach_history,
            regime_changed=regime_changed,
        )
        save_json(breach_history, breach_key)

        # Slack alerts for ORANGE and RED tiers
        for alert in monitoring_alerts:
            if alert.tier in ("RED", "ORANGE"):
                notify_warning(
                    f"*{market_label}* [{alert.tier}]: {alert.message}",
                    context=f"Monitoring Alert: {alert.tier}",
                )
    except Exception as e:
        logger.warning(f"Multi-tier monitoring failed: {e}")

    # Adversarial monitoring
    adversarial_alerts = []
    try:
        error_dir_key = f"error_direction_{market.rate_name}_{market.network}"
        error_dir_history = load_json(error_dir_key) or []

        # Track signed error direction (forecast - realized)
        if prev_forecasts and r0_wad:
            for pf in prev_forecasts[:1]:  # Use shortest tenor
                signed_error = (pf.base_rate_wad - r0_wad) / WAD
                error_dir_history.append(signed_error)
                error_dir_history = error_dir_history[-20:]  # Keep last 20
        save_json(error_dir_history, error_dir_key)

        adversarial_alerts = check_adversarial_patterns(
            market_label,
            error_direction_history=error_dir_history,
        )
        for alert in adversarial_alerts:
            notify_warning(
                f"*{market_label}* [ADVERSARIAL {alert.tier}]: {alert.message}",
                context="Adversarial Monitoring",
            )
    except Exception as e:
        logger.warning(f"Adversarial monitoring failed: {e}")

    # ── Validation results ──
    val_lines = [_wall("  [VALIDATION]")]
    val_lines.append(_wall(_dot("    Circuit breaker", "PASS" if not validation_errors else "FAIL")))
    val_lines.append(_wall(_dot("    Drift check", f"{len(drift_warnings)} warnings")))
    n_alerts = len(monitoring_alerts) + len(adversarial_alerts)
    val_lines.append(_wall(_dot("    Monitoring alerts", f"{n_alerts}" if n_alerts else "GREEN")))
    if backtest_rmse is not None:
        val_lines.append(_wall(_dot("    Backtest RMSE", f"{backtest_rmse:.4f}")))

    if validation_errors:
        val_lines.append(_wall(""))
        val_lines.append(_wall(f"  ✖ VALIDATION FAILED: {market_label}"))
        for err in validation_errors:
            val_lines.append(_wall(f"    • {err}"))
        val_lines.append(_wall("    Action: skipping on-chain post"))
        val_lines.append(_wall(""))
        val_lines.append(_bot())
        _log_block("\n".join(val_lines))
        notify_warning(
            f"*{market_label}*: Skipping on-chain post\n" + "\n".join(f"• {e}" for e in validation_errors),
            context="Validation Failed",
        )
        return forecasts, None

    log_forecast_to_s3(
        market_label,
        forecasts,
        regime_signals.regime.value,
        metadata={
            "r0_pct": r0_wad / WAD * 100,
            "data_points": len(rates_wad),
            "network": market.network,
            "chain_id": market.chain_id,
            "drift_warnings": drift_warnings,
            "models_used": {
                "cir": cir_params is not None,
                "arima": arima_result is not None,
                "garch": garch_result is not None,
                "structural": structural_params is not None or staking_structural_params is not None,
            },
        },
    )

    publish_cloudwatch_metrics(market_label, forecasts, regime_signals.regime.value)

    tx_result = None
    if market.oracle_address:
        payload = build_post_payload(forecasts, market.oracle_address, market_label)
        tx_result = post_forecasts(payload, chain_id=market.chain_id, network=market.network, dry_run=dry_run)

    if tx_result:
        val_lines.append(_wall(_dot("    On-chain", f"tx={tx_result}")))
    elif market.oracle_address:
        val_lines.append(_wall("  ✖ Failed to post on-chain"))
    else:
        val_lines.append(_wall("    On-chain ........ [SKIP] no oracle address"))

    # Post risk rates to RiskRateOracle
    risk_tx_result = None
    if market.risk_oracle_address:
        risk_payload = build_risk_rate_payload(forecasts, market.risk_oracle_address, market_label)
        risk_tx_result = post_risk_rates(
            risk_payload, chain_id=market.chain_id, network=market.network, dry_run=dry_run,
        )

    if risk_tx_result:
        val_lines.append(_wall(_dot("    Risk oracle", f"tx={risk_tx_result}")))
    elif market.risk_oracle_address:
        val_lines.append(_wall("  ✖ Failed to post risk rates"))
    else:
        val_lines.append(_wall("    Risk oracle ..... [SKIP] no address"))

    val_lines.append(_wall(""))
    val_lines.append(_bot())
    _log_block("\n".join(val_lines))

    return forecasts, risk_tx_result


def lambda_handler(event=None, context=None):
    """
    AWS Lambda entry point.

    Fan-out pattern:
    - No "market" key in event → orchestrator mode: invoke self once per market
    - "market" key in event → worker mode: run pipeline for that single market

    Can also be invoked locally for testing:
        python handler.py [--dry-run]
    """
    event = event or {}
    if "market" in event:
        return _run_worker(event, context)
    else:
        return _orchestrate(event, context)


def _orchestrate(event, context):
    """Fan out: invoke self once per active market."""
    dry_run = event.get("dry_run", False)
    filter_network = event.get("network")
    filter_market_name = event.get("filter_market")  # optional: test a single market without worker mode

    markets = MARKETS
    if filter_network:
        markets = [m for m in markets if m.network == filter_network]
    if filter_market_name:
        markets = [m for m in markets if m.rate_name == filter_market_name]

    # Single startup notification listing ALL markets about to be dispatched
    notify_startup(
        mode="DRY RUN" if dry_run else "LIVE",
        markets=", ".join(f"{m.rate_name}@{m.network}" for m in markets),
        mc_paths=MODEL_CONFIG.mc_num_paths,
        tenors=" / ".join(f"{t // 86400}d" for t in TENOR_BUCKETS_SECONDS),
    )

    # Determine if we can fan out via Lambda invoke (running in AWS)
    function_name = ""
    if context and hasattr(context, "function_name"):
        function_name = context.function_name
    else:
        function_name = os.environ.get("AWS_LAMBDA_FUNCTION_NAME", "")

    can_fan_out = bool(function_name)

    invoked = []
    skipped = []
    for m in markets:
        if not m.oracle_address and not dry_run:
            logger.info(f"Skipping {m.rate_name}@{m.network} — no oracle address")
            skipped.append(f"{m.rate_name}@{m.network}")
            continue

        payload = {"market": m.rate_name, "network": m.network, "dry_run": dry_run}

        if can_fan_out:
            # Async self-invocation — each worker runs within its own 900s timeout
            client = boto3.client("lambda", region_name=os.environ.get("AWS_REGION", "us-east-1"))
            client.invoke(
                FunctionName=function_name,
                InvocationType="Event",
                Payload=json.dumps(payload),
            )
            logger.info(f"Invoked worker for {m.rate_name}@{m.network}")
        else:
            # Local fallback: run sequentially in-process
            logger.info(f"Running worker in-process for {m.rate_name}@{m.network}")
            _run_worker(payload, context)

        invoked.append(f"{m.rate_name}@{m.network}")

    logger.info(f"Orchestrator done: invoked={invoked}, skipped={skipped}")
    notify_dispatch(invoked, skipped)
    return {
        "statusCode": 200,
        "body": {"invoked_markets": invoked, "skipped_markets": skipped},
    }


def _run_worker(event, context):
    """Run the full pipeline for a single market."""
    start_time = time.time()
    dry_run = event.get("dry_run", False)
    filter_network = event.get("network")
    filter_market = event.get("market")

    try:
        return _run_pipeline(start_time, dry_run, filter_network, filter_market)
    except Exception as e:
        market_ctx = f"{filter_market}@{filter_network}" if filter_market else "unknown"
        logger.error(f"Pipeline failed for {market_ctx}: {e}", exc_info=True)
        notify_error(e, context=f"Pipeline Crashed: {market_ctx}")
        raise


def _read_onchain_forecasts(market) -> List[OnChainForecast]:
    """Read current forecasts from the on-chain oracle contract (source of truth for σ gate)."""
    from config import FIXED_RATE_PRICING_ORACLE_ABI, TENOR_BUCKETS_SECONDS
    from web3 import Web3
    from rpc import make_web3_with_fallback

    if not market.oracle_address:
        return []

    try:
        w3 = make_web3_with_fallback(market.network)

        # Minimal ABI for getForecast view call
        get_forecast_abi = [
            {
                "inputs": [{"name": "tenorSeconds", "type": "uint256"}],
                "name": "getForecast",
                "outputs": [
                    {
                        "components": [
                            {"name": "baseRate", "type": "int256"},
                            {"name": "ciLower", "type": "int256"},
                            {"name": "ciUpper", "type": "int256"},
                            {"name": "stdDev", "type": "uint256"},
                            {"name": "updatedAt", "type": "uint256"},
                        ],
                        "name": "",
                        "type": "tuple",
                    }
                ],
                "stateMutability": "view",
                "type": "function",
            }
        ]

        contract = w3.eth.contract(
            address=Web3.to_checksum_address(market.oracle_address),
            abi=get_forecast_abi,
        )

        results = []
        for tenor in TENOR_BUCKETS_SECONDS:
            f = contract.functions.getForecast(tenor).call()
            results.append(OnChainForecast(
                tenor_seconds=tenor,
                base_rate_wad=f[0],
                std_dev_wad=f[3],
                updated_at=f[4],
            ))

        has_data = any(r.updated_at > 0 for r in results)
        if has_data:
            logger.info(f"Read {len(results)} on-chain forecasts from {market.oracle_address}")
        else:
            logger.info(f"On-chain oracle {market.oracle_address} has no forecasts yet (fresh contract)")

        return results

    except Exception as e:
        logger.warning(f"Failed to read on-chain forecasts: {e} — skipping σ gate")
        return []


def _run_pipeline(start_time: float, dry_run: bool, filter_network, filter_market):
    markets = MARKETS
    if filter_network:
        markets = [m for m in markets if m.network == filter_network]
    if filter_market:
        markets = [m for m in markets if m.rate_name == filter_market]

    if not markets:
        logger.error(f"No market found for market={filter_market}, network={filter_network}")
        return {"statusCode": 400, "body": {"error": "market not found"}}

    # Gate: skip markets without oracle_address (only in production)
    if not dry_run:
        markets = [m for m in markets if m.oracle_address]
        if not markets:
            logger.info(f"Skipping {filter_market}@{filter_network} — no oracle address")
            return {"statusCode": 200, "body": {"skipped": True, "reason": "no oracle address"}}

    _log_block(_startup_banner(
        dry_run, markets, MODEL_CONFIG.mc_num_paths,
        [t // 86400 for t in TENOR_BUCKETS_SECONDS],
    ))

    # ── Exogenous factors (each worker fetches independently) ──
    btc_prices = fetch_btc_price_history(days=90)
    btc_vol = calculate_btc_realized_vol(btc_prices) if not btc_prices.empty else None

    usdc_supply_delta = None
    try:
        current_supply = fetch_usdc_total_supply("base")
        if current_supply is not None:
            prev_supply_data = load_json("usdc_supply_prev")
            if prev_supply_data and "supply" in prev_supply_data:
                prev_supply = int(prev_supply_data["supply"])
                if prev_supply > 0:
                    usdc_supply_delta = (current_supply - prev_supply) / prev_supply
            save_json({"supply": str(current_supply)}, "usdc_supply_prev")
    except Exception as e:
        logger.warning(f"USDC supply fetch failed: {e}")

    fed_funds_rate = None
    try:
        fred_df = fetch_fred_series(FRED_FED_FUNDS, lookback_days=90)
        if not fred_df.empty:
            fed_funds_rate = float(fred_df["value"].iloc[-1]) / 100
    except Exception as e:
        logger.warning(f"FRED fetch failed: {e}")

    competing_yield = None
    n_competing_pools = 0
    try:
        competing_rates = []
        for pool_name, pool_id in COMPETING_YIELD_POOLS.items():
            pool_df = fetch_pool_history(pool_id, pool_name)
            if not pool_df.empty and "apy_base" in pool_df.columns:
                latest_apy = pool_df["apy_base"].iloc[-1]
                if latest_apy > 0:
                    competing_rates.append(latest_apy / 100)
        if competing_rates:
            competing_yield = float(np.mean(competing_rates))
            n_competing_pools = len(competing_rates)
    except Exception as e:
        logger.warning(f"Competing yield fetch failed: {e}")

    tvl_correlation = None
    try:
        aave_tvl = fetch_protocol_tvl("aave-v3", lookback_days=90)
        morpho_tvl = fetch_protocol_tvl("morpho-blue", lookback_days=90)
        if aave_tvl is not None and morpho_tvl is not None:
            tvl_correlation = compute_tvl_correlation(aave_tvl, morpho_tvl, window=30)
    except Exception as e:
        logger.warning(f"TVL correlation fetch failed: {e}")

    # ── Exogenous factors summary ──
    factor_lines = [_section("EXOGENOUS FACTORS")]
    _fv = lambda v, fmt, suffix="": f"{v:{fmt}}{suffix}" if v is not None else "[SKIP]"
    factor_lines.append(_wall(_dot("BTC 30d vol", _fv(btc_vol, ".1%"))))
    factor_lines.append(_wall(_dot("USDC supply Δ", _fv(usdc_supply_delta, "+.3%"))))
    factor_lines.append(_wall(_dot("Fed funds rate", _fv(fed_funds_rate, ".2%"))))
    cy_val = f"{competing_yield * 100:.2f}% ({n_competing_pools} pools)" if competing_yield else "[SKIP]"
    factor_lines.append(_wall(_dot("Competing yield", cy_val)))
    factor_lines.append(_wall(_dot("TVL correlation", _fv(tvl_correlation, ".3f"))))
    factor_lines.append(_section_end())
    _log_block("\n".join(factor_lines))

    all_forecasts: Dict[str, List[TenorForecast]] = {}
    all_risk_tx_results: Dict[str, str] = {}

    # --- Pass 1: Preprocess all markets (typically just 1 in worker mode) ---
    preprocessed_markets: List[PreprocessedMarket] = []
    for market in markets:
        pp = preprocess_market(market)
        if pp is not None:
            preprocessed_markets.append(pp)

    # ── Data ingestion summary ──
    ingest_lines = [_section("DATA INGESTION")]
    for pp in preprocessed_markets:
        rate_pct = pp.r0_wad / WAD * 100
        ingest_lines.append(_wall(f"  ▸ {pp.market_label}"))
        ingest_lines.append(_wall(f"    Points: {len(pp.rates_wad):,} hourly  │  Borrow Rate: {rate_pct:.2f}%"))
        if pp.rpc_total_blocks > 0:
            ok_blocks = pp.rpc_total_blocks - pp.rpc_errors
            pct = ok_blocks / pp.rpc_total_blocks * 100
            status = "[OK]" if pp.rpc_errors == 0 else "[DEGRADED]" if pct > 50 else "[FAILING]"
            ingest_lines.append(_wall(
                f"    RPC: {ok_blocks}/{pp.rpc_total_blocks} blocks ({pct:.0f}%) {status}"
            ))
        else:
            ingest_lines.append(_wall("    RPC: N/A (non-RPC source)"))
    if not preprocessed_markets:
        ingest_lines.append(_wall("  [SKIP] No markets preprocessed"))
    ingest_lines.append(_section_end())
    _log_block("\n".join(ingest_lines))

    # --- VAR fitting: cross-rate dynamics if 2+ markets preprocessed ---
    var_forecasts: Dict[str, np.ndarray] = {}
    var_residuals_map: Dict[str, np.ndarray] = {}
    granger_result = None
    if len(preprocessed_markets) >= 2:
        try:
            pp1, pp2 = preprocessed_markets[0], preprocessed_markets[1]

            # Granger causality test: gate VAR inclusion on significance
            granger_result = granger_causality_test(
                pp1.rates_wad, pp2.rates_wad, max_lag=7,
            )

            if granger_result["var_justified"]:
                var_result = fit_var(pp1.rates_wad, pp2.rates_wad, max_lags=MODEL_CONFIG.var_max_lags)
                if var_result is not None:
                    var_forecasts[pp1.market_label] = var_result.point_forecast[:, 0]
                    var_forecasts[pp2.market_label] = var_result.point_forecast[:, 1]
                    var_residuals_map[pp1.market_label] = var_result.residuals[:, 0]
                    var_residuals_map[pp2.market_label] = var_result.residuals[:, 1]
            else:
                logger.info("Granger causality test: VAR not justified — skipping VAR fitting")
        except Exception as e:
            logger.warning(f"VAR cross-rate fitting failed: {e}")

    # ── VAR cross-rate summary ──
    var_lines = [_section("CROSS-RATE DYNAMICS")]
    if granger_result:
        pp1, pp2 = preprocessed_markets[0], preprocessed_markets[1]
        gc_str = (
            f"r2→r1={'✓' if granger_result['rate2_causes_rate1'] else '✗'}, "
            f"r1→r2={'✓' if granger_result['rate1_causes_rate2'] else '✗'}"
        )
        var_lines.append(_wall(f"  Granger: {gc_str}"))
    if var_forecasts:
        pp1, pp2 = preprocessed_markets[0], preprocessed_markets[1]
        var_lines.append(_wall(f"  VAR({var_result.selected_lag}) fitted: {pp1.market_label} ↔ {pp2.market_label}"))
        var_lines.append(_wall(f"  Residuals: {len(var_result.residuals)} samples for bootstrap"))
    elif granger_result and not granger_result["var_justified"]:
        var_lines.append(_wall("  [SKIP] Granger test: no significant cross-rate causality"))
    else:
        var_lines.append(_wall("  [SKIP] Need 2+ markets for VAR"))
    var_lines.append(_section_end())
    _log_block("\n".join(var_lines))

    # --- Pass 2: Calibrate + ensemble + post per market ---
    for pp in preprocessed_markets:
        market_label = pp.market_label
        var_pf = var_forecasts.get(market_label)
        var_resid = var_residuals_map.get(market_label) if var_residuals_map else None

        cached_model_errors = None
        try:
            errors_key = f"model_errors_{pp.market.rate_name}_{pp.market.network}"
            cached_model_errors = load_json(errors_key)
        except Exception:
            pass

        forecasts, risk_tx = run_pipeline_for_market(
            market=pp.market,
            btc_vol=btc_vol,
            usdc_supply_delta=usdc_supply_delta,
            fed_funds_rate=fed_funds_rate,
            competing_yield=competing_yield,
            tvl_correlation=tvl_correlation,
            dry_run=dry_run,
            preprocessed=pp,
            var_point_forecast=var_pf,
            var_residuals=var_resid,
            model_errors=cached_model_errors,
        )
        if forecasts:
            all_forecasts[market_label] = forecasts
        if risk_tx:
            all_risk_tx_results[market_label] = risk_tx
        gc.collect()

    elapsed = time.time() - start_time
    summary = format_forecast_summary(all_forecasts, elapsed)
    _log_block(summary)

    # Per-market completion notification (worker mode = single market)
    market_label = filter_market or "unknown"
    if filter_network:
        market_label = f"{filter_market}@{filter_network}"
    posted_onchain = any(
        m.oracle_address for m in markets
        if f"{m.rate_name}@{m.network}" in all_forecasts
    )
    notify_market_result(market_label, summary, elapsed, posted_onchain, dry_run=dry_run)

    # Risk rate summary + Slack notification
    if all_forecasts:
        risk_summary = format_risk_rate_summary(
            all_forecasts, all_risk_tx_results, MODEL_CONFIG.lp_win_rate_percentile,
        )
        _log_block(risk_summary)
        risk_posted = bool(all_risk_tx_results)
        notify_risk_rate_result(market_label, risk_summary, risk_posted, dry_run=dry_run)

    return {
        "statusCode": 200,
        "body": {
            "rates_processed": list(all_forecasts.keys()),
            "elapsed_seconds": round(elapsed, 1),
        },
    }


if __name__ == "__main__":
    os.environ.setdefault("AWS_PROFILE", "kairos")
    dry_run = "--dry-run" in sys.argv
    lambda_handler(event={"dry_run": dry_run})
