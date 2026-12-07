"""
Slack logger for the Victory Pricing Oracle Lambda.

Uses Block Kit formatting and native `requests` (pulled in by web3).
Fire-and-forget: Slack failures never crash the pipeline.
"""

import logging
import os
import re
from datetime import datetime, timezone
from typing import Optional

import requests

logger = logging.getLogger(__name__)

# Credentials ride into alerts inside raw error text: transport errors from
# `requests` quote the request URL, and Alchemy/QuikNode API keys are URL path
# components. Everything is scrubbed at the single point every alert passes
# through (_post), in two layers:
#
#   1. Known-secret deletion: the exact credential fragments of the configured
#      trusted RPC URLs are removed wherever they appear, whatever the
#      surrounding wording or scheme. Precise and shape-independent.
#   2. URL pattern-matching: any URL-looking token is cut down to its host.
#      The backstop for what layer 1 can't know — secrets from other sources,
#      and keys truncated mid-string (a partial key no longer equals anything
#      on layer 1's list, but still looks like a URL tail).
#
# The one URL we build ourselves — the post card's Dashboard link — is kept
# whole, but only when it is exactly that link: our app host and the
# /tools/risk-premium path with a chain name and a 40-hex oracle address,
# optionally followed by Slack's `|Dashboard` label (the URL token runs up to
# the closing `>`), and nothing else. Any other tail on any host, ours
# included, is still cut.
_URL_RE = re.compile(r"(https?://[^\s/\"'`<>]+)[^\s\"'`<>]*")
_BARE_PATH_RE = re.compile(r"(?<=with url: )/[^\s\"'`<>]*")
_DASHBOARD_TAIL_RE = re.compile(r"/tools/risk-premium\?chain=[a-z]+&oracle=0x[0-9a-f]{40}(\|Dashboard)?")

_secret_frags_cache: Optional[tuple] = None


def _secret_frags() -> tuple:
    """Credential fragments of every configured trusted RPC URL: the full
    path+query (e.g. "/v2/<key>") and any long path segment (the bare key).
    Cached; never raises — an alert must still go out when config or Secrets
    Manager is itself the thing that's broken (layer 2 still applies)."""
    global _secret_frags_cache
    if _secret_frags_cache is None:
        frags = []
        try:
            # Uniblock's key travels in an X-API-KEY header, not the URL, so the
            # URL walk below never sees it. Register the bare value directly.
            from config import _uniblock_key  # type: ignore[import-not-found]
            uni = _uniblock_key()
            if uni:
                frags.append(uni)
        except Exception as e:
            logger.warning(f"Could not resolve UNIBLOCK_API_KEY for scrubbing: {e}")
        try:
            from config import NETWORKS, get_trusted_rpc_urls  # type: ignore[import-not-found]
            from urllib.parse import urlparse
            for network in NETWORKS:
                for url in get_trusted_rpc_urls(network):
                    u = urlparse(url)
                    path = u.path + (f"?{u.query}" if u.query else "")
                    if len(path) > 4:
                        frags.append(path)
                    frags.extend(seg for seg in u.path.split("/") if len(seg) >= 12)
        except Exception as e:
            logger.warning(f"Could not resolve trusted RPC URLs for scrubbing: {e}")
        _secret_frags_cache = tuple(frags)
    return _secret_frags_cache


def _redact_match(m: re.Match) -> str:
    if m.string[m.end():].startswith("<redacted>"):
        return m.group(0)  # already redacted upstream (rpc._redact) — keep as-is
    head = m.group(1)
    if head == APP_URL and _DASHBOARD_TAIL_RE.fullmatch(m.group(0)[len(head):]):
        return m.group(0)  # our own Dashboard link, exact shape — nothing to hide
    if "@" in head:  # userinfo credentials (https://user:secret@host)
        scheme, _, rest = head.partition("://")
        head = f"{scheme}://<redacted>@{rest.rsplit('@', 1)[-1]}"
    return head + "/<redacted>"


def _scrub_text(text: str) -> str:
    for frag in _secret_frags():
        text = text.replace(frag, "/<redacted>" if frag.startswith("/") else "<redacted>")
    text = _URL_RE.sub(_redact_match, text)
    return _BARE_PATH_RE.sub("/<redacted>", text)


def _scrub(obj):
    """Recursively scrub every string in a Block Kit payload."""
    if isinstance(obj, str):
        return _scrub_text(obj)
    if isinstance(obj, (list, tuple)):
        return [_scrub(v) for v in obj]
    if isinstance(obj, dict):
        return {k: _scrub(v) for k, v in obj.items()}
    return obj

# Default footer label; the multi-market loop overrides it per market via
# set_service() so each alert shows which market it belongs to.
SERVICE_NAME = "risk-premium-oracle"
ENVIRONMENT = os.environ.get("ENVIRONMENT", "dev")
# Where the post card's "Dashboard" link points: the internal app (login-gated)
# hosting /tools/risk-premium. The prod main domain redirects app routes to the
# landing page pre-launch, so the dev host is the right default for both envs.
APP_URL = (os.environ.get("APP_URL", "").strip() or "https://dev.kairosswap.com").rstrip("/")

_current_service: str = SERVICE_NAME


def set_service(name: str) -> None:
    """Tag subsequent Slack messages with `name` (the market key). Markets run
    sequentially in the handler loop, so this module-level label is safe."""
    global _current_service
    _current_service = name or SERVICE_NAME

_webhook_cache: Optional[str] = None


def _get_webhook_url() -> Optional[str]:
    """Resolve the slack webhook URL.

    Tries the `SLACK_WEBHOOK_URL` env var first (cheap path / local dev
    override), then falls back to the shared secrets manager entry that
    the rest of the kairos lambdas already populate. Result is cached
    so warm invocations don't pay the secrets-manager round-trip.
    """
    global _webhook_cache
    if _webhook_cache is not None:
        return _webhook_cache or None  # cached "" → None

    env_value = os.environ.get("SLACK_WEBHOOK_URL")
    if env_value:
        _webhook_cache = env_value
        return env_value

    try:
        # Avoid a top-level import so this module stays usable in test
        # contexts that don't have boto3 / secretsmanager available.
        from config import get_secrets  # type: ignore[import-not-found]
        secrets = get_secrets()
        webhook = secrets.get("SLACK_WEBHOOK_URL", "")
        _webhook_cache = webhook
        return webhook or None
    except Exception as e:
        logger.warning(f"Could not resolve SLACK_WEBHOOK_URL from secrets: {e}")
        _webhook_cache = ""
        return None


def _post(blocks: list) -> bool:
    """Post Block Kit payload to Slack. Never raises; returns whether Slack
    accepted the message (2xx). Callers that persist "already paged" state
    must only do so on True — a swallowed failure recorded as delivered would
    mute that alert forever (the alert-state invariant: better a duplicate
    than a silence)."""
    webhook = _get_webhook_url()
    if not webhook:
        return False
    try:
        resp = requests.post(
            webhook,
            json={"blocks": _scrub(blocks)},
            headers={"Content-Type": "application/json"},
            timeout=5,
        )
        if not resp.ok:
            logger.warning(f"Slack responded {resp.status_code}: {resp.text[:200]}")
        return bool(resp.ok)
    except Exception as e:
        logger.warning(f"Slack post failed: {e}")
        return False


def _context_block() -> dict:
    ts = datetime.now(timezone.utc).isoformat()
    return {
        "type": "context",
        "elements": [
            {"type": "mrkdwn", "text": f"*{_current_service}* | {ENVIRONMENT} | {ts}"},
        ],
    }


def notify_complete(
    quotes: list,
    u_incept: float,
    u_kink: float,
    elapsed: float,
    contract: str = "",
    tx_hash: Optional[str] = None,
    dry_run: bool = False,
    error_reason: Optional[str] = None,
    trigger: Optional[str] = None,
    prev: Optional[dict] = None,
    reasons: Optional[list] = None,
    network: Optional[str] = None,
) -> None:
    """Send a post card that reads at a glance.

    The header carries the whole story — environment, market, WHY this post is
    worth a look, utilization vs kink — because Slack previews the header line
    and a channel with several markets is scanned, not read:

        ✅ prod · mainnet-aaveUsdcBorrow · first post · util 88.1% / kink 92%

    Three status renders: **Posted** (tx landed, ✅), **Dry Run** (🔍), and
    **Failed** (❌, with `error_reason` right under the header so the decoded
    revert is visible in the preview, not buried in CloudWatch).

    The table shows each tenor's level AND its move since the last on-chain
    value (`prev`, the pre-post state the drift gate already read) — a level
    needs memory to judge, a move does not. Full provenance (x_norm/bucket,
    slopes, regime split, μ-table hash, code commit) stays in CloudWatch.

    `reasons` is why this post is notable (first post / clamped / anomaly /
    recovered); when empty (POST_CARD_MODE=all) the drift/heartbeat `trigger`
    takes its place in the header. `network` + `contract` build the Dashboard
    link (APP_URL/tools/risk-premium?chain=…&oracle=…) — the page that shows
    this oracle's full post history and the on-chain quote right now.
    """
    if dry_run:
        emoji, status = ":mag:", "Dry Run"
    elif tx_hash and tx_hash != "DRY_RUN_SKIPPED":
        emoji, status = ":white_check_mark:", "Posted"
    else:
        emoji, status = ":x:", "Failed"

    why = ", ".join(reasons) if reasons else (trigger or status.lower())
    if status != "Posted":
        why = f"{status} · {why}"
    header = (f"{emoji} {ENVIRONMENT} · {_current_service} · {why} · "
              f"util {u_incept * 100:.1f}% / kink {u_kink * 100:.0f}%")
    header = header if len(header) <= 150 else header[:149] + "…"  # Slack header cap

    blocks: list = [
        {"type": "header", "text": {"type": "plain_text", "text": header, "emoji": True}},
    ]

    # Failure context first — operators scan the top of the message for the
    # signal, so the decoded revert / network error belongs above the table.
    if status == "Failed" and error_reason:
        reason = error_reason if len(error_reason) <= 800 else error_reason[:800] + "…"
        blocks.append({
            "type": "section",
            "text": {"type": "mrkdwn", "text": f"*Reason:* `{reason}`"},
        })

    # up = BUY_FIXED (offer); lo = BUY_FLOATING (bid) — per RiskRateOracle.sol.
    # Δ is the move vs the last on-chain value in bp. A first post has nothing
    # to move from, so its table is levels only — "new" in every cell was noise.
    def _prev(tenor: int):
        p = (prev or {}).get(tenor)
        return p if p and p[2] != 0 else None

    with_delta = any(_prev(int(q["tenor_days"])) for q in quotes)

    def _delta(tenor: int, side: int, now: float) -> str:
        p = _prev(tenor)
        return f"{(now - p[side]) * 1e4:+.0f}bp" if p else "new"

    if with_delta:
        lines = [f"{'tenor':>5}  {'offer':>7} {'Δ':>7}  {'bid':>7} {'Δ':>7}"]
        for q in quotes:
            t = int(q["tenor_days"])
            lines.append(
                f"{str(t) + 'd':>5}  "
                f"{q['up_premium_apy'] * 100:>6.2f}% {_delta(t, 0, q['up_premium_apy']):>7}  "
                f"{q['lo_premium_apy'] * 100:>6.2f}% {_delta(t, 1, q['lo_premium_apy']):>7}"
            )
    else:
        lines = [f"{'tenor':>5}  {'offer':>7}  {'bid':>7}"]
        for q in quotes:
            t = int(q["tenor_days"])
            lines.append(f"{str(t) + 'd':>5}  {q['up_premium_apy'] * 100:>6.2f}%  {q['lo_premium_apy'] * 100:>6.2f}%")

    short = (contract[:6] + "…" + contract[-4:]) if contract and len(contract) > 11 else (contract or "")
    trail = [f"*Tx:* `{tx_hash or 'N/A'}`"]
    if short:
        trail.append(f"*Oracle:* `{short}`")
    if trigger and reasons:      # header shows the reasons; keep the gate's own verdict too
        trail.append(f"*Trigger:* {trigger}")
    trail.append(f"*Elapsed:* {elapsed:.1f}s")
    if network and contract:
        trail.append(f"<{APP_URL}/tools/risk-premium?chain={network}&oracle={contract.lower()}|Dashboard>")

    blocks.extend([
        {"type": "section", "text": {"type": "mrkdwn", "text": "```" + "\n".join(lines) + "```"}},
        {"type": "section", "text": {"type": "mrkdwn", "text": " · ".join(trail)}},
        _context_block(),
    ])
    _post(blocks)


def notify_irm_change(live: dict, acknowledged: dict) -> bool:
    """Terse alert: the Aave IRM params that changed vs the schedule entry's
    `acknowledgedIrm` baseline, shown as `param old→new`. This page is the
    acknowledgement (orchestrator dedup); bump the baseline when convenient."""
    diffs = [
        f"{k} {acknowledged[k] * 100:.2f}% → {live[k] * 100:.2f}%"
        for k in ("u_kink", "slope1", "slope2", "base_rate")
        if abs(live[k] - acknowledged[k]) > 1e-6
    ]
    blocks = [
        {"type": "header", "text": {"type": "plain_text", "text": ":warning: Aave IRM Changed", "emoji": True}},
        {"type": "section", "text": {"type": "mrkdwn", "text": ", ".join(diffs) or "(no field diff)"}},
        _context_block(),
    ]
    return _post(blocks)


# Aave pool-config drift: which fields escalate to a security page vs a
# heads-up. A code upgrade (revision) or the flash-premium split moving are the
# security signals — either could reopen flash-loan manipulation of the supply
# index. Premium total and reserve factor are economic drifts (they move the
# rate level, not the manipulation surface).
_AAVE_POOL_SECURITY_FIELDS = {"pool_revision", "premium_to_protocol"}
_AAVE_POOL_LABELS = {
    "pool_revision": "POOL_REVISION",
    "premium_to_protocol": "FLASHLOAN_PREMIUM_TO_PROTOCOL (bps)",
    "premium_total": "FLASHLOAN_PREMIUM_TOTAL (bps)",
    "reserve_factor": "reserve factor (bps)",
}


def notify_aave_pool_change(live: dict, acknowledged: dict, changed: list[str]) -> bool:
    """Alert when live Aave pool/reserve config differs from the acknowledged
    baseline, shown as `field old→new`. `changed` is the diverged-field list
    from monitoring.anomaly.aave_pool_diverged — the alert renders exactly what
    the detector flagged. Escalates to a security page (:rotating_light:) when
    a code upgrade or the flash-premium split moved; otherwise an informational
    heads-up (:warning:). Bump ACKNOWLEDGED_POOL_CONFIG to acknowledge a
    legitimate change."""
    security = any(f in _AAVE_POOL_SECURITY_FIELDS for f in changed)
    emoji = ":rotating_light:" if security else ":warning:"
    title = "Aave Pool Config Changed — SECURITY" if security else "Aave Pool Config Changed"
    diffs = [f"{_AAVE_POOL_LABELS.get(k, k)} {acknowledged[k]} → {live[k]}" for k in changed]
    blocks = [
        {"type": "header", "text": {"type": "plain_text", "text": f"{emoji} {title}", "emoji": True}},
        {"type": "section", "text": {"type": "mrkdwn", "text": ", ".join(diffs) or "(no field diff)"}},
        _context_block(),
    ]
    return _post(blocks)


def notify_anomaly(x_norm: float, u_incept: float, tenors: list) -> bool:
    """Terse alert: x_norm outside the premium table's calibrated support (premiums
    flat-extrapolated) for the listed tenor(s)."""
    tlist = ", ".join(f"{t}d" for t in tenors)
    blocks = [
        {"type": "header", "text": {"type": "plain_text", "text": ":warning: Outside Calibrated Support (extrapolated)", "emoji": True}},
        {"type": "section", "text": {"type": "mrkdwn",
            "text": f"x_norm {x_norm * 100:+.2f}% · u_incept {u_incept * 100:.2f}% · {tlist}"}},
        _context_block(),
    ]
    return _post(blocks)


def notify_persistence_drift(*, drift_sc: float, tenor_days: int, threshold: float,
                             u_incept: float, tgt_cc: float) -> bool:
    """Heads-up that the Morpho persistence overlay is materially shaping quotes:
    the {tenor_days}d offer's mechanical drift (P − rate_cc) exceeds
    threshold·tgt_cc. Pure observability — nothing gates on it; the premium
    already charges the drift continuously. Fires per run while the state
    persists (same precedent as the extrapolation alert)."""
    blocks = [
        {"type": "header", "text": {"type": "plain_text",
            "text": ":chart_with_upwards_trend: Morpho Persistence Drift — stress pricing active", "emoji": True}},
        {"type": "section", "text": {"type": "mrkdwn",
            "text": (f"{tenor_days}d mechanical drift *{drift_sc:.2f}×tgt_cc* "
                     f"(threshold {threshold:.2f}) · u_incept {u_incept * 100:.2f}% · "
                     f"tgt_cc {tgt_cc * 100:.2f}%\n"
                     f"Offers are riding the persistence path (anchor ratchet); "
                     f"long tenors will be far above baseRate. No action gates on "
                     f"this — informational.")}},
        _context_block(),
    ]
    return _post(blocks)


def notify_fallback(network: str, tier_name: str, chosen_url_redacted: str, primary_error: str) -> None:
    """Send a warning when the victory oracle falls back from the primary RPC."""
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


def notify_quorum_degraded(network: str, reason: str) -> None:
    """Warn that a pricing read ran on a SINGLE trusted provider (quorum mode
    `warn`) — the cross-check is off until the second provider is back."""
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": ":warning: RPC Quorum Degraded — single provider",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Network:* {network}\n"
                    f"*Reason:* `{reason[:500]}`\n"
                    "Pricing reads are NOT cross-checked until the second trusted provider is back."
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_quorum_outlier(network: str, quorum: str, provider: str,
                          stage: str, error: str) -> None:
    """Warn that a majority carried a pricing read while one provider was
    down, lagging, or returned different bytes (outvoted). The tick proceeded
    — this is observability, not a failure — but a persistently outvoted
    provider is either broken or lying and deserves a look."""
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": ":warning: RPC Quorum Outlier — majority carried",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Network:* {network}\n"
                    f"*Quorum:* {quorum}\n"
                    f"*Outlier:* `{provider}` ({stage})\n"
                    f"*Detail:* `{error[:300]}`\n"
                    "Reads proceeded on the agreeing majority. If this provider "
                    "is outvoted persistently, it is broken or lying — investigate."
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_rate_clamped(
    tenor_days: int,
    side: str,
    target_wad: int,
    clamped_wad: int,
    prev_wad: int,
    at_bound: bool,
) -> None:
    """Alert that the poster clamped a live post to what the oracle's
    `_validateRateVector` accepts. Either the market genuinely jumped past
    `maxRateChangeWad` or the model's input was bad — both deserve a look."""
    wad = 10**18
    kind = "hit oracle ABSOLUTE bound" if at_bound else "capped by per-post change limit"
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": ":warning: Posted Rate Clamped",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Tenor/side:* {tenor_days}d {side}\n"
                    f"*Model target:* {target_wad / wad * 100:.4f}% → *posted:* {clamped_wad / wad * 100:.4f}% "
                    f"(prev {prev_wad / wad * 100:.4f}%)\n"
                    f"*Why:* {kind} — converges over subsequent posts; verify the input was sane."
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_post_rejected(
    network: str,
    contract_address: str,
    revert: str,
    clamp_degraded: bool,
) -> None:
    """Page that an on-chain post was REJECTED by the oracle — the quote did not
    update and is now drifting toward `maxAgeSec` staleness (`isValid=false` to
    consumers once it crosses).

    `RateChangeTooLarge` is the ground-truth signal that a real move exceeding
    `maxRateChangeWad` was refused. When `clamp_degraded` is set, the poster read
    could not be cross-checked this tick, so the vector went out UNCLAMPED — a
    single lying/unreachable provider can force this every tick and hold the
    quote frozen (see `_clamp_rate_changes`). That case is a suppression signal,
    not a routine cadence race; escalate it."""
    if clamp_degraded:
        headline = ":rotating_light: Post REJECTED after an unverified (unclamped) read"
        why = (
            "The clamp read could NOT be cross-checked this tick, so the vector was posted "
            "*unclamped* and the oracle rejected it. A single lying/unreachable provider can "
            "force this every tick and hold the quote frozen — treat as *suppression*, not a "
            "cadence race. Verify both trusted providers are healthy."
        )
    else:
        headline = ":rotating_light: Post REJECTED by the oracle"
        why = (
            "A real move past `maxRateChangeWad` was refused; the quote did not update and "
            "is drifting toward staleness. Verify the model input was sane."
        )
    blocks = [
        {
            "type": "header",
            "text": {"type": "plain_text", "text": headline, "emoji": True},
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Network:* {network}\n"
                    f"*Oracle:* `{contract_address}`\n"
                    f"*Revert:* `{revert}`\n"
                    f"*Why:* {why}"
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_low_balance(address: str, balance_eth: float, chain: str = "") -> None:
    """Send a low-balance alert when the signer wallet is running low on gas funds.

    `chain` is the post-network name (e.g. "base", "mainnet") so multi-chain runs
    make clear which chain's signer needs a top-up.
    """
    chain_disp = chain.capitalize() if chain else ""
    title = f":warning: Low {chain_disp} Signer Balance" if chain_disp else ":warning: Low Signer Balance"
    blocks = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": title,
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"*Signer:* `{address}`\n"
                    f"*Balance:* {balance_eth:.6f} ETH\n"
                    f"The victory oracle {chain_disp or 'post-chain'} signer needs more ETH for gas."
                ),
            },
        },
        _context_block(),
    ]
    _post(blocks)


def notify_heads_up(title: str, text: str) -> bool:
    """A plain heads-up card — a condition worth knowing, not a failure — so it
    does not render as an error. Returns whether Slack accepted it."""
    blocks = [
        {"type": "header",
         "text": {"type": "plain_text", "text": f":eyes: {title}", "emoji": True}},
        {"type": "section", "text": {"type": "mrkdwn", "text": text[:2900]}},
        _context_block(),
    ]
    return _post(blocks)


def notify_error(error: Exception, context: Optional[str] = None) -> bool:
    """Send an error alert to Slack; returns whether Slack accepted it.

    Returns the delivery bool like every other notifier a `notify_alerts` path
    reaches, so an adapter routing an alert through here can persist its
    already-paged state on the same terms as a bespoke card. Callers that only
    page (the handler, the watchdog, the crash path) ignore it.
    """
    error_text = f"{type(error).__name__}: {error}"
    if len(error_text) > 2900:
        error_text = error_text[:2900] + "\u2026"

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
    return _post(blocks)
