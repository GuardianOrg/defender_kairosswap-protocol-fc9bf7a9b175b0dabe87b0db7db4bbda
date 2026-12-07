"""
Forecast output formatter.
Converts ensemble TenorForecast results into the format needed for on-chain posting.
"""

import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Dict, List

from config import ORACLE_MAX_RATE_WAD, ORACLE_MIN_RATE_WAD
from models.ensemble import TenorForecast

logger = logging.getLogger(__name__)

WAD = 1e18


@dataclass
class OraclePostPayload:
    """Payload for a single oracle's postForecasts() call."""

    oracle_address: str
    rate_name: str
    tenors: List[int]
    base_rates: List[int]
    ci_lowers: List[int]
    ci_uppers: List[int]
    std_devs: List[int]
    timestamp: str  # ISO 8601


@dataclass
class RiskRatePostPayload:
    """Payload for a single oracle's postRiskRates() call."""

    oracle_address: str
    rate_name: str
    tenors: List[int]
    risk_rates: List[int]
    timestamp: str  # ISO 8601


@dataclass
class OnChainForecast:
    """A single tenor forecast read from the on-chain contract."""
    tenor_seconds: int
    base_rate_wad: int
    std_dev_wad: int
    updated_at: int  # unix timestamp


# 3σ gate is widened based on staleness of on-chain data.
# After STALE_HOURS the multiplier grows linearly; beyond MAX_STALE_HOURS the check is skipped.
SIGMA_BASE_MULTIPLIER = 3
STALE_HOURS = 24  # on-chain data older than this starts widening the gate
MAX_STALE_HOURS = 168  # 7 days — skip 3σ check entirely


def validate_forecasts(
    forecasts: List[TenorForecast],
    onchain_forecasts: List[OnChainForecast] = None,
) -> List[str]:
    """
    Validate forecast values before posting on-chain (circuit breaker).

    Checks:
    - ci_lower <= base_rate <= ci_upper
    - std_dev >= 0
    - All rate values within [ORACLE_MIN_RATE_WAD, ORACLE_MAX_RATE_WAD]
    - 3-sigma circuit breaker: refuse update if any tenor moves > Nσ from on-chain value,
      where N scales up with staleness (allowing catch-up after outages)

    Args:
        forecasts: Current forecasts to validate
        onchain_forecasts: Previous forecasts read from on-chain contract (source of truth)

    Returns list of error messages (empty = valid).
    """
    import time

    errors = []
    if not forecasts:
        return errors

    # Build on-chain forecast map for σ circuit breaker
    onchain_map = {}
    if onchain_forecasts:
        onchain_map = {f.tenor_seconds: f for f in onchain_forecasts}

    now = int(time.time())

    for f in forecasts:
        tenor_days = f.tenor_seconds // 86400

        # CI ordering
        if f.ci_lower_wad > f.base_rate_wad:
            errors.append(f"{tenor_days}d: ci_lower ({f.ci_lower_wad}) > base_rate ({f.base_rate_wad})")
        if f.base_rate_wad > f.ci_upper_wad:
            errors.append(f"{tenor_days}d: base_rate ({f.base_rate_wad}) > ci_upper ({f.ci_upper_wad})")

        # Non-negative std dev
        if f.std_dev_wad < 0:
            errors.append(f"{tenor_days}d: negative std_dev ({f.std_dev_wad})")

        # Rate bounds
        for label, val in [("base_rate", f.base_rate_wad), ("ci_lower", f.ci_lower_wad), ("ci_upper", f.ci_upper_wad)]:
            if val < ORACLE_MIN_RATE_WAD:
                errors.append(f"{tenor_days}d: {label} ({val}) below min ({ORACLE_MIN_RATE_WAD})")
            if val > ORACLE_MAX_RATE_WAD:
                errors.append(f"{tenor_days}d: {label} ({val}) above max ({ORACLE_MAX_RATE_WAD})")

        # σ circuit breaker against on-chain state (scales with staleness)
        prev = onchain_map.get(f.tenor_seconds)
        if prev is None or prev.updated_at == 0 or prev.std_dev_wad <= 0:
            # No on-chain data yet (fresh contract) or no std_dev — skip check
            continue

        stale_hours = (now - prev.updated_at) / 3600
        if stale_hours >= MAX_STALE_HOURS:
            # Data is ancient — skip check, allow the post to bring it current
            logger.info(f"{tenor_days}d: on-chain data is {stale_hours:.0f}h old — skipping σ gate")
            continue

        # Scale multiplier: 3σ when fresh, up to ~10σ as data ages
        if stale_hours <= STALE_HOURS:
            sigma_mult = SIGMA_BASE_MULTIPLIER
        else:
            # Linear ramp from 3σ at STALE_HOURS to 10σ at MAX_STALE_HOURS
            ramp = (stale_hours - STALE_HOURS) / (MAX_STALE_HOURS - STALE_HOURS)
            sigma_mult = SIGMA_BASE_MULTIPLIER + ramp * 7

        move_wad = abs(f.base_rate_wad - prev.base_rate_wad)
        threshold = sigma_mult * prev.std_dev_wad
        if move_wad > threshold:
            move_pct = move_wad / WAD * 100
            threshold_pct = threshold / WAD * 100
            errors.append(
                f"{tenor_days}d: {sigma_mult:.1f}σ circuit breaker — move {move_pct:.3f}% "
                f"exceeds threshold {threshold_pct:.3f}% "
                f"(on-chain={prev.base_rate_wad / WAD * 100:.2f}%, "
                f"new={f.base_rate_wad / WAD * 100:.2f}%, "
                f"age={stale_hours:.0f}h)"
            )

    if errors:
        for e in errors:
            logger.error(f"Forecast validation failed: {e}")

    return errors


def build_post_payload(
    forecasts: List[TenorForecast],
    oracle_address: str,
    rate_name: str,
) -> OraclePostPayload:
    """
    Build the on-chain posting payload from ensemble forecasts.

    Args:
        forecasts: List of TenorForecast from ensemble
        oracle_address: Contract address of the FixedRatePricingOracle
        rate_name: Human-readable name (e.g., "aave_usdc")
    """
    payload = OraclePostPayload(
        oracle_address=oracle_address,
        rate_name=rate_name,
        tenors=[f.tenor_seconds for f in forecasts],
        base_rates=[f.base_rate_wad for f in forecasts],
        ci_lowers=[f.ci_lower_wad for f in forecasts],
        ci_uppers=[f.ci_upper_wad for f in forecasts],
        std_devs=[f.std_dev_wad for f in forecasts],
        timestamp=datetime.now(timezone.utc).isoformat(),
    )

    logger.info(f"Built post payload for {rate_name}: {len(forecasts)} tenors")
    for f in forecasts:
        logger.info(
            f"  {f.tenor_seconds // 86400}d: "
            f"{f.base_rate_wad / WAD * 100:.2f}% "
            f"[{f.ci_lower_wad / WAD * 100:.2f}%, {f.ci_upper_wad / WAD * 100:.2f}%]"
        )

    return payload


def build_risk_rate_payload(
    forecasts: List[TenorForecast],
    risk_oracle_address: str,
    rate_name: str,
) -> RiskRatePostPayload:
    """
    Build the on-chain posting payload for risk rates.

    Args:
        forecasts: List of TenorForecast from ensemble (includes risk_rate_wad)
        risk_oracle_address: Contract address of the RiskRateOracle
        rate_name: Human-readable name (e.g., "aave_usdc")
    """
    payload = RiskRatePostPayload(
        oracle_address=risk_oracle_address,
        rate_name=rate_name,
        tenors=[f.tenor_seconds for f in forecasts],
        risk_rates=[f.risk_rate_wad for f in forecasts],
        timestamp=datetime.now(timezone.utc).isoformat(),
    )

    logger.info(f"Built risk rate payload for {rate_name}: {len(forecasts)} tenors")
    for f in forecasts:
        logger.info(
            f"  {f.tenor_seconds // 86400}d: risk_rate={f.risk_rate_wad / WAD * 100:.3f}%"
        )

    return payload


BOX_W = 58


def _pad_fc(text: str) -> str:
    if len(text) >= BOX_W:
        return text[:BOX_W]
    return text + " " * (BOX_W - len(text))


def _wall_fc(content: str) -> str:
    return f"║{_pad_fc(content)}║"


def _dot_fc(label: str, value: str, col: int = 24) -> str:
    prefix = f"  {label} "
    if len(prefix) >= col:
        return f"  {label} .. {value}"
    dots = "." * (col - len(prefix))
    return prefix + dots + f" {value}"


def format_forecast_summary(forecasts: Dict[str, List[TenorForecast]], elapsed: float = 0.0) -> str:
    """Format a warez-style MISSION COMPLETE summary."""
    top = "╔" + "═" * BOX_W + "╗"
    mid = "╠" + "═" * BOX_W + "╣"
    bot = "╚" + "═" * BOX_W + "╝"

    prefix = "  ░░ MISSION COMPLETE (BORROW RATES) "
    suffix = "  "
    fill = BOX_W - len(prefix) - len(suffix)
    title = prefix + "░" * max(fill, 0) + suffix

    lines = ["", top, _wall_fc(title), mid]
    lines.append(_wall_fc(_dot_fc("Markets", f"{len(forecasts)} processed")))
    lines.append(_wall_fc(_dot_fc("Elapsed", f"{elapsed:.1f}s")))
    lines.append(_wall_fc(""))

    for rate_name, tenor_forecasts in forecasts.items():
        lines.append(_wall_fc(f"  {rate_name.upper()}"))
        rate_parts = []
        current_line = "    "
        for f in tenor_forecasts:
            days = f.tenor_seconds // 86400
            part = f"{days}d={f.base_rate_wad / WAD * 100:.2f}%"
            if len(current_line) + len(part) + 3 > BOX_W:
                lines.append(_wall_fc(current_line))
                current_line = "    " + part
            else:
                current_line += ("   " if len(current_line) > 4 else "") + part
        if current_line.strip():
            lines.append(_wall_fc(current_line))

    lines.append(bot)
    return "\n".join(lines)


def format_risk_rate_summary(
    forecasts: Dict[str, List[TenorForecast]],
    risk_tx_results: Dict[str, str],
    lp_win_rate: float = 95.0,
) -> str:
    """Format a warez-style risk rate summary for Slack."""
    top = "╔" + "═" * BOX_W + "╗"
    mid = "╠" + "═" * BOX_W + "╣"
    bot = "╚" + "═" * BOX_W + "╝"

    prefix = "  ░░ LP RISK PREMIUM "
    suffix = "  "
    fill = BOX_W - len(prefix) - len(suffix)
    title = prefix + "░" * max(fill, 0) + suffix

    lines = ["", top, _wall_fc(title), mid]
    lines.append(_wall_fc(_dot_fc("LP Win Rate", f"{lp_win_rate:.0f}%")))
    lines.append(_wall_fc(_dot_fc("Markets", f"{len(forecasts)} processed")))
    lines.append(_wall_fc(""))

    for rate_name, tenor_forecasts in forecasts.items():
        tx = risk_tx_results.get(rate_name)
        status = f"tx={tx[:10]}..." if tx and tx != "DRY_RUN_SKIPPED" else ("DRY RUN" if tx else "SKIP")
        lines.append(_wall_fc(f"  {rate_name.upper()} [{status}]"))

        current_line = "    "
        for f in tenor_forecasts:
            days = f.tenor_seconds // 86400
            part = f"{days}d={f.risk_rate_wad / WAD * 100:.3f}%"
            if len(current_line) + len(part) + 3 > BOX_W:
                lines.append(_wall_fc(current_line))
                current_line = "    " + part
            else:
                current_line += ("   " if len(current_line) > 4 else "") + part
        if current_line.strip():
            lines.append(_wall_fc(current_line))

    lines.append(bot)
    return "\n".join(lines)
