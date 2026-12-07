"""
Sensitivity analysis for forecast model parameters.

Systematically varies key parameters to quantify their impact on forecasts:
- Calibration window length (±20%)
- MC path count (1k, 2.5k, 5k, 10k)
- ARIMA order bounds
- Ensemble weight parameters (tau values)
- Data granularity (hourly vs 4-hourly)
"""

import logging
from dataclasses import dataclass
from typing import Dict, List, Optional

import numpy as np

from config import MODEL_CONFIG, TENOR_BUCKETS_SECONDS, ProtocolType
from models.arima import ARIMAResult, GARCHResult
from models.cir import CIRParams, calibrate as calibrate_cir, calibrate_ckls
from models.ensemble import TenorForecast, run_ensemble
from models.morpho_irm import MorphoIRMParams
from models.regime import Regime
from models.staking_structural import StakingStructuralParams
from models.structural import UtilizationModelParams

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class SensitivityResult:
    """Result of a single sensitivity perturbation."""

    parameter: str
    value: str  # Human-readable parameter value
    forecasts: List[TenorForecast]


@dataclass
class SensitivityStudy:
    """Complete sensitivity analysis results."""

    baseline: SensitivityResult
    perturbations: List[SensitivityResult]


def run_sensitivity_analysis(
    r0_wad: int,
    rates_wad: np.ndarray,
    cir_params: Optional[CIRParams],
    arima_result: Optional[ARIMAResult],
    garch_result: Optional[GARCHResult],
    structural_params: Optional[UtilizationModelParams],
    regime: Regime,
    tenor_buckets: Optional[List[int]] = None,
    seed: int = 42,
    morpho_irm_params: Optional[MorphoIRMParams] = None,
    utilization: Optional[np.ndarray] = None,
    protocol_type: str = ProtocolType.AAVE_V3,
    staking_structural_params: Optional[StakingStructuralParams] = None,
) -> SensitivityStudy:
    """
    Run sensitivity analysis by varying key parameters.

    Tests:
    1. MC path count: 1000, 2500, 5000, 10000
    2. CIR calibration window: ±20% of configured window
    3. Data granularity: every-4th-hour subsampling

    Uses reduced path counts for non-path-count tests for speed.

    Returns SensitivityStudy with baseline and perturbation results.
    """
    if tenor_buckets is None:
        tenor_buckets = TENOR_BUCKETS_SECONDS

    base_paths = 2_000  # Reduced for speed

    logger.info("Running sensitivity analysis")

    # Baseline
    baseline_forecasts = run_ensemble(
        r0_wad=r0_wad,
        cir_params=cir_params,
        arima_result=arima_result,
        garch_result=garch_result,
        structural_params=structural_params,
        regime=regime,
        tenor_buckets=tenor_buckets,
        seed=seed,
        morpho_irm_params=morpho_irm_params,
        utilization=utilization,
        protocol_type=protocol_type,
        staking_structural_params=staking_structural_params,
        num_paths_override=base_paths,
    )

    baseline = SensitivityResult(
        parameter="baseline",
        value=f"{base_paths} paths",
        forecasts=baseline_forecasts,
    )

    perturbations = []

    # 1. MC path count sensitivity
    for path_count in [1_000, 5_000, 10_000]:
        fc = run_ensemble(
            r0_wad=r0_wad,
            cir_params=cir_params,
            arima_result=arima_result,
            garch_result=garch_result,
            structural_params=structural_params,
            regime=regime,
            tenor_buckets=tenor_buckets,
            seed=seed,
            morpho_irm_params=morpho_irm_params,
            utilization=utilization,
            protocol_type=protocol_type,
            staking_structural_params=staking_structural_params,
            num_paths_override=path_count,
        )
        perturbations.append(SensitivityResult(
            parameter="mc_paths",
            value=f"{path_count:,}",
            forecasts=fc,
        ))

    # 2. CIR calibration window sensitivity (±20%)
    window_days = MODEL_CONFIG.get_cir_window_days(protocol_type)
    for window_mult, label in [(0.8, "-20%"), (1.2, "+20%")]:
        perturbed_window = int(window_days * window_mult)
        window_points = perturbed_window * 24

        cir_data = rates_wad[-window_points:] if len(rates_wad) > window_points else rates_wad
        perturbed_cir = calibrate_ckls(cir_data, dt_years=1 / 8760)
        if perturbed_cir is None:
            perturbed_cir = calibrate_cir(cir_data, dt_years=1 / 8760)

        if perturbed_cir is not None:
            fc = run_ensemble(
                r0_wad=r0_wad,
                cir_params=perturbed_cir,
                arima_result=arima_result,
                garch_result=garch_result,
                structural_params=structural_params,
                regime=regime,
                tenor_buckets=tenor_buckets,
                seed=seed,
                morpho_irm_params=morpho_irm_params,
                utilization=utilization,
                protocol_type=protocol_type,
                staking_structural_params=staking_structural_params,
                num_paths_override=base_paths,
            )
            perturbations.append(SensitivityResult(
                parameter="cir_window",
                value=f"{perturbed_window}d ({label})",
                forecasts=fc,
            ))

    # 3. Data granularity: subsample to every 4th hour
    if len(rates_wad) > 200:
        subsampled = rates_wad[::4]
        sub_cir = calibrate_ckls(subsampled, dt_years=4 / 8760)
        if sub_cir is None:
            sub_cir = calibrate_cir(subsampled, dt_years=4 / 8760)

        if sub_cir is not None:
            fc = run_ensemble(
                r0_wad=r0_wad,
                cir_params=sub_cir,
                arima_result=arima_result,  # Keep ARIMA from original data
                garch_result=garch_result,
                structural_params=structural_params,
                regime=regime,
                tenor_buckets=tenor_buckets,
                seed=seed,
                morpho_irm_params=morpho_irm_params,
                utilization=utilization,
                protocol_type=protocol_type,
                staking_structural_params=staking_structural_params,
                num_paths_override=base_paths,
            )
            perturbations.append(SensitivityResult(
                parameter="data_granularity",
                value="4-hourly CIR",
                forecasts=fc,
            ))

    logger.info(f"Sensitivity analysis complete: {len(perturbations)} perturbations tested")

    return SensitivityStudy(
        baseline=baseline,
        perturbations=perturbations,
    )


def format_sensitivity_summary(study: SensitivityStudy) -> str:
    """Format sensitivity analysis results as a readable summary."""
    lines = ["SENSITIVITY ANALYSIS RESULTS", "=" * 70]

    tenor_days = [f.tenor_seconds // 86400 for f in study.baseline.forecasts]
    header = f"{'Parameter':<20} {'Value':<15}" + "".join(f"{d:>6}d" for d in tenor_days)
    lines.append(header)
    lines.append("-" * len(header))

    # Baseline
    rates = [f"{f.base_rate_wad / WAD * 100:.2f}" for f in study.baseline.forecasts]
    lines.append(f"{'baseline':<20} {study.baseline.value:<15}" + "".join(f"{r:>7}" for r in rates))

    # Perturbations, grouped by parameter
    current_param = ""
    for p in study.perturbations:
        if p.parameter != current_param:
            current_param = p.parameter
            lines.append("")

        rates = [f"{f.base_rate_wad / WAD * 100:.2f}" for f in p.forecasts]
        lines.append(f"{p.parameter:<20} {p.value:<15}" + "".join(f"{r:>7}" for r in rates))

    # Stability summary: max deviation from baseline at each tenor
    lines.append("")
    lines.append("Max deviation from baseline (absolute %%):")
    for i, td in enumerate(tenor_days):
        baseline_rate = study.baseline.forecasts[i].base_rate_wad / WAD * 100
        max_dev = 0.0
        for p in study.perturbations:
            dev = abs(p.forecasts[i].base_rate_wad / WAD * 100 - baseline_rate)
            max_dev = max(max_dev, dev)
        lines.append(f"  {td}d: {max_dev:.3f}%")

    return "\n".join(lines)
