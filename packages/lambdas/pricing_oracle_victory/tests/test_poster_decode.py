"""Tests for `output.poster._decode_revert`.

Verifies that the poster decodes the same revert payloads RiskRateOracle
emits on its `postRiskPremiums` path, since that's the whole point of
the helper — letting the lambda fail-fast on permanent reverts instead
of grinding through the retry loop.

The expected selectors below were captured from a real Base mainnet
revert during the first lambda invoke (`UpdateTooFrequent`); the rest
are computed from the canonical signature so a contract rename catches
us here instead of in production.
"""

from output.poster import _decode_revert, _selector


def _make_exc(hex_blob: str) -> Exception:
    """Mimic web3.py's tendency to wrap revert data inside an Exception's args."""
    return Exception(hex_blob, hex_blob)


def test_decodes_update_too_frequent_from_real_base_revert():
    # Captured verbatim from the dev-risk-premium-oracle-aave-v3-usdc-borrow
    # log on 2026-05-07: lastUpdate=1778192551, minInterval=14400.
    raw = (
        "0xe4025932"
        "0000000000000000000000000000000000000000000000000000000069fd10a7"
        "0000000000000000000000000000000000000000000000000000000000003840"
    )
    decoded = _decode_revert(_make_exc(raw))
    assert decoded == "UpdateTooFrequent(1778192551, 14400)"


def test_decodes_no_arg_errors():
    for sig, name in [
        ("ArrayLengthMismatch()", "ArrayLengthMismatch"),
        ("EmptyArray()", "EmptyArray"),
        ("DeadlineExpired()", "DeadlineExpired"),
    ]:
        decoded = _decode_revert(_make_exc(_selector(sig)))
        assert decoded == f"{name}()", f"failed for {sig}"


def test_decodes_address_arg():
    payload = (
        _selector("UnauthorizedSigner(address)")
        + "000000000000000000000000" + "1234567890abcdef1234567890abcdef12345678"
    )
    decoded = _decode_revert(_make_exc(payload))
    assert decoded is not None
    assert "UnauthorizedSigner(" in decoded
    # Address should be normalised to checksum or lowercase 0x-form
    assert "0x1234567890abcdef1234567890abcdef12345678".lower() in decoded.lower()


def test_returns_none_for_unknown_selector():
    # `0xdeadbeef` is not in `_KNOWN_REVERTS`.
    decoded = _decode_revert(_make_exc("0xdeadbeef00"))
    assert decoded is None


def test_returns_none_for_no_hex_blob():
    decoded = _decode_revert(Exception("connection reset by peer"))
    assert decoded is None


# ── revert data that is not the first hex in the error ────────────────
#
# Providers do not hand back a bare payload. They echo the tx dict (`from`, `to`),
# or write prose naming the contract — so the revert data is routinely the SECOND
# or third 0x-blob in the string. Scraping the first one decoded those to None, and
# None is not a harmless miss: the caller treats an undecoded revert as transient,
# burns the retry budget on a cause that cannot change in seconds, and never reaches
# `_page_if_rate_change_too_large`. The quote freezes and nobody is told.

_RATE_CHANGE_TOO_LARGE = (
    _selector("RateChangeTooLarge(uint256,int256,int256,uint256)")
    + "0000000000000000000000000000000000000000000000000000000000278d00"  # 2592000
    + "0000000000000000000000000000000000000000000000000000000000000064"  # 100
    + "0000000000000000000000000000000000000000000000000000000000000384"  # 900
    + "00000000000000000000000000000000000000000000000000000000000007d0"  # 2000
)
_ORACLE = "0x763bdD139aa638D007f6909E37CBa982EA58Aa9C"


def test_decodes_when_the_provider_echoes_the_tx_dict_first():
    exc = ValueError({"code": -32000, "message": "execution reverted",
                      "from": _ORACLE, "data": _RATE_CHANGE_TOO_LARGE})
    assert _decode_revert(exc) == "RateChangeTooLarge(2592000, 100, 900, 2000)"


def test_decodes_when_prose_names_the_contract_first():
    exc = ValueError(f"reverted at {_ORACLE}: {_RATE_CHANGE_TOO_LARGE}")
    assert _decode_revert(exc) == "RateChangeTooLarge(2592000, 100, 900, 2000)"


def test_an_address_alone_is_still_not_a_revert():
    """The scan must not turn every hex blob into a decode attempt — an error that
    merely mentions an address carries no revert at all."""
    assert _decode_revert(ValueError(f"no route to host for {_ORACLE}")) is None


def test_the_suppression_page_fires_on_a_buried_payload(monkeypatch):
    """The reason the decode matters. `RateChangeTooLarge` is the ground-truth signal
    that the quote is frozen; the page must not depend on where in the error string
    the provider happened to put the payload."""
    from output import poster

    seen = []
    monkeypatch.setattr(poster, "notify_post_rejected",
                        lambda **kw: seen.append(kw["revert"]))
    exc = ValueError({"code": -32000, "from": _ORACLE, "data": _RATE_CHANGE_TOO_LARGE})
    poster._page_if_rate_change_too_large(
        _decode_revert(exc), network="mainnet",
        contract_address=_ORACLE, clamp_degraded=False,
    )
    assert seen and seen[0].startswith("RateChangeTooLarge(")


def test_truncated_payload_does_not_crash():
    # Selector present but payload shorter than abi types expect — must
    # surface a soft "<malformed payload>" marker rather than raise.
    decoded = _decode_revert(
        _make_exc(_selector("UpdateTooFrequent(uint256,uint256)") + "00ff"),
    )
    assert decoded is not None
    assert "UpdateTooFrequent" in decoded
    assert "malformed" in decoded.lower()


# ── UpdateTooFrequent resolution (success / skip, never a crash) ──────
#
# The cadence gate compares the payload's `observedAt` against the stored
# `lastObservedAt`, so an `UpdateTooFrequent` bounce has exactly two causes:
# our own earlier broadcast confirmed past the receipt timeout (the tick
# SUCCEEDED), or a fresher post won the window (benign skip — next tick
# supersedes). Neither may surface as a failure: the 2026-08-26 23:51Z prod
# incident was cause #1 rendered as three crash alerts.

from output.poster import PostResult, _resolve_update_too_frequent

_DECODED = "UpdateTooFrequent(1787787916, 600)"
_OBSERVED_AT = 1787787916
_TENORS = [30 * 86400]
_UP, _LO = [10**16], [8 * 10**15]


class _FakeEth:
    def __init__(self, receipts):
        self._receipts = receipts

    def get_transaction_receipt(self, tx_hash):
        if tx_hash not in self._receipts:
            raise Exception("transaction not found")
        return self._receipts[tx_hash]


class _FakeW3:
    def __init__(self, receipts=None):
        self.eth = _FakeEth(receipts or {})


class _FakeCall:
    def __init__(self, value=None, raises=False):
        self._value, self._raises = value, raises

    def call(self):
        if self._raises:
            raise Exception("rpc down")
        return self._value


class _FakeContract:
    def __init__(self, last_observed_at=None, raises=False, stored_rates=None):
        outer = self

        class _Fns:
            def lastObservedAt(self):
                return _FakeCall(outer._loa, outer._raises)

            def riskPremiums(self, tenor):
                if outer._raises or tenor not in outer._rates:
                    return _FakeCall(raises=True)
                up, lo = outer._rates[tenor]
                return _FakeCall((up, lo, outer._loa or 0))

        self._loa, self._raises = last_observed_at, raises
        # {tenor_seconds: (up_wad, lo_wad)} — what the chain currently stores.
        self._rates = stored_rates or {}
        self.functions = _Fns()


def _resolve(w3, contract, hashes):
    return _resolve_update_too_frequent(
        w3, contract, _DECODED,
        observed_at=_OBSERVED_AT, broadcast_hashes=hashes,
        tenors=_TENORS, up_wad=_UP, lo_wad=_LO,
    )


def test_own_mined_broadcast_resolves_to_success():
    h = bytes.fromhex("ab" * 32)
    w3 = _FakeW3({h: {"status": 1}})
    res = _resolve(w3, _FakeContract(), [h])
    assert res.ok and not res.skipped
    assert res.tx_hash == h.hex()
    assert res.posted_up_wad == _UP and res.posted_lo_wad == _LO


def test_matching_observed_at_and_vector_resolves_to_success_without_a_hash():
    # Broadcast hash lost (e.g. provider failover mid-send) but the stored
    # lastObservedAt equals the observed_at we signed AND the stored vector
    # equals our signed WADs — our payload landed.
    w3 = _FakeW3()
    contract = _FakeContract(
        last_observed_at=_OBSERVED_AT,
        stored_rates={_TENORS[0]: (_UP[0], _LO[0])},
    )
    res = _resolve(w3, contract, [])
    assert res.ok and not res.skipped
    assert res.tx_hash == "CONFIRMED_VIA_OBSERVED_AT"


def test_matching_observed_at_with_foreign_vector_is_a_skip():
    # observed_at is wall-clock seconds, so a concurrent re-run can post a
    # DIFFERENT vector in the same second. Timestamp equality without vector
    # equality must NOT claim success (it would archive our unposted WADs as
    # landed) — it is a skip.
    w3 = _FakeW3()
    contract = _FakeContract(
        last_observed_at=_OBSERVED_AT,
        stored_rates={_TENORS[0]: (_UP[0] + 1, _LO[0])},  # off by 1 wei-WAD
    )
    res = _resolve(w3, contract, [])
    assert res.skipped and not res.ok


def test_matching_observed_at_with_unreadable_vector_is_a_skip():
    # lastObservedAt matches but the per-tenor read fails — proof incomplete,
    # degrade to skip, never claim success on a partial read.
    w3 = _FakeW3()
    contract = _FakeContract(last_observed_at=_OBSERVED_AT)  # no stored_rates
    res = _resolve(w3, contract, [])
    assert res.skipped and not res.ok


def test_foreign_post_resolves_to_benign_skip():
    # A fresher post from elsewhere (AWS re-run, competing poster) holds the
    # window: not ours (different lastObservedAt), no mined broadcast of ours.
    w3 = _FakeW3()
    res = _resolve(w3, _FakeContract(last_observed_at=_OBSERVED_AT + 300), [])
    assert res.skipped and not res.ok
    assert res.error_reason is None
    assert "UpdateTooFrequent" in res.skipped_reason


def test_unresolvable_state_degrades_to_skip_not_raise():
    # Receipt lookups fail AND the lastObservedAt read fails — the revert alone
    # still proves a younger post exists, so degrade to skip, never crash.
    h = bytes.fromhex("cd" * 32)
    w3 = _FakeW3()  # no receipts → lookups raise
    res = _resolve(w3, _FakeContract(raises=True), [h])
    assert res.skipped and not res.ok


def test_reverted_own_broadcast_does_not_count_as_success():
    # A mined-but-reverted (status 0) own tx is NOT a landed post.
    h = bytes.fromhex("ee" * 32)
    w3 = _FakeW3({h: {"status": 0}})
    res = _resolve(w3, _FakeContract(last_observed_at=_OBSERVED_AT + 300), [h])
    assert res.skipped and not res.ok


def test_post_result_skip_shape():
    # `skipped` is disjoint from both success and failure for the orchestrator.
    assert not PostResult(tx_hash="0xabc").skipped
    assert not PostResult(error_reason="boom").skipped
    skip = PostResult(skipped_reason="superseded")
    assert skip.skipped and not skip.ok and skip.error_reason is None
