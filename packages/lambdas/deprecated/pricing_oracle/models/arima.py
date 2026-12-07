"""
ARIMA/VAR + GARCH time series models.

- ARIMA: auto-order selection for univariate rate forecasting
- VAR: cross-rate dynamics (Aave ↔ Morpho)
- GARCH(1,1): volatility clustering for accurate confidence intervals

Used for short-to-medium horizon forecasting where momentum and
autocorrelation structure matters.
"""

import logging
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)

WAD = 1e18

# Lazy imports for heavy dependencies
_pmdarima = None
_statsmodels_var = None
_arch = None


def _get_pmdarima():
    global _pmdarima
    if _pmdarima is None:
        import pmdarima
        _pmdarima = pmdarima
    return _pmdarima


def _get_var():
    global _statsmodels_var
    if _statsmodels_var is None:
        from statsmodels.tsa.api import VAR
        _statsmodels_var = VAR
    return _statsmodels_var


def _get_arch():
    global _arch
    if _arch is None:
        import arch
        _arch = arch
    return _arch


@dataclass
class ARIMAResult:
    """Result of ARIMA model fitting."""

    order: Tuple[int, int, int]  # (p, d, q)
    aic: float
    forecast_mean: np.ndarray  # Point forecast per step (decimal rates)
    forecast_std: float  # Residual standard deviation


@dataclass
class VARResult:
    """Result of VAR model fitting."""

    point_forecast: np.ndarray  # (steps, 2) — decimal rates for both series
    residuals: np.ndarray  # (T-lags, 2) — fitted residuals for bootstrap
    selected_lag: int


@dataclass
class GARCHResult:
    """Result of GARCH volatility model."""

    omega: float
    alpha: float
    beta: float
    conditional_vol: np.ndarray  # Time-varying volatility
    scale: float = 1.0  # Rescaling factor used during fitting


def fit_arima(
    rates_wad: np.ndarray,
    max_order: int = 5,
    forecast_steps: int = 720,  # 30 days at hourly
) -> Optional[ARIMAResult]:
    """
    Fit auto-ARIMA model to rate time series.

    Args:
        rates_wad: Array of rates in WAD format
        max_order: Maximum p, d, q to search
        forecast_steps: Number of steps to forecast

    Returns ARIMAResult or None if fitting fails.
    """
    pmdarima = _get_pmdarima()

    rates = rates_wad.astype(float) / WAD

    if len(rates) < 100:
        logger.warning(f"Insufficient data for ARIMA ({len(rates)} points)")
        return None

    try:
        model = pmdarima.auto_arima(
            rates,
            max_p=max_order,
            max_q=max_order,
            max_d=2,
            seasonal=False,
            stepwise=True,
            suppress_warnings=True,
            error_action="ignore",
            trace=False,
        )

        forecast = model.predict(n_periods=forecast_steps)
        residual_std = float(np.std(model.resid()))

        result = ARIMAResult(
            order=model.order,
            aic=float(model.aic()),
            forecast_mean=forecast,
            forecast_std=residual_std,
        )

        logger.info(
            f"ARIMA{result.order} fitted: AIC={result.aic:.2f}, "
            f"residual_std={residual_std:.6f}"
        )
        return result

    except Exception as e:
        logger.error(f"ARIMA fitting failed: {e}")
        return None


def granger_causality_test(
    rate1_wad: np.ndarray,
    rate2_wad: np.ndarray,
    max_lag: int = 7,
    significance: float = 0.05,
) -> Dict[str, bool]:
    """
    Test Granger causality between two rate series.

    Tests whether rate2 Granger-causes rate1 (and vice versa) using
    the statsmodels implementation. This validates whether VAR is justified.

    Args:
        rate1_wad: First rate series in WAD
        rate2_wad: Second rate series in WAD
        max_lag: Maximum lag to test (spec recommends 7)
        significance: p-value threshold for significance

    Returns dict with keys:
        - "rate2_causes_rate1": True if rate2 Granger-causes rate1
        - "rate1_causes_rate2": True if rate1 Granger-causes rate2
        - "bidirectional": True if both directions significant
        - "var_justified": True if at least one direction is significant
    """
    from statsmodels.tsa.stattools import grangercausalitytests

    min_len = min(len(rate1_wad), len(rate2_wad))
    if min_len < 50:
        logger.warning(f"Insufficient data for Granger causality test ({min_len} points)")
        return {"rate2_causes_rate1": False, "rate1_causes_rate2": False,
                "bidirectional": False, "var_justified": False}

    r1 = rate1_wad[-min_len:].astype(float) / WAD
    r2 = rate2_wad[-min_len:].astype(float) / WAD

    results = {"rate2_causes_rate1": False, "rate1_causes_rate2": False}

    # Test: does rate2 Granger-cause rate1?
    try:
        data_12 = pd.DataFrame({"r1": r1, "r2": r2})
        gc_12 = grangercausalitytests(data_12, maxlag=max_lag, verbose=False)
        # Check if any lag is significant (using ssr_ftest)
        for lag in range(1, max_lag + 1):
            p_value = gc_12[lag][0]["ssr_ftest"][1]
            if p_value < significance:
                results["rate2_causes_rate1"] = True
                logger.info(f"Granger: rate2 → rate1 significant at lag {lag} (p={p_value:.4f})")
                break
    except Exception as e:
        logger.warning(f"Granger causality test (r2→r1) failed: {e}")

    # Test: does rate1 Granger-cause rate2?
    try:
        data_21 = pd.DataFrame({"r2": r2, "r1": r1})
        gc_21 = grangercausalitytests(data_21, maxlag=max_lag, verbose=False)
        for lag in range(1, max_lag + 1):
            p_value = gc_21[lag][0]["ssr_ftest"][1]
            if p_value < significance:
                results["rate1_causes_rate2"] = True
                logger.info(f"Granger: rate1 → rate2 significant at lag {lag} (p={p_value:.4f})")
                break
    except Exception as e:
        logger.warning(f"Granger causality test (r1→r2) failed: {e}")

    results["bidirectional"] = results["rate2_causes_rate1"] and results["rate1_causes_rate2"]
    results["var_justified"] = results["rate2_causes_rate1"] or results["rate1_causes_rate2"]

    logger.info(
        f"Granger causality: r2→r1={results['rate2_causes_rate1']}, "
        f"r1→r2={results['rate1_causes_rate2']}, "
        f"VAR justified={results['var_justified']}"
    )

    return results


def fit_var(
    rate1_wad: np.ndarray,
    rate2_wad: np.ndarray,
    max_lags: int = 10,
    forecast_steps: int = 720,
) -> Optional[VARResult]:
    """
    Fit VAR model for cross-rate dynamics between two rate series.

    Args:
        rate1_wad: First rate series (e.g., Aave USDC) in WAD
        rate2_wad: Second rate series (e.g., Morpho cbBTC) in WAD
        max_lags: Maximum lag order
        forecast_steps: Steps to forecast

    Returns:
        VARResult with point forecast, residuals, and selected lag,
        or None if fitting fails.
    """
    VAR = _get_var()

    min_len = min(len(rate1_wad), len(rate2_wad))
    if min_len < 50:
        logger.warning(f"Insufficient data for VAR ({min_len} points)")
        return None

    # Align and convert
    r1 = rate1_wad[-min_len:].astype(float) / WAD
    r2 = rate2_wad[-min_len:].astype(float) / WAD

    data = pd.DataFrame({"rate1": r1, "rate2": r2})

    try:
        model = VAR(data)
        # Select lag order by AIC
        lag_order = model.select_order(maxlags=min(max_lags, min_len // 3))
        selected_lag = lag_order.aic
        if selected_lag == 0:
            selected_lag = 1

        fitted = model.fit(selected_lag)
        forecast = fitted.forecast(data.values[-selected_lag:], steps=forecast_steps)
        residuals = fitted.resid.values  # (T - lags, 2)

        logger.info(
            f"VAR({selected_lag}) fitted, forecasting {forecast_steps} steps, "
            f"{len(residuals)} residuals captured"
        )
        return VARResult(
            point_forecast=forecast,
            residuals=residuals,
            selected_lag=selected_lag,
        )

    except Exception as e:
        logger.error(f"VAR fitting failed: {e}")
        return None


def fit_garch(
    rates_wad: np.ndarray,
    p: int = 1,
    q: int = 1,
) -> Optional[GARCHResult]:
    """
    Fit GARCH(p,q) model with Student-t innovations for volatility clustering.

    Returns GARCHResult with time-varying conditional volatility.
    """
    arch_module = _get_arch()

    rates = rates_wad.astype(float) / WAD
    returns = np.diff(rates)

    if len(returns) < 100:
        logger.warning(f"Insufficient data for GARCH ({len(returns)} returns)")
        return None

    try:
        # Scale returns to avoid numerical issues
        scale = np.std(returns)
        if scale == 0:
            return None
        scaled_returns = returns / scale * 100  # in percentage

        am = arch_module.arch_model(
            scaled_returns,
            vol="Garch",
            p=p,
            q=q,
            dist="StudentsT",
        )
        result = am.fit(disp="off", show_warning=False)

        # Extract conditional volatility and rescale
        cond_vol = result.conditional_volatility * scale / 100

        garch_result = GARCHResult(
            omega=float(result.params.get("omega", 0)),
            alpha=float(result.params.get("alpha[1]", 0)),
            beta=float(result.params.get("beta[1]", 0)),
            conditional_vol=cond_vol,
            scale=float(scale),
        )

        logger.info(
            f"GARCH({p},{q}) fitted: α={garch_result.alpha:.4f}, "
            f"β={garch_result.beta:.4f}, "
            f"avg_vol={np.mean(cond_vol):.6f}"
        )
        return garch_result

    except Exception as e:
        logger.error(f"GARCH fitting failed: {e}")
        return None


def simulate_arima_paths(
    arima_result: ARIMAResult,
    garch_result: Optional[GARCHResult],
    r0_wad: int,
    horizon_hours: int,
    num_paths: int = 10_000,
    rng: Optional[np.random.Generator] = None,
) -> np.ndarray:
    """
    Simulate paths using ARIMA mean forecast + GARCH volatility.

    If GARCH is not available, uses constant residual std from ARIMA.

    Returns array of shape (num_paths, horizon_hours) with rates in WAD.
    """
    if rng is None:
        rng = np.random.default_rng()

    # Use ARIMA point forecast as the mean path, anchored to current rate
    r0 = r0_wad / WAD
    mean_forecast = arima_result.forecast_mean[:horizon_hours]

    # Shift forecast so it starts at the current observed rate
    if len(mean_forecast) > 0:
        offset = r0 - mean_forecast[0]
        mean_forecast = mean_forecast + offset

    # Pad if forecast is shorter than horizon
    if len(mean_forecast) < horizon_hours:
        last_val = mean_forecast[-1] if len(mean_forecast) > 0 else r0
        mean_forecast = np.pad(
            mean_forecast,
            (0, horizon_hours - len(mean_forecast)),
            constant_values=last_val,
        )

    # Determine volatility per step
    if garch_result is not None and len(garch_result.conditional_vol) > 0:
        # Forward-step GARCH variance recursion
        scale = garch_result.scale if garch_result.scale > 0 else 1.0
        omega_raw = garch_result.omega * (scale / 100) ** 2
        alpha = garch_result.alpha
        beta = garch_result.beta
        persistence = alpha + beta

        # Initialize with last conditional variance
        h0 = float(garch_result.conditional_vol[-1]) ** 2

        # Build forward variance sequence
        h = np.zeros(horizon_hours)
        h[0] = h0
        for t in range(1, horizon_hours):
            h[t] = omega_raw + persistence * h[t - 1]
        vol_seq = np.sqrt(np.maximum(h, 1e-20))

        noise = rng.standard_normal((num_paths, horizon_hours)) * vol_seq[np.newaxis, :]
    else:
        vol = arima_result.forecast_std
        noise = rng.standard_normal((num_paths, horizon_hours)) * vol

    # Generate paths: mean + noise
    paths = mean_forecast[np.newaxis, :] + noise

    # Ensure non-negative rates
    paths = np.maximum(paths, 0)

    return (paths * WAD).astype(np.int64)
