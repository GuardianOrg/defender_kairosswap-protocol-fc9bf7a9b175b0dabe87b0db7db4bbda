"""Slack alerts must never carry an RPC credential.

Provider API keys are URL path components (Alchemy: /v2/<key>), and raw
transport errors from `requests` quote the request URL — so any alert that
embeds an exception message verbatim leaks the key into the channel. The
2026-09-03 Alchemy incident did exactly this, repeatedly, through both the
crash page (notify_error) and the quorum-degraded warning.

The contract under test, per the two scrub layers in monitoring.slack:

  1. Known-secret deletion removes the configured credential fragments
     wherever they appear, whatever the wording or scheme.
  2. URL pattern-matching cuts any URL-looking token down to host +
     /<redacted> — including keys truncated mid-string, which layer 1's
     exact matching cannot see.

while the debuggable parts (provider host, status code, block number)
survive, and already-redacted URLs are not redacted twice.
"""

from __future__ import annotations

import json

import pytest

from monitoring import slack

KEY = "FZW_secretsecret123"


@pytest.fixture
def sent(monkeypatch):
    """Route _post's real requests.post to a capture list; isolate the
    known-secret cache so tests control layer 1 explicitly."""
    captured = []

    class _Resp:
        ok = True

    def _fake_post(url, **kw):
        captured.append(kw["json"])
        return _Resp()

    monkeypatch.setattr(slack, "_webhook_cache", "https://hooks.slack.example/T00/B00/xxx")
    monkeypatch.setattr(slack.requests, "post", _fake_post)
    monkeypatch.setattr(slack, "_secret_frags_cache", ())
    return captured


def _payload_text(sent) -> str:
    assert sent, "alert was not posted"
    return json.dumps(sent[-1])


def test_http_error_full_url_is_scrubbed(sent):
    # requests.HTTPError shape — the actual 2026-09-03 crash-page leak.
    err = RuntimeError(
        "eth_call failed for call 0 (to 0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2, "
        f"block 25897694): 403 Client Error: Forbidden for url: "
        f"https://eth-mainnet.g.alchemy.com/v2/{KEY}"
    )
    slack.notify_error(err, context="mainnet-aaveUsdcBorrow Risk Premium Oracle Crashed")
    text = _payload_text(sent)
    assert KEY not in text
    assert "eth-mainnet.g.alchemy.com/<redacted>" in text
    assert "block 25897694" in text
    assert "403 Client Error" in text


def test_connection_error_bare_path_is_scrubbed(sent):
    # requests.ConnectionError quotes only the path — no scheme for _URL_RE.
    slack.notify_quorum_degraded(
        "mainnet",
        "only one trusted provider reachable (Alchemy: HTTPSConnectionPool("
        "host='eth-mainnet.g.alchemy.com', port=443): Max retries exceeded "
        f"with url: /v2/{KEY} (Caused by NewConnectionError(...)))",
    )
    text = _payload_text(sent)
    assert KEY not in text
    assert "with url: /<redacted>" in text
    assert "eth-mainnet.g.alchemy.com" in text


def test_known_secret_is_deleted_whatever_the_shape(sent, monkeypatch):
    # Layer 1: the configured fragments are removed even in shapes the URL
    # regex does not recognize (wss scheme, userinfo, bare wording).
    monkeypatch.setattr(slack, "_secret_frags_cache", (f"/v2/{KEY}", KEY))
    slack.notify_error(RuntimeError(
        f"wss://eth-mainnet.g.alchemy.com/v2/{KEY} unreachable; "
        f"also tried https://{KEY}@quiknode.pro and endpoint /v2/{KEY} directly"
    ))
    text = _payload_text(sent)
    assert KEY not in text


def test_uniblock_header_key_is_a_known_secret(sent, monkeypatch):
    # The Uniblock key is header-borne, so the trusted-URL walk never sees it;
    # layer 1 must learn it from config directly and delete it from any shape.
    monkeypatch.setenv("UNIBLOCK_API_KEY", "ub_live_0123456789abcdef")
    monkeypatch.setattr(slack, "_secret_frags_cache", None)
    slack.notify_quorum_outlier(
        "mainnet", "2-of-3", "https://api.uniblock.dev/<redacted>", "call",
        "401 Unauthorized for X-API-KEY ub_live_0123456789abcdef",
    )
    text = _payload_text(sent)
    assert "ub_live_0123456789abcdef" not in text
    assert "<redacted>" in text


def test_unknown_userinfo_secret_is_scrubbed_by_layer_2(sent):
    # A credential in URL userinfo (https://user:secret@host) from a source
    # layer 1 doesn't know — layer 2 alone must remove it (Neo review finding).
    slack.notify_error(RuntimeError(
        f"503 Server Error for url: https://user:{KEY}@nd-123.quiknode.pro/abc"
    ))
    text = _payload_text(sent)
    assert KEY not in text
    assert "<redacted>@nd-123.quiknode.pro/<redacted>" in text


def test_already_redacted_url_is_not_redacted_twice(sent):
    # rpc._redact() output (url_redacted fields in quorum/fallback alerts)
    # must pass through unchanged — no "<redacted><redacted>".
    slack.notify_quorum_degraded(
        "mainnet",
        "providers disagree: https://eth-mainnet.g.alchemy.com/<redacted> vs "
        "https://quiknode.pro/<redacted>",
    )
    text = _payload_text(sent)
    assert text.count("<redacted><redacted>") == 0
    assert "eth-mainnet.g.alchemy.com/<redacted>" in text


def test_tuples_in_payload_are_scrubbed(sent):
    # _scrub must walk tuples too — json serializes them like lists, so a
    # tuple-built block would otherwise carry the key through unscrubbed.
    payload = ({"text": f"403 for url: https://h.example/v2/{KEY}"},)
    assert KEY not in json.dumps(slack._scrub(payload))


def test_urlless_message_passes_through_unchanged(sent):
    reason = (
        "only one trusted provider reachable (Alchemy: HTTPSConnectionPool("
        "host='eth-mainnet.g.alchemy.com', port=443): Read timed out. (read timeout=4))"
    )
    slack.notify_quorum_degraded("mainnet", reason)
    text = _payload_text(sent)
    assert "Read timed out. (read timeout=4)" in text
    assert "<redacted>" not in text


def test_truncated_url_tail_is_still_scrubbed(sent):
    # notify_quorum_degraded truncates the reason to 500 chars BEFORE _post
    # scrubs — a key straddling the cut no longer equals any known-secret
    # fragment, so only layer 2 can catch it.
    url_part = f" 403 Client Error: Forbidden for url: https://eth-mainnet.g.alchemy.com/v2/{KEY}"
    pad = 500 - len(url_part) + 10  # cut lands 10 chars into KEY
    reason = "x" * pad + url_part
    assert KEY[:9] in reason[:500] and KEY not in reason[:500]  # cut is mid-key
    slack.notify_quorum_degraded("mainnet", reason)
    text = _payload_text(sent)
    assert KEY not in text
    assert KEY[:6] not in text


# ── the one URL we build ourselves ────────────────────────────────────

ORACLE = "0x9d2ab2720a374399ae922affbc075f6d0ceab945"


def test_dashboard_link_survives_the_scrub(sent, monkeypatch):
    # The 2026-09-18 prod card: the Dashboard link had been cut to
    # `https://dev.kairosswap.com/<redacted>` by layer 2.
    monkeypatch.setattr(slack, "APP_URL", "https://dev.kairosswap.com")
    slack.notify_complete(
        quotes=[{"tenor_days": 1, "up_premium_apy": 0.0016, "lo_premium_apy": 0.0001}],
        u_incept=0.925, u_kink=0.94, elapsed=6.5, contract=ORACLE, tx_hash="0x518b",
        trigger="heartbeat", prev={}, reasons=[], network="mainnet",
    )
    text = _payload_text(sent)
    assert f"<https://dev.kairosswap.com/tools/risk-premium?chain=mainnet&oracle={ORACLE}|Dashboard>" in text
    assert "<redacted>" not in text


@pytest.mark.parametrize("url", [
    f"https://dev.kairosswap.com/tools/risk-premium?chain=mainnet&oracle={ORACLE}&k={KEY}",
    f"https://dev.kairosswap.com/api/rpc/1?key={KEY}",
    f"https://evil.example/tools/risk-premium?chain=mainnet&oracle={ORACLE}",
    f"https://dev.kairosswap.com/tools/risk-premium?chain=mainnet&oracle={ORACLE}/{KEY}",
])
def test_anything_but_the_exact_dashboard_link_is_still_cut(sent, monkeypatch, url):
    monkeypatch.setattr(slack, "APP_URL", "https://dev.kairosswap.com")
    slack.notify_error(RuntimeError(f"failed for url: {url}"), context="x")
    text = _payload_text(sent)
    assert KEY not in text
    assert "/<redacted>" in text
