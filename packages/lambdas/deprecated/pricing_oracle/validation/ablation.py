"""
Component ablation testing for the forecast ensemble.

Tests individual model components in isolation and compares against the
full ensemble to validate that each component contributes meaningfully.

Ablation configurations:
1. CIR-alone — mean-reversion only
2. ARIMA-alone — time-series momentum only
3. Structural-alone — utilization model only
4. Ensemble without regime switching — static STABLE weights
5. Ensemble with static weights — no adaptive/inverse-variance blending
"""

import logging
from dataclasses import dataclass
from typing import Dict, List, Optional

import numpy as np

from config import MODEL_CONFIG, TENOR_BUCKETS_SECONDS, ProtocolType
from models.arima import ARIMAResult, GARCHResult
from models.cir import CIRParams
from models.ensemble import TenorForecast, compute_twar, run_ensemble
from models.morpho_irm import MorphoIRMParams
from models.regime import Regime, get_regime_weights
from models.staking_structural import StakingStructuralParams
from models.structural import UtilizationModelParams

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class AblationResult:
    """Result of a single ablation configuration."""

    name: str
    forecasts: List[TenorForecast]
    description: str


@dataclass
class AblationStudy:
    """Complete ablation study results."""

    full_ensemble: AblationResult
    ablations: List[AblationResult]


def run_ablation_study(
    r0_wad: int,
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
    num_paths: int = 2_000,  # Reduced for speed — ablation is diagnostic
) -> AblationStudy:
    """
    Run component ablation study.

    Runs the full ensemble and each ablated variant, returning forecasts
    for comparison. Uses fewer MC paths than production for speed.

    Args:
        All model parameters as passed to run_ensemble().
        num_paths: MC paths per ablation (lower than production for speed).

    Returns AblationStudy with full ensemble and all ablation results.
    """
    if tenor_buckets is None:
        tenor_buckets = TENOR_BUCKETS_SECONDS

    logger.info(f"Running ablation study with {num_paths} paths per configuration")

    # Full ensemble (baseline)
    full_forecasts = run_ensemble(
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
        num_paths_override=num_paths,
    )

    full_result = AblationResult(
        name="full_ensemble",
        forecasts=full_forecasts,
        description="Full ensemble with all models and regime-adaptive weights",
    )

    ablations = []

    # 1. CIR-alone
    if cir_params is not None:
        cir_only = run_ensemble(
            r0_wad=r0_wad,
            cir_params=cir_params,
            arima_result=None,
            garch_result=None,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=tenor_buckets,
            seed=seed,
            protocol_type=protocol_type,
            num_paths_override=num_paths,
        )
        ablations.append(AblationResult(
            name="cir_only",
            forecasts=cir_only,
            description="CIR mean-reversion model only (no ARIMA, no structural)",
        ))

    # 2. ARIMA-alone
    if arima_result is not None:
        arima_only = run_ensemble(
            r0_wad=r0_wad,
            cir_params=None,
            arima_result=arima_result,
            garch_result=garch_result,
            structural_params=None,
            regime=Regime.STABLE,
            tenor_buckets=tenor_buckets,
            seed=seed,
            protocol_type=protocol_type,
            num_paths_override=num_paths,
        )
        ablations.append(AblationResult(
            name="arima_only",
            forecasts=arima_only,
            description="ARIMA + GARCH only (no CIR, no structural)",
        ))

    # 3. Structural-alone
    has_structural = (
        structural_params is not None
        or morpho_irm_params is not None
        or staking_structural_params is not None
    )
    if has_structural:
        struct_only = run_ensemble(
            r0_wad=r0_wad,
            cir_params=None,
            arima_result=None,
            garch_result=None,
            structural_params=structural_params,
            regime=Regime.STABLE,
            tenor_buckets=tenor_buckets,
            seed=seed,
            morpho_irm_params=morpho_irm_params,
            utilization=utilization,
            protocol_type=protocol_type,
            staking_structural_params=staking_structural_params,
            num_paths_override=num_paths,
        )
        ablations.append(AblationResult(
            name="structural_only",
            forecasts=struct_only,
            description="Structural model only (no CIR, no ARIMA)",
        ))

    # 4. Ensemble without regime switching (force STABLE regime)
    no_regime = run_ensemble(
        r0_wad=r0_wad,
        cir_params=cir_params,
        arima_result=arima_result,
        garch_result=garch_result,
        structural_params=structural_params,
        regime=Regime.STABLE,  # Force STABLE regardless of detection
        tenor_buckets=tenor_buckets,
        seed=seed,
        morpho_irm_params=morpho_irm_params,
        utilization=utilization,
        protocol_type=protocol_type,
        staking_structural_params=staking_structural_params,
        num_paths_override=num_paths,
    )
    ablations.append(AblationResult(
        name="no_regime_switching",
        forecasts=no_regime,
        description="Full ensemble but forced to STABLE regime (no regime adaptation)",
    ))

    # 5. Ensemble with static equal weights (no inverse-variance, no horizon fading)
    # Achieved by passing model_errors=None and noting that the default weights
    # already adapt by horizon — so we explicitly pass equal-weight errors
    equal_errors = {"cir": 1.0, "arima": 1.0, "structural": 1.0}
    static_weights = run_ensemble(
        r0_wad=r0_wad,
        cir_params=cir_params,
        arima_result=arima_result,
        garch_result=garch_result,
        structural_params=structural_params,
        regime=regime,
        tenor_buckets=tenor_buckets,
        seed=seed,
        model_errors=equal_errors,  # Equal errors → equal inverse-variance weights
        morpho_irm_params=morpho_irm_params,
        utilization=utilization,
        protocol_type=protocol_type,
        staking_structural_params=staking_structural_params,
        num_paths_override=num_paths,
    )
    ablations.append(AblationResult(
        name="static_equal_weights",
        forecasts=static_weights,
        description="Ensemble with equal inverse-variance weights (all models weighted equally)",
    ))

    logger.info(
        f"Ablation study complete: {len(ablations)} configurations tested"
    )

    return AblationStudy(
        full_ensemble=full_result,
        ablations=ablations,
    )


def format_ablation_summary(study: AblationStudy) -> str:
    """Format ablation study results as a readable summary."""
    lines = ["ABLATION STUDY RESULTS", "=" * 60]

    # Header row
    tenor_days = [f.tenor_seconds // 86400 for f in study.full_ensemble.forecasts]
    header = f"{'Config':<25}" + "".join(f"{d:>6}d" for d in tenor_days)
    lines.append(header)
    lines.append("-" * len(header))

    # Full ensemble baseline
    rates = [f"{f.base_rate_wad / WAD * 100:.2f}" for f in study.full_ensemble.forecasts]
    lines.append(f"{'full_ensemble':<25}" + "".join(f"{r:>7}" for r in rates))

    # Each ablation
    for ablation in study.ablations:
        rates = [f"{f.base_rate_wad / WAD * 100:.2f}" for f in ablation.forecasts]
        lines.append(f"{ablation.name:<25}" + "".join(f"{r:>7}" for r in rates))

    lines.append("")

    # CI width comparison
    lines.append("CI Width (95% - 5%):")
    ci_widths = [
        f"{(f.ci_upper_wad - f.ci_lower_wad) / WAD * 100:.2f}"
        for f in study.full_ensemble.forecasts
    ]
    lines.append(f"{'full_ensemble':<25}" + "".join(f"{w:>7}" for w in ci_widths))

    for ablation in study.ablations:
        ci_widths = [
            f"{(f.ci_upper_wad - f.ci_lower_wad) / WAD * 100:.2f}"
            for f in ablation.forecasts
        ]
        lines.append(f"{ablation.name:<25}" + "".join(f"{w:>7}" for w in ci_widths))

    return "\n".join(lines)
