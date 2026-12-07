"""
Forecast monitoring: logging, realized comparison, drift detection.
Stores forecast ledger to S3 and publishes CloudWatch metrics.
"""

import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Dict, List, Optional

import boto3

from config import AWS_REGION, S3_BUCKET, S3_FORECAST_PREFIX
from models.ensemble import TenorForecast

logger = logging.getLogger(__name__)

WAD = 1e18


def log_forecast_to_s3(
    rate_name: str,
    forecasts: List[TenorForecast],
    regime: str,
    metadata: Optional[dict] = None,
) -> bool:
    """
    Log a complete forecast to S3 as JSON for the forecast ledger.

    S3 key: forecasts/{date}/{rate_name}.json
    """
    now = datetime.now(timezone.utc)
    s3_key = f"{S3_FORECAST_PREFIX}{now.strftime('%Y-%m-%d')}/{rate_name}_{now.strftime('%H%M')}.json"

    record = {
        "rate_name": rate_name,
        "timestamp": now.isoformat(),
        "regime": regime,
        "forecasts": [
            {
                "tenor_seconds": f.tenor_seconds,
                "tenor_days": f.tenor_seconds // 86400,
                "base_rate_pct": f.base_rate_wad / WAD * 100,
                "ci_lower_pct": f.ci_lower_wad / WAD * 100,
                "ci_upper_pct": f.ci_upper_wad / WAD * 100,
                "std_dev_pct": f.std_dev_wad / WAD * 100,
                "base_rate_wad": str(f.base_rate_wad),
                "ci_lower_wad": str(f.ci_lower_wad),
                "ci_upper_wad": str(f.ci_upper_wad),
                "std_dev_wad": str(f.std_dev_wad),
            }
            for f in forecasts
        ],
        "metadata": metadata or {},
    }

    try:
        s3 = boto3.client("s3", region_name=AWS_REGION)
        s3.put_object(
            Bucket=S3_BUCKET,
            Key=s3_key,
            Body=json.dumps(record, indent=2).encode("utf-8"),
            ContentType="application/json",
        )
        logger.info(f"Forecast logged to s3://{S3_BUCKET}/{s3_key}")
        return True
    except Exception as e:
        logger.error(f"Failed to log forecast to S3: {e}")
        return False


def publish_cloudwatch_metrics(
    rate_name: str,
    forecasts: List[TenorForecast],
    regime: str,
    data_source_freshness_hours: float = 0,
) -> bool:
    """
    Publish forecast metrics to CloudWatch.

    Metrics published:
    - ForecastRate (per tenor): the median TWAR forecast
    - ForecastCIWidth (per tenor): width of confidence interval
    - ForecastStdDev (per tenor): standard deviation
    - DataSourceFreshness: hours since last data update
    """
    try:
        cw = boto3.client("cloudwatch", region_name=AWS_REGION)
        namespace = "KairosSwap/PricingOracle"

        metric_data = []

        for f in forecasts:
            tenor_days = f.tenor_seconds // 86400
            dimensions = [
                {"Name": "RateName", "Value": rate_name},
                {"Name": "TenorDays", "Value": str(tenor_days)},
            ]

            metric_data.extend(
                [
                    {
                        "MetricName": "ForecastRate",
                        "Dimensions": dimensions,
                        "Value": f.base_rate_wad / WAD * 100,
                        "Unit": "Percent",
                    },
                    {
                        "MetricName": "ForecastCIWidth",
                        "Dimensions": dimensions,
                        "Value": (f.ci_upper_wad - f.ci_lower_wad) / WAD * 100,
                        "Unit": "Percent",
                    },
                    {
                        "MetricName": "ForecastStdDev",
                        "Dimensions": dimensions,
                        "Value": f.std_dev_wad / WAD * 100,
                        "Unit": "Percent",
                    },
                ]
            )

        # Global metrics
        metric_data.append(
            {
                "MetricName": "DataSourceFreshness",
                "Dimensions": [{"Name": "RateName", "Value": rate_name}],
                "Value": data_source_freshness_hours,
                "Unit": "None",  # CloudWatch doesn't support Hours; value is in hours
            }
        )
        metric_data.append(
            {
                "MetricName": "Regime",
                "Dimensions": [{"Name": "RateName", "Value": rate_name}],
                "Value": {"STABLE": 0, "TRENDING": 1, "CRISIS": 2}.get(regime, -1),
                "Unit": "None",
            }
        )

        # CloudWatch allows max 1000 metrics per call; batch if needed
        batch_size = 25
        for i in range(0, len(metric_data), batch_size):
            batch = metric_data[i : i + batch_size]
            cw.put_metric_data(Namespace=namespace, MetricData=batch)

        logger.info(f"Published {len(metric_data)} CloudWatch metrics for {rate_name}")
        return True

    except Exception as e:
        logger.error(f"Failed to publish CloudWatch metrics: {e}")
        return False


def serialize_forecasts(forecasts: List[TenorForecast]) -> dict:
    """
    Serialize a list of TenorForecast to a JSON-safe dict.
    WAD ints are stored as strings to avoid JSON integer precision loss.
    """
    return {
        "forecasts": [
            {
                "tenor_seconds": f.tenor_seconds,
                "base_rate_wad": str(f.base_rate_wad),
                "ci_lower_wad": str(f.ci_lower_wad),
                "ci_upper_wad": str(f.ci_upper_wad),
                "std_dev_wad": str(f.std_dev_wad),
            }
            for f in forecasts
        ]
    }


def deserialize_forecasts(data: dict) -> Optional[List[TenorForecast]]:
    """
    Deserialize a dict back to a list of TenorForecast.
    Inverse of serialize_forecasts().
    Returns None if data is invalid.
    """
    if not data or "forecasts" not in data:
        return None

    try:
        return [
            TenorForecast(
                tenor_seconds=int(f["tenor_seconds"]),
                base_rate_wad=int(f["base_rate_wad"]),
                ci_lower_wad=int(f["ci_lower_wad"]),
                ci_upper_wad=int(f["ci_upper_wad"]),
                std_dev_wad=int(f["std_dev_wad"]),
            )
            for f in data["forecasts"]
        ]
    except (KeyError, ValueError, TypeError) as e:
        logger.warning(f"Failed to deserialize forecasts: {e}")
        return None


class AlertTier:
    """Multi-tier monitoring escalation levels."""

    GREEN = "GREEN"    # Within expected bounds
    YELLOW = "YELLOW"  # Realized outside 80% CI for 3+ consecutive observations
    ORANGE = "ORANGE"  # Realized outside 90% CI for 3+ consecutive observations
    RED = "RED"        # Realized outside 95% CI or regime change detected


@dataclass
class MonitoringAlert:
    """A monitoring alert with tier and details."""

    tier: str          # AlertTier value
    rate_name: str
    tenor_days: int
    message: str
    consecutive_breaches: int = 0


def check_forecast_drift(
    rate_name: str,
    new_forecasts: List[TenorForecast],
    previous_forecasts: Optional[List[TenorForecast]],
    drift_threshold_bps: int = 100,
) -> List[str]:
    """
    Check if new forecasts have drifted significantly from previous.

    Returns list of warning messages (empty if no drift detected).
    """
    if previous_forecasts is None:
        return []

    warnings = []
    prev_map = {f.tenor_seconds: f for f in previous_forecasts}

    for f in new_forecasts:
        prev = prev_map.get(f.tenor_seconds)
        if prev is None:
            continue

        drift_wad = abs(f.base_rate_wad - prev.base_rate_wad)
        drift_bps = drift_wad / 1e14  # WAD to basis points

        if drift_bps > drift_threshold_bps:
            tenor_days = f.tenor_seconds // 86400
            msg = (
                f"{rate_name} {tenor_days}d: drift {drift_bps:.0f}bp "
                f"({prev.base_rate_wad / WAD * 100:.2f}% → {f.base_rate_wad / WAD * 100:.2f}%)"
            )
            warnings.append(msg)
            logger.warning(f"DRIFT ALERT: {msg}")

    return warnings


def check_multi_tier_alerts(
    rate_name: str,
    forecasts: List[TenorForecast],
    realized_rate_wad: Optional[int],
    breach_history: Optional[dict] = None,
    regime_changed: bool = False,
) -> List[MonitoringAlert]:
    """
    Multi-tier monitoring: check if realized rates breach forecast CIs.

    Tier escalation:
    - GREEN: Realized within 80% CI (inner portion of 5-95 CI)
    - YELLOW: Realized outside 80% CI for 3+ consecutive observations
    - ORANGE: Realized outside 90% CI for 3+ consecutive observations
    - RED: Realized outside 95% CI (full CI breach) or regime change

    Args:
        rate_name: Market identifier
        forecasts: Current forecast with CI bounds
        realized_rate_wad: Current realized rate in WAD (None = skip check)
        breach_history: Dict of {tenor_days: {"80": count, "90": count, "95": count}}
        regime_changed: Whether the regime changed since last observation

    Returns list of MonitoringAlert (empty if GREEN).
    """
    alerts = []

    if realized_rate_wad is None:
        return alerts

    if breach_history is None:
        breach_history = {}

    for f in forecasts:
        tenor_days = f.tenor_seconds // 86400

        # Only compare current spot rate against short-horizon forecasts.
        # Longer-horizon CIs reflect future rate distributions, not the
        # current level, so checking spot vs 365d CI is meaningless.
        if tenor_days > 30:
            continue

        tenor_key = str(tenor_days)

        if tenor_key not in breach_history:
            breach_history[tenor_key] = {"80": 0, "90": 0, "95": 0}

        ci_width = f.ci_upper_wad - f.ci_lower_wad
        midpoint = (f.ci_upper_wad + f.ci_lower_wad) / 2

        # Compute CI bounds for different confidence levels
        # 5-95 CI is the full range. Scale inner CIs proportionally.
        ci_80_lower = int(midpoint - ci_width * 0.40)  # 80% = 10-90 percentiles
        ci_80_upper = int(midpoint + ci_width * 0.40)
        ci_90_lower = int(midpoint - ci_width * 0.45)  # 90% = 5-95 percentiles
        ci_90_upper = int(midpoint + ci_width * 0.45)
        ci_95_lower = f.ci_lower_wad  # 95% = full CI
        ci_95_upper = f.ci_upper_wad

        # Check breaches from widest to narrowest
        if realized_rate_wad < ci_95_lower or realized_rate_wad > ci_95_upper:
            breach_history[tenor_key]["95"] += 1
            breach_history[tenor_key]["90"] += 1
            breach_history[tenor_key]["80"] += 1
            alerts.append(MonitoringAlert(
                tier=AlertTier.RED,
                rate_name=rate_name,
                tenor_days=tenor_days,
                message=(
                    f"Realized rate {realized_rate_wad / WAD * 100:.2f}% outside 95% CI "
                    f"[{ci_95_lower / WAD * 100:.2f}%, {ci_95_upper / WAD * 100:.2f}%]"
                ),
                consecutive_breaches=breach_history[tenor_key]["95"],
            ))
        elif realized_rate_wad < ci_90_lower or realized_rate_wad > ci_90_upper:
            breach_history[tenor_key]["95"] = 0  # Reset higher tier
            breach_history[tenor_key]["90"] += 1
            breach_history[tenor_key]["80"] += 1
            if breach_history[tenor_key]["90"] >= 3:
                alerts.append(MonitoringAlert(
                    tier=AlertTier.ORANGE,
                    rate_name=rate_name,
                    tenor_days=tenor_days,
                    message=(
                        f"Realized rate outside 90% CI for "
                        f"{breach_history[tenor_key]['90']} consecutive observations"
                    ),
                    consecutive_breaches=breach_history[tenor_key]["90"],
                ))
        elif realized_rate_wad < ci_80_lower or realized_rate_wad > ci_80_upper:
            breach_history[tenor_key]["95"] = 0
            breach_history[tenor_key]["90"] = 0
            breach_history[tenor_key]["80"] += 1
            if breach_history[tenor_key]["80"] >= 3:
                alerts.append(MonitoringAlert(
                    tier=AlertTier.YELLOW,
                    rate_name=rate_name,
                    tenor_days=tenor_days,
                    message=(
                        f"Realized rate outside 80% CI for "
                        f"{breach_history[tenor_key]['80']} consecutive observations"
                    ),
                    consecutive_breaches=breach_history[tenor_key]["80"],
                ))
        else:
            # GREEN — reset all counters
            breach_history[tenor_key] = {"80": 0, "90": 0, "95": 0}

    # Regime change is always RED
    if regime_changed:
        alerts.append(MonitoringAlert(
            tier=AlertTier.RED,
            rate_name=rate_name,
            tenor_days=0,
            message="Regime change detected — elevated monitoring",
        ))

    for alert in alerts:
        log_fn = logger.error if alert.tier == AlertTier.RED else logger.warning
        log_fn(f"ALERT [{alert.tier}] {alert.rate_name} {alert.tenor_days}d: {alert.message}")

    return alerts


def check_adversarial_patterns(
    rate_name: str,
    utilization_history: Optional[list] = None,
    error_direction_history: Optional[list] = None,
) -> List[MonitoringAlert]:
    """
    Adversarial monitoring: detect manipulation-suggestive patterns.

    Checks:
    1. Unusual utilization spikes before oracle update times
    2. Persistent one-directional forecast errors (always over/under-predicting)

    Args:
        rate_name: Market identifier
        utilization_history: List of (timestamp, utilization) pairs around update times
        error_direction_history: List of signed errors (positive = over-predicted)

    Returns list of alerts (empty if no suspicious patterns).
    """
    alerts = []

    # 1. One-directional error persistence
    if error_direction_history and len(error_direction_history) >= 5:
        recent = error_direction_history[-10:]  # Last 10 observations
        signs = [1 if e > 0 else -1 for e in recent if e != 0]
        if len(signs) >= 5:
            same_direction_count = max(
                sum(1 for s in signs if s > 0),
                sum(1 for s in signs if s < 0),
            )
            if same_direction_count >= len(signs) * 0.8:
                direction = "over" if sum(signs) > 0 else "under"
                alerts.append(MonitoringAlert(
                    tier=AlertTier.YELLOW,
                    rate_name=rate_name,
                    tenor_days=0,
                    message=(
                        f"Persistent {direction}-prediction: "
                        f"{same_direction_count}/{len(signs)} errors in same direction"
                    ),
                    consecutive_breaches=same_direction_count,
                ))

    # 2. Utilization spike detection around oracle updates
    if utilization_history and len(utilization_history) >= 6:
        utils = [u for _, u in utilization_history]
        if len(utils) >= 6:
            pre_update = utils[-6:-2]   # 4 observations before update
            at_update = utils[-2:]       # 2 observations at update time
            if pre_update and at_update:
                pre_mean = sum(pre_update) / len(pre_update)
                at_mean = sum(at_update) / len(at_update)
                spike = abs(at_mean - pre_mean)
                if spike > 0.05:  # >5% utilization spike around update
                    alerts.append(MonitoringAlert(
                        tier=AlertTier.ORANGE,
                        rate_name=rate_name,
                        tenor_days=0,
                        message=(
                            f"Utilization spike of {spike:.1%} detected around oracle update "
                            f"(pre={pre_mean:.1%}, at_update={at_mean:.1%})"
                        ),
                    ))

    for alert in alerts:
        logger.warning(f"ADVERSARIAL [{alert.tier}] {alert.rate_name}: {alert.message}")

    return alerts
