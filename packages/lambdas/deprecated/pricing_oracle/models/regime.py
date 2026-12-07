"""
Regime detection: STABLE / TRENDING / CRISIS.

Uses a signal composite from:
- Rate volatility z-score (rolling std of rate changes)
- Utilization distance from historical mean
- BTC 30-day realized volatility (for Morpho cbBTC collateral risk)
- USDC supply delta (stablecoin health)
- Validator count volatility (ETH staking)
- Gas price z-score (ETH staking)

Regime determines ensemble model weights and Monte Carlo shock distribution.
"""

import logging
import math
from dataclasses import dataclass
from enum import Enum
from typing import Dict, Optional

import numpy as np

from config import MODEL_CONFIG, ProtocolType

logger = logging.getLogger(__name__)

WAD = 1e18


class Regime(Enum):
    STABLE = "STABLE"
    TRENDING = "TRENDING"
    CRISIS = "CRISIS"


@dataclass
class RegimeSignals:
    """Individual signal values used for regime detection."""

    rate_vol_zscore: float  # Z-score of recent rate volatility
    utilization_distance: float  # Distance from mean utilization
    btc_30d_vol: Optional[float]  # BTC annualized vol (only for Morpho)
    usdc_supply_delta: Optional[float]  # % change in USDC supply (30d)
    fed_funds_rate: Optional[float]  # Fed funds rate (decimal, e.g. 0.05 = 5%)
    competing_yield: Optional[float]  # Competing yield from other protocols
    rate_trend_signal: float  # Annualized linear trend magnitude (normalized)
    composite_score: float  # Weighted composite signal
    regime: Regime


def detect_regime(
    rates_wad: np.ndarray,
    utilization: Optional[np.ndarray] = None,
    btc_vol: Optional[float] = None,
    usdc_supply_delta: Optional[float] = None,
    fed_funds_rate: Optional[float] = None,
    competing_yield: Optional[float] = None,
    tvl_correlation: Optional[float] = None,
    protocol_type: str = ProtocolType.AAVE_V3,
    is_morpho: Optional[bool] = None,
) -> RegimeSignals:
    """
    Detect the current market regime from signal composite.

    Args:
        rates_wad: Historical rate series in WAD
        utilization: Historical utilization ratios (0-1 decimal)
        btc_vol: BTC 30d annualized volatility (decimal)
        usdc_supply_delta: USDC supply % change over 30d (decimal)
        fed_funds_rate: Federal funds rate (decimal, e.g. 0.05 = 5%)
        competing_yield: Average competing yield from other protocols (decimal)
        tvl_correlation: Rolling TVL correlation between protocols (-1 to 1)
        protocol_type: Protocol type string for weight profile selection
        is_morpho: Deprecated — use protocol_type instead. Kept for backward compat.

    Returns RegimeSignals with detected regime.
    """
    # Backward compat: if is_morpho is explicitly passed, map to protocol_type
    if is_morpho is not None:
        protocol_type = ProtocolType.MORPHO if is_morpho else ProtocolType.AAVE_V3

    config = MODEL_CONFIG

    # Signal 1: Rate volatility z-score
    rates = rates_wad.astype(float) / WAD
    if len(rates) < 30:
        rate_vol_zscore = 0.0
    else:
        rate_changes = np.diff(rates)
        rolling_window = min(24, len(rate_changes) // 2)  # 24h rolling
        if rolling_window > 0 and len(rate_changes) > rolling_window:
            recent_vol = np.std(rate_changes[-rolling_window:])
            historical_vol = np.std(rate_changes[:-rolling_window])
            historical_mean_vol = np.mean(
                [np.std(rate_changes[i : i + rolling_window])
                 for i in range(0, len(rate_changes) - rolling_window, rolling_window)]
            ) if len(rate_changes) > 2 * rolling_window else historical_vol

            if historical_vol > 0:
                rate_vol_zscore = (recent_vol - historical_mean_vol) / historical_vol
            else:
                rate_vol_zscore = 0.0
        else:
            rate_vol_zscore = 0.0

    # Signal 2: Utilization distance from mean
    if utilization is not None and len(utilization) > 10:
        util_mean = np.mean(utilization)
        util_current = utilization[-1]
        utilization_distance = abs(util_current - util_mean)
    else:
        utilization_distance = 0.0

    # Signal 3: BTC volatility (Morpho-specific)
    btc_signal = 0.0
    if btc_vol is not None:
        # Normalize: 0.6 annual vol is "normal", above 0.8 is elevated
        btc_signal = max(0, (btc_vol - 0.5) / 0.3)  # 0 at 50%, 1 at 80%

    # Signal 4: USDC supply delta
    usdc_signal = 0.0
    if usdc_supply_delta is not None:
        # Large supply decreases indicate stress
        usdc_signal = max(0, -usdc_supply_delta * 10)  # -5% supply = 0.5 signal

    # Signal 5: Fed funds rate floor
    fed_signal = 0.0
    if fed_funds_rate is not None:
        # Higher fed rate raises the floor for DeFi rates (competitive pressure)
        # 0 at 3%, 1 at 8%
        fed_signal = max(0, (fed_funds_rate - 0.03) / 0.05)

    # Signal 6: Competing yield spread
    competing_signal = 0.0
    if competing_yield is not None:
        # Current rate from rates_wad
        current_rate = float(rates_wad[-1]) / WAD if len(rates_wad) > 0 else 0
        spread = current_rate - competing_yield
        # Negative spread (competitors pay more) signals potential capital outflow
        competing_signal = max(0, -spread * 20)

    # Signal 7: TVL correlation (capital migration)
    tvl_signal = 0.0
    if tvl_correlation is not None:
        # Low/negative correlation suggests capital migration between protocols
        # Correlation < 0.3 is unusual and signals structural shift
        tvl_signal = max(0, (0.5 - tvl_correlation) * 2)  # 0 at 0.5+, 1 at -0.0

    # Signal 8: Rate trend direction (linear regression slope)
    trend_signal = 0.0
    if len(rates) >= 168:  # Need at least 7 days of hourly data
        recent_rates = rates[-168:]
        x = np.arange(len(recent_rates), dtype=float)
        x_mean = np.mean(x)
        y_mean = np.mean(recent_rates)
        denom = np.sum((x - x_mean) ** 2)
        if denom > 0:
            slope = np.sum((x - x_mean) * (recent_rates - y_mean)) / denom
            annualized_slope = slope * 8760  # Slope per hour → annualized
            # Normalize: 10% annual drift → signal 1.0, cap at 2.0
            # (DeFi rates routinely move 10-50bp/week; lower thresholds saturate too easily)
            trend_signal = min(abs(annualized_slope) / 0.10, 2.0)

    # Composite score — weight profiles keyed by protocol type
    util_normalized = utilization_distance / max(config.regime_util_distance_threshold, 0.01)

    composite = _compute_composite(
        protocol_type, rate_vol_zscore, util_normalized,
        btc_signal, usdc_signal, fed_signal, competing_signal, tvl_signal,
        trend_signal,
    )

    # Classify regime
    if composite >= config.regime_vol_zscore_crisis:
        regime = Regime.CRISIS
    elif composite >= config.regime_vol_zscore_trending:
        regime = Regime.TRENDING
    else:
        regime = Regime.STABLE

    signals = RegimeSignals(
        rate_vol_zscore=rate_vol_zscore,
        utilization_distance=utilization_distance,
        btc_30d_vol=btc_vol,
        usdc_supply_delta=usdc_supply_delta,
        fed_funds_rate=fed_funds_rate,
        competing_yield=competing_yield,
        rate_trend_signal=trend_signal,
        composite_score=composite,
        regime=regime,
    )

    logger.info(
        f"Regime detected: {regime.value} (composite={composite:.3f}, "
        f"vol_z={rate_vol_zscore:.2f}, util_dist={utilization_distance:.3f}"
        f"{f', btc_vol={btc_vol:.2f}' if btc_vol else ''})"
    )

    return signals


# Per-protocol regime signal weight profiles
# Each tuple: (rate_vol, util, btc, usdc, fed, competing, tvl, trend) — must sum to 1.0
REGIME_WEIGHT_PROFILES = {
    ProtocolType.AAVE_V3: (0.27, 0.17, 0.10, 0.10, 0.08, 0.10, 0.08, 0.10),
    ProtocolType.MORPHO: (0.20, 0.14, 0.24, 0.10, 0.08, 0.08, 0.08, 0.08),
    ProtocolType.COMPOUND_V3: (0.23, 0.23, 0.08, 0.10, 0.08, 0.10, 0.08, 0.10),
    ProtocolType.ETH_STAKING: (0.23, 0.0, 0.05, 0.15, 0.15, 0.15, 0.15, 0.12),
}


def _compute_composite(
    protocol_type: str,
    rate_vol_zscore: float,
    util_normalized: float,
    btc_signal: float,
    usdc_signal: float,
    fed_signal: float,
    competing_signal: float,
    tvl_signal: float,
    trend_signal: float,
) -> float:
    """Compute regime composite score using protocol-specific weight profile."""
    weights = REGIME_WEIGHT_PROFILES.get(
        protocol_type, REGIME_WEIGHT_PROFILES[ProtocolType.AAVE_V3]
    )
    w_rv, w_ut, w_btc, w_usdc, w_fed, w_comp, w_tvl, w_trend = weights
    return (
        w_rv * abs(rate_vol_zscore)
        + w_ut * util_normalized
        + w_btc * btc_signal
        + w_usdc * usdc_signal
        + w_fed * fed_signal
        + w_comp * competing_signal
        + w_tvl * tvl_signal
        + w_trend * trend_signal
    )


def get_regime_weights(
    regime: Regime,
    horizon_days: int,
    model_errors: Optional[Dict[str, float]] = None,
    has_var: bool = False,
) -> dict:
    """
    Get model ensemble weights based on regime and forecast horizon.

    Uses continuous exponential fading:
    - CIR weight grows with horizon (mean-reversion dominates long-term)
    - ARIMA weight decays with horizon (momentum fades)
    - Structural absorbs remainder (floored at 0.05)
    - Optional VAR model gets a share carved from ARIMA when available

    Per-regime tau parameters control fading speed.
    Optionally blends with inverse-variance weights when model_errors provided.

    Returns dict: model_name -> weight (0-1, sums to 1)
    """
    h = max(horizon_days, 1)

    # Per-regime parameters: (cir_base, tau_cir, arima_base, tau_arima)
    # tau = characteristic timescale in days for exponential fading
    regime_params = {
        Regime.CRISIS: {
            "cir_base": 0.40, "tau_cir": 30,     # CIR ramps up fast
            "arima_base": 0.25, "tau_arima": 20,  # ARIMA decays fast
        },
        Regime.TRENDING: {
            "cir_base": 0.20, "tau_cir": 90,     # CIR ramps up slowly
            "arima_base": 0.50, "tau_arima": 60,  # ARIMA decays slowly (momentum lasts)
        },
        Regime.STABLE: {
            "cir_base": 0.30, "tau_cir": 60,     # CIR moderate ramp
            "arima_base": 0.40, "tau_arima": 45,  # ARIMA moderate decay
        },
    }

    p = regime_params[regime]

    # Continuous fading
    cir_w = p["cir_base"] + (1.0 - p["cir_base"]) * (1.0 - math.exp(-h / p["tau_cir"]))
    arima_w = p["arima_base"] * math.exp(-h / p["tau_arima"])

    # Structural absorbs remainder, floored at 0.05
    structural_w = max(1.0 - cir_w - arima_w, 0.05)

    # Optional VAR: carve from ARIMA share when available
    var_w = 0.0
    if has_var:
        var_w = arima_w * 0.3  # VAR gets 30% of ARIMA's allocation
        arima_w *= 0.7

    # Normalize to sum=1.0
    total = cir_w + arima_w + structural_w + var_w
    weights = {
        "cir": cir_w / total,
        "arima": arima_w / total,
        "structural": structural_w / total,
    }
    if has_var:
        weights["var"] = var_w / total

    # Optional inverse-variance blending
    if model_errors:
        iv_weights = _inverse_variance_weights(model_errors, set(weights.keys()))
        if iv_weights:
            for k in weights:
                if k in iv_weights:
                    weights[k] = 0.5 * weights[k] + 0.5 * iv_weights[k]
            # Re-normalize after blending
            total = sum(weights.values())
            weights = {k: v / total for k, v in weights.items()}

    return weights


def _inverse_variance_weights(model_errors: Dict[str, float], model_names: set) -> Optional[Dict[str, float]]:
    """Compute inverse-variance weights from per-model error metrics."""
    available = {k: v for k, v in model_errors.items() if k in model_names and v > 0}
    if not available:
        return None

    inv_var = {k: 1.0 / (v ** 2) for k, v in available.items()}
    total = sum(inv_var.values())
    return {k: v / total for k, v in inv_var.items()}


@dataclass
class MarkovRegimeResult:
    """Result of Markov regime switching model fitting."""

    n_regimes: int
    regime_probabilities: np.ndarray  # (T, n_regimes) — smoothed probabilities
    current_regime_probs: np.ndarray  # (n_regimes,) — most recent probabilities


def fit_markov_regime_switching(
    rates_wad: np.ndarray,
    n_regimes: int = 3,
) -> Optional[MarkovRegimeResult]:
    """
    Fit a Markov regime switching model to rate data.

    Uses statsmodels MarkovRegression for probabilistic regime classification
    with endogenous switching (each regime has its own mean and variance).

    Args:
        rates_wad: Historical rate series in WAD
        n_regimes: Number of regimes (default 3: STABLE, TRENDING, CRISIS)

    Returns MarkovRegimeResult or None if fitting fails.
    """
    try:
        from statsmodels.tsa.regime_switching.markov_regression import MarkovRegression
    except ImportError:
        logger.warning("statsmodels MarkovRegression not available")
        return None

    rates = rates_wad.astype(float) / WAD

    if len(rates) < 100:
        logger.warning(f"Insufficient data for Markov regime switching ({len(rates)} points)")
        return None

    # Use rate changes for stationarity
    rate_changes = np.diff(rates) * 100  # Scale to percentage changes

    try:
        model = MarkovRegression(
            rate_changes,
            k_regimes=n_regimes,
            switching_variance=True,
        )
        result = model.fit(maxiter=200, em_iter=50, disp=False)

        # Smoothed probabilities: (T, n_regimes)
        smoothed_probs = result.smoothed_marginal_probabilities

        current_probs = smoothed_probs[-1, :] if len(smoothed_probs) > 0 else np.ones(n_regimes) / n_regimes

        logger.info(
            f"Markov regime switching ({n_regimes} regimes) fitted, "
            f"current probs: {[f'{p:.2f}' for p in current_probs]}"
        )

        return MarkovRegimeResult(
            n_regimes=n_regimes,
            regime_probabilities=smoothed_probs,
            current_regime_probs=current_probs,
        )

    except Exception as e:
        logger.error(f"Markov regime switching fitting failed: {e}")
        return None
