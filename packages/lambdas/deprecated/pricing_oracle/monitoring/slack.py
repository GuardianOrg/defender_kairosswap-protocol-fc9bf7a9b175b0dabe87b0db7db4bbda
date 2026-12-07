"""
Slack logger for the Pricing Oracle Lambda.

Uses Block Kit formatting and native `requests` (already a dependency).
Fire-and-forget: Slack failures never crash the pipeline.
"""

import json
import logging
import os
from datetime import datetime, timezone
from typing import List, Optional

import requests

logger = logging.getLogger(__name__)

WEBHOOK_URL = os.environ.get("SLACK_WEBHOOK_URL")
SERVICE_NAME = "pricing-oracle"
ENVIRONMENT = os.environ.get("ENVIRONMENT", "dev")


def _post(blocks: list) -> None:
    """Post Block Kit payload to Slack. Swallows all errors."""
    if not WEBHOOK_URL:
        return
    try:
        resp = requests.post(
            WEBHOOK_URL,
            json={"blocks": blocks},
            headers={"Content-Type": "application/json"},
            timeout=5,
        )
        if not resp.ok:
            logger.warning(f"Slack responded {resp.status_code}: {resp.text[:200]}")
    except Exception as e:
        logger.warning(f"Slack post failed: {e}")


def _context_block() -> dict:
    ts = datetime.now(timezone.utc).isoformat()
    return {
        "type": "context",
        "elements": [
            {"type": "mrkdwn", "text": f"*{SERVICE_NAME}* | {ENVIRONMENT} | {ts}"},
        ],
    }


def notify_fallback(network: str, tier_name: str, chosen_url_redacted: str, primary_error: str) -> None:
    """Send a warning when pricing_oracle falls back from the primary RPC."""
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": ":warning: RPC Fallback in Use",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Network:* {network}\n"
                    f"*Now using:* {tier_name} (`{chosen_url_redacted}`)\n"
                    f"*Primary error:* `{primary_error[:500]}`"
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_startup(mode: str, markets: str, mc_paths: int, tenors: str) -> None:
    """Send startup notification when the pipeline begins."""
    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": ":white_check_mark: Borrow Rate Pricing Oracle Started", "emoji": True},
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Mode:* {mode}\n"
                    f"*Markets:* {markets}\n"
                    f"*MC Paths:* {mc_paths:,}\n"
                    f"*Tenors:* {tenors}"
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_complete(summary_text: str, elapsed: float, markets_processed: int) -> None:
    """Send mission-complete summary with the forecast output."""
    # Truncate to Slack's 3000-char limit for a section block
    if len(summary_text) > 2900:
        summary_text = summary_text[:2900] + "…"

    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": ":chart_with_upwards_trend: Forecast Complete", "emoji": True},
        },
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": f"```{summary_text}```"},
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": f"*Markets:* {markets_processed} | *Elapsed:* {elapsed:.1f}s",
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_error(error: Exception, context: Optional[str] = None) -> None:
    """Send an error alert to Slack."""
    error_text = f"{type(error).__name__}: {error}"
    if len(error_text) > 2900:
        error_text = error_text[:2900] + "…"

    header = context or "Pipeline Error"
    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": f":rotating_light: {header}", "emoji": True},
        },
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": f"```{error_text}```"},
        },
        _context_block(),
    ]
    _post(blocks)


def notify_dispatch(invoked: List[str], skipped: List[str]) -> None:
    """Post which markets the orchestrator dispatched and which were skipped."""
    invoked_str = ", ".join(invoked) if invoked else "_none_"
    text = f"*Dispatched:* {invoked_str}"
    if skipped:
        text += f"\n*Skipped:* {', '.join(skipped)}"
    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": ":satellite: Workers Dispatched", "emoji": True},
        },
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": text},
        },
        _context_block(),
    ]
    _post(blocks)


def notify_market_result(
    market_label: str,
    summary_text: str,
    elapsed: float,
    posted_onchain: bool,
    dry_run: bool = False,
) -> None:
    """Post the forecast result for a single market worker."""
    if len(summary_text) > 2900:
        summary_text = summary_text[:2900] + "…"

    status = "DRY RUN" if dry_run else ("Posted" if posted_onchain else "Skipped")
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": f":chart_with_upwards_trend: {market_label} (borrow) — {status}",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": f"```{summary_text}```"},
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": f"*Elapsed:* {elapsed:.1f}s",
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_low_balance(address: str, balance_eth: float, chain: str = "Base") -> None:
    """Alert when the oracle signer's gas balance is running low."""
    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": ":fuelpump: Low Oracle Signer Balance", "emoji": True},
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Chain:* {chain}\n"
                    f"*Address:* `{address}`\n"
                    f"*Balance:* {balance_eth:.6f} ETH\n"
                    f"*Action:* Fund this address to keep oracle updates running."
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_risk_rate_result(
    market_label: str,
    summary_text: str,
    posted_onchain: bool,
    dry_run: bool = False,
) -> None:
    """Post the risk rate result for a single market worker."""
    if len(summary_text) > 2900:
        summary_text = summary_text[:2900] + "…"

    status = "DRY RUN" if dry_run else ("Posted" if posted_onchain else "Skipped")
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": f":shield: {market_label} (risk) — {status}",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": f"```{summary_text}```"},
        },
        _context_block(),
    ]
    _post(blocks)


def notify_warning(message: str, context: Optional[str] = None) -> None:
    """Send a warning to Slack (validation failures, drift, etc.)."""
    if len(message) > 2900:
        message = message[:2900] + "…"

    header = context or "Warning"
    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": f":warning: {header}", "emoji": True},
        },
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": message},
        },
        _context_block(),
    ]
    _post(blocks)
