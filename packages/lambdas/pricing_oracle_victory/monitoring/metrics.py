"""Per-market CloudWatch metrics, emitted as EMF log lines.

Function-level `Invocations` cannot tell two markets apart. That is fine while
one EventBridge rule drives the whole config, but the moment a second rule
targets this function with a `key` selector, the `-not-running` alarm goes
blind: it is `Invocations < 1/hour` on the function, so a market whose schedule
was deleted, throttled, or never created still looks alive on another market's
traffic. That alarm is the only one that can see a lambda which silently
stopped — `Errors` and `Duration` emit no datapoint when there is no
invocation, and every in-lambda Slack alert is raised from inside a run. The
failure it exists to catch is a quote that just ages on-chain until it reads as
a contract fault.

`MarketTick` restores it per market, so each market can carry its own liveness
alarm sized to its own cadence.

EMF (Embedded Metric Format) rather than `put_metric_data`: CloudWatch Logs
extracts the metric from the log line itself, so there is no API call that can
fail or hang, no extra IAM grant, and nothing added to a tick that already
spends its budget on serial eth_calls. Telemetry must never be able to break a
post.
"""

from __future__ import annotations

import json
import logging
import os
import time

logger = logging.getLogger(__name__)

NAMESPACE = "KairosSwap/RiskPremiumOracle"
TICK_METRIC = "MarketTick"


def _emf(metric: str, value: float, market: str) -> str:
    # ENVIRONMENT is read at call time, not import time, so a test (or a local
    # run) that sets it after import still tags the datapoint correctly.
    return json.dumps({
        "_aws": {
            "Timestamp": int(time.time() * 1000),
            "CloudWatchMetrics": [{
                "Namespace": NAMESPACE,
                "Dimensions": [["Market", "Environment"]],
                "Metrics": [{"Name": metric, "Unit": "Count"}],
            }],
        },
        "Market": market,
        "Environment": os.environ.get("ENVIRONMENT", "dev"),
        metric: value,
    })


def emit_market_tick(market: str) -> None:
    """Record that `market` began a tick. Never raises."""
    try:
        # print, not logger: the Lambda log formatter prefixes level, timestamp
        # and request id, and EMF requires the JSON to be the entire log line.
        print(_emf(TICK_METRIC, 1, market), flush=True)
    except Exception:  # noqa: BLE001 — telemetry must never break a post
        logger.warning("could not emit %s for %s", TICK_METRIC, market,
                       exc_info=True)
