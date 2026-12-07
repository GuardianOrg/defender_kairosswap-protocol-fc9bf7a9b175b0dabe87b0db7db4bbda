"""
Generic RPC quorum primitive for pricing reads.

The pricing path must not trust a single RPC provider: a node that is alive
but lying — or sitting on a fork — passes the liveness probe in
`rpc.make_web3_with_fallback`, and its answer would flow straight into an
on-chain post (the drift gate treats a large bogus move as a reason to post
*sooner*, and the contract's `maxRateChangeWad` clamp only slows a persistent
liar down, it doesn't detect one).

The core entrypoint is protocol-agnostic and deliberately shaped so it can be
shared across lambdas and ported to TypeScript:

    fetch_quorum_response_rpc(calls, quorum_number) -> QuorumResult

The caller constructs raw calldata (`QuorumCall(to, data, block)`); the
primitive probes the TRUSTED providers only (QuikNode + Alchemy + Uniblock;
the public tier is deliberately excluded — see config.get_trusted_rpc_urls),
requires the providers to be genuinely independent backends, pins one anchor
block a few confirmations behind the quorum_number-th highest head (same
hash + timestamp on a majority of providers, bounded age vs the wall clock),
executes every call on every provider at that block, and demands
BYTE-IDENTICAL responses from a unique majority of at least `quorum_number`
providers. A provider that is unreachable, can't serve the anchor, or is
outvoted is reported as an outlier while the majority carries the read; with
no unique majority (a 1-v-1 disagreement, an N-way split) the read fails
closed — a mismatch between live providers is never tolerable, and a bad
value still needs `quorum_number` independent backends to corroborate it.
It returns either the validated
response bytes or an `error_code` describing the problem — it does not raise
on quorum failures, so the policy of what to do about them (fail closed,
degrade with a warning, …) stays entirely with the caller. Consumers that
want the fail-closed exception behavior call `raise_quorum_error(result)`.

Deterministic reads at a pinned block have exactly one correct answer, which
is what makes exact-bytes comparison valid. A quorum failure turned into an
exception flows through the orchestrator's existing failure path — skipped
tick + Slack page — which is the intended fail-closed behavior: a missed post
costs nothing for hours (heartbeat 6h vs on-chain maxAgeSec 24h), a wrong
post is the attack surface this module exists to eliminate.

Strictness is governed by config.rpc_quorum_mode() — require / warn / off —
but the MODE decision lives in the caller (adapter.fetch_live_state); this
module only validates and reports.
"""

from __future__ import annotations

import logging
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Optional, Sequence
from urllib.parse import urlparse

from web3 import Web3

from config import get_trusted_rpc_urls, trusted_rpc_headers
from data.multicall import MULTICALL3, aggregate3_calldata, decode_aggregate3
from rpc import _redact, probe_web3

logger = logging.getLogger(__name__)

_TIER_NAMES = ("primary (QuikNode)", "Alchemy", "Uniblock")

def _env_float(key: str, default: float) -> float:
    """Parse a positive-finite numeric env knob defensively: empty/unset,
    non-numeric, non-finite (`nan`/`inf` would silently disable a bound), or
    non-positive values fall back to the default with a warning instead of
    crashing the cold start — this module is imported before any tick runs,
    so a typo during runtime tuning must not take the whole lambda down."""
    raw = os.environ.get(key, "")
    if not raw.strip():
        return default
    try:
        value = float(raw)
    except ValueError:
        value = float("nan")
    if not math.isfinite(value) or value <= 0:
        logger.warning(
            "%s=%r is not a positive finite number — falling back to %s",
            key, raw, default,
        )
        return default
    return value


# Max age of the pinned anchor block vs wall clock. A provider that is badly
# behind (or deliberately reports a stale head) drags `min(heads)` — and the
# anchor — into the past; all providers then honestly agree about that OLD
# block, so the byte-compare alone cannot catch it. Bounding the anchor's
# timestamp does: any lag on any provider makes the anchor old, which fails
# the tick closed here. 15 min is ~25× the normal anchor lag (a few
# confirmations) yet far fresher than the 12h utilization window it feeds.
MAX_ANCHOR_AGE_SEC = _env_float("QUORUM_MAX_ANCHOR_AGE_SEC", 900.0)

# Anchor distance behind min(heads) when the caller doesn't pass one; deep
# enough to sit clear of ordinary re-orgs on any supported chain. Callers
# with per-network policy (config.confirmations_for) pass it explicitly.
DEFAULT_CONFIRMATIONS = 5

# ── error codes (QuorumResult.error_code) ─────────────────────────────
ERR_NO_PROVIDER = "no_provider"                        # nothing reachable at all
ERR_INSUFFICIENT_PROVIDERS = "insufficient_providers"  # fewer independent providers than quorum_number
ERR_SAME_BACKEND = "same_backend"                      # trusted URLs collapse onto one backend
ERR_HEADER_MISMATCH = "header_mismatch"                # providers disagree on the anchor header
ERR_STALE_ANCHOR = "stale_anchor"                      # anchor too old vs wall clock
ERR_RESPONSE_MISMATCH = "response_mismatch"            # eth_call bytes differ across providers
ERR_CALL_FAILED = "call_failed"                        # an eth_call failed on some provider


class QuorumMismatchError(RuntimeError):
    """Providers disagreed on data that has exactly one correct value.
    Carries a structured `detail` dict so the Slack page names the anchor
    block and the conflicting answers."""

    def __init__(self, message: str, detail: Optional[dict] = None):
        super().__init__(message)
        self.detail = detail or {}


class QuorumStaleError(RuntimeError):
    """The pinned anchor block is too old to price from — at least one
    provider's head is lagging (or lying low). Fails the tick closed in every
    quorum mode; posting from stale state is wrong regardless of redundancy."""

    def __init__(self, message: str, detail: Optional[dict] = None):
        super().__init__(message)
        self.detail = detail or {}


class CallFailedError(RuntimeError):
    """An eth_call could not be executed (revert / node error). Distinct from
    the mismatch errors so callers can retry with different calldata — e.g.
    the Aave V3.0 → V3.1 IRM getter fallback — without ever swallowing an
    integrity failure."""

    def __init__(self, message: str, detail: Optional[dict] = None):
        super().__init__(message)
        self.detail = detail or {}


@dataclass(frozen=True)
class QuorumCall:
    """One raw eth_call: checksummable `to`, 0x-hex `data` calldata, and an
    optional explicit `block` (None → the pinned anchor block)."""

    to: str
    data: str
    block: Optional[int] = None


@dataclass(frozen=True)
class Provider:
    """A probed trusted Web3 client. `backend` is the registrable domain
    (quiknode.pro, alchemy.com, …) used as the independence identity."""

    w3: Web3
    backend: str
    url_redacted: str


@dataclass(frozen=True)
class ProviderPool:
    """Reachable, backend-distinct trusted providers, plus the build
    byproducts the primitive needs to explain a too-small pool."""

    providers: tuple = ()
    configured: int = 0                 # trusted URLs configured for the network
    probe_errors: tuple = ()            # per-tier probe failures (redacted)
    dropped_backends: tuple = ()        # backends dropped as same-backend duplicates


@dataclass(frozen=True)
class Anchor:
    """The pinned read block a majority of providers agreed on."""

    number: int
    block_hash: str
    timestamp: int
    heads: tuple = ()                   # per-provider head at pin time
    # Redacted URLs of the providers whose header matched the majority at pin
    # time. On anchor reuse across batches only these vote again: a provider
    # that served a different header for this block is on a fork (or lying)
    # and must not get a vote just because it can answer eth_call at the
    # block number. Empty (legacy/hand-built anchors) → every pool provider.
    participants: tuple = ()


@dataclass(frozen=True)
class QuorumResult:
    """Outcome of one fetch_quorum_response_rpc invocation.

    ok=True  → `responses` holds one validated bytes blob per call, in call
               order, byte-identical across `quorum_achieved` providers.
    ok=False → `error_code` is one of the ERR_* constants and `error_detail`
               carries the forensics (always a human-readable "reason" or
               "message" key). `providers` / `anchor` are still populated
               when they were established before the failure, so a caller
               may retry (e.g. with a lower quorum_number) without
               re-probing or re-pinning.
    """

    ok: bool
    responses: tuple = ()
    anchor: Optional[Anchor] = None
    providers: Optional[ProviderPool] = None
    quorum_achieved: int = 0
    error_code: Optional[str] = None
    error_detail: dict = field(default_factory=dict)
    # Providers that participated but were outvoted or failed mid-run while a
    # majority still stood — (url_redacted, stage, error) triples. Non-empty
    # outliers with ok=True is the "one provider is down or lying, majority
    # carried on" case; the caller decides whether that deserves a page.
    outliers: tuple = ()


def _block_hash_hex(block) -> str:
    """Normalized block hash for comparison: 0x-prefixed lowercase hex."""
    h = block["hash"]
    s = h.hex() if hasattr(h, "hex") else str(h)
    if not s.startswith("0x"):
        s = "0x" + s
    return s.lower()


def _provider_id(url: str) -> str:
    """Coarse provider identity: the registrable domain (last two host labels)
    — `quiknode.pro`, `alchemy.com`, … Two trusted URLs on the same provider
    are NOT independent quorum members: a misconfigured ETH_NODE_URL pointed
    at Alchemy would otherwise form a false 2-of-2 on one backend."""
    try:
        host = urlparse(url).netloc.rsplit("@", 1)[-1].split(":")[0].lower()
        labels = [p for p in host.split(".") if p]
        return ".".join(labels[-2:]) if len(labels) >= 2 else host
    except Exception:  # noqa: BLE001 — unparseable URL: fall back to full-string identity
        return url


def build_provider_pool(network: str, poa: bool = False) -> ProviderPool:
    """Probe the trusted providers for `network`, keeping only one client per
    backend (same-backend duplicates are dropped — they would agree with each
    other by construction, a false quorum that can't detect compromise)."""
    urls = get_trusted_rpc_urls(network)
    providers: list[Provider] = []
    errors: list[str] = []
    dropped: list[str] = []
    seen: set[str] = set()
    for idx, url in enumerate(urls):
        tier = _TIER_NAMES[idx] if idx < len(_TIER_NAMES) else f"trusted[{idx}]"
        backend = _provider_id(url)
        if backend in seen:
            logger.warning(
                "quorum[%s] %s shares backend %s with an earlier provider — dropped (not independent)",
                network, tier, backend,
            )
            dropped.append(backend)
            continue
        try:
            headers = trusted_rpc_headers(url)
            w3 = (probe_web3(url, poa=poa, headers=headers) if headers
                  else probe_web3(url, poa=poa))
        except Exception as e:  # noqa: BLE001 — collect and report per-tier
            logger.warning("quorum[%s] %s failed probe: %s", network, tier, e)
            errors.append(f"{tier}: {e}")
            continue
        seen.add(backend)
        providers.append(Provider(w3=w3, backend=backend, url_redacted=_redact(url)))
    return ProviderPool(
        providers=tuple(providers), configured=len(urls),
        probe_errors=tuple(errors), dropped_backends=tuple(dropped),
    )


# Same-block calls are folded into one Multicall3 aggregate3 eth_call, at most
# this many per request.
MULTICALL_MAX_CALLS = 50
# Explicit gas for the aggregate3 eth_call. Members share one gas pool, and a
# view that try/catches an inner call reads a starved member as "invalid" with
# success=true — so the pool must dwarf any batch. Under every provider's
# eth_call cap and every block gas limit these reads touch.
MULTICALL_GAS = 30_000_000


def _aggregate(w3: Web3, calls: Sequence[QuorumCall], block) -> Optional[list]:
    """(success, returnData) per call from one aggregate3, or None when the
    multicall itself fails or answers malformed bytes."""
    try:
        raw = w3.eth.call(
            {"to": MULTICALL3, "data": aggregate3_calldata(calls), "gas": MULTICALL_GAS},
            block_identifier=block,
        )
        return decode_aggregate3(bytes(raw), len(calls))
    except Exception as e:  # noqa: BLE001 — every failure falls back to direct calls
        logger.debug("aggregate3 of %d calls at %s fell back to direct calls: %s",
                     len(calls), block, type(e).__name__)
        return None


def execute_calls(w3: Web3, calls: Sequence[QuorumCall], default_block="latest") -> tuple:
    """Run `calls` on `w3` (each at `call.block`, else `default_block`) and
    return the raw response bytes, in call order. Raises CallFailedError on the
    first call, by index, that cannot be executed.

    Same-block calls go out as Multicall3 aggregate3 batches; a member's
    returnData on success is byte-for-byte its direct eth_call answer. Only
    successes are taken from a multicall: a failed member, or a multicall that
    fails outright, is re-run as a direct eth_call, so every failure raised
    here is the direct call's own (the V3.0 IRM probe's revert selects the
    V3.1 fallback in aave_live.read_irm_params).
    """
    out: list[Optional[bytes]] = [None] * len(calls)
    groups: dict = {}
    for i, c in enumerate(calls):
        groups.setdefault(c.block if c.block is not None else default_block, []).append(i)
    for blk, idxs in groups.items():
        for start in range(0, len(idxs), MULTICALL_MAX_CALLS):
            chunk = idxs[start:start + MULTICALL_MAX_CALLS]
            if len(chunk) < 2:
                continue
            results = _aggregate(w3, [calls[i] for i in chunk], blk)
            for i, (ok, data) in zip(chunk, results or ()):
                if ok:
                    out[i] = data

    for i, c in enumerate(calls):
        if out[i] is not None:
            continue
        blk = c.block if c.block is not None else default_block
        try:
            out[i] = bytes(w3.eth.call(
                {"to": Web3.to_checksum_address(c.to), "data": c.data},
                block_identifier=blk,
            ))
        except Exception as e:  # noqa: BLE001 — revert or transport error, caller decides
            raise CallFailedError(
                f"eth_call failed for call {i} (to {c.to}, block {blk}): {e}",
                detail={"call_index": i, "to": c.to, "data": c.data,
                        "block": blk, "error": str(e)},
            ) from e
    return tuple(out)


def _execute_on_all(participants: Sequence[Provider], calls: Sequence[QuorumCall],
                    anchor_number: int) -> list:
    """Run the batch on every participant AT THE SAME TIME and return
    `(provider, responses | None, CallFailedError | None)` in participant order.

    Each provider is its own Web3 client over its own HTTP session, so one
    worker per provider is contention-free; the batch's wall time becomes the
    slowest provider's instead of the sum of all three. Participant order is
    preserved because the mismatch report names providers by position.
    """
    def one(p: Provider):
        try:
            return p, execute_calls(p.w3, calls, default_block=anchor_number), None
        except CallFailedError as e:
            return p, None, e

    if len(participants) <= 1:
        return [one(p) for p in participants]
    with ThreadPoolExecutor(max_workers=len(participants),
                            thread_name_prefix="quorum") as pool:
        return list(pool.map(one, participants))


def _majority_group(groups: dict, quorum_number: int) -> Optional[list]:
    """Winner among `groups` (answer -> [provider, ...]): the UNIQUE largest
    group of size >= quorum_number. A tie for largest is a split with no
    majority — a mismatch between live providers is never tolerable, so ties
    return None (fail closed) rather than picking a side."""
    ordered = sorted(groups.values(), key=len, reverse=True)
    if not ordered or len(ordered[0]) < quorum_number:
        return None
    if len(ordered) > 1 and len(ordered[1]) == len(ordered[0]):
        return None
    return ordered[0]


def _pin_anchor(
    providers: Sequence[Provider],
    quorum_number: int,
    confirmations: int,
    max_age_sec: Optional[float] = None,
    now_ts: Optional[float] = None,
) -> tuple:
    """Pin the quorum read block and return (anchor, participants, outliers):
    the anchor is `confirmations` behind the quorum_number-th highest head —
    the highest block at least quorum_number providers claim to have, so one
    lagging provider can neither drag the anchor into the past nor force a
    fresh head nobody else can serve — verified to have the SAME hash and
    timestamp on a majority of providers, and to be no older than
    `max_age_sec` (default MAX_ANCHOR_AGE_SEC) against the wall clock.

    The header check is the cheapest possible integrity test — one read per
    provider — and catches a forked or fabricating node before we spend the
    full call batch on it. The age check catches the failure the header check
    can't: providers agreeing about a genuinely-old block. The timestamp is
    compared alongside the hash because a lying provider could report the
    true hash but fabricated header fields to defeat the age check. Both
    checks run even for a single provider.

    A provider that cannot serve a head or the anchor header — or that
    disagrees with the majority header — is dropped as an outlier as long as
    quorum_number providers remain; with no majority left the pin fails
    closed (CallFailedError when too few could answer at all,
    QuorumMismatchError when live providers split)."""
    max_age = MAX_ANCHOR_AGE_SEC if max_age_sec is None else max_age_sec
    now = time.time() if now_ts is None else now_ts

    outliers: list = []
    head_by_p: dict = {}
    for p in providers:
        try:
            head_by_p[p] = int(p.w3.eth.block_number)
        except Exception as e:  # noqa: BLE001 — unreachable mid-run: outlier
            outliers.append((p.url_redacted, "head", str(e)))
    heads = tuple(head_by_p.values())
    if len(head_by_p) < quorum_number:
        raise CallFailedError(
            f"only {len(head_by_p)} provider(s) served a head "
            f"(need {quorum_number}): {'; '.join(f'{u}: {e}' for u, _, e in outliers)}",
            detail={"heads": heads, "outliers": tuple(outliers)},
        )
    anchor_number = sorted(heads, reverse=True)[quorum_number - 1] - confirmations
    if anchor_number < 0:
        raise RuntimeError(
            f"quorum anchor below genesis (heads={heads}, confirmations={confirmations})"
        )

    header_by_p: dict = {}
    groups: dict = {}
    for p in head_by_p:
        try:
            block = p.w3.eth.get_block(anchor_number)
            hdr = (_block_hash_hex(block), int(block["timestamp"]))
        except Exception as e:  # noqa: BLE001 — can't serve the anchor: outlier
            outliers.append((p.url_redacted, "header", str(e)))
            continue
        header_by_p[p] = hdr
        groups.setdefault(hdr, []).append(p)

    winner = _majority_group(groups, quorum_number)
    if winner is None:
        if len(header_by_p) < quorum_number:
            raise CallFailedError(
                f"only {len(header_by_p)} provider(s) served the anchor header "
                f"at block {anchor_number} (need {quorum_number})",
                detail={"anchor_block": anchor_number, "heads": heads,
                        "outliers": tuple(outliers)},
            )
        first = next(iter(header_by_p))
        hash_0, ts_0 = header_by_p[first]
        other = next(p for p, h in header_by_p.items() if h != (hash_0, ts_0))
        h, ts = header_by_p[other]
        raise QuorumMismatchError(
            f"no majority on the block header at anchor {anchor_number}: "
            f"{first.url_redacted} says ({hash_0}, ts {ts_0}), "
            f"{other.url_redacted} says ({h}, ts {ts})",
            detail={
                "anchor_block": anchor_number,
                "hash_primary": hash_0,
                "hash_secondary": h,
                "timestamp_primary": ts_0,
                "timestamp_secondary": ts,
                "heads": heads,
            },
        )
    hash_0, ts_0 = header_by_p[winner[0]]
    for p, hdr in header_by_p.items():
        if hdr != (hash_0, ts_0):
            outliers.append((p.url_redacted, "header",
                             f"disagrees with majority: hash {hdr[0]}, ts {hdr[1]}"))

    age = now - ts_0
    if age > max_age:
        raise QuorumStaleError(
            f"anchor block {anchor_number} is {age:.0f}s old (max {max_age:.0f}s) — "
            f"provider heads are lagging (heads {heads}); refusing to price from "
            "stale state",
            detail={
                "anchor_block": anchor_number,
                "anchor_timestamp": ts_0,
                "age_sec": age,
                "max_age_sec": max_age,
                "heads": heads,
            },
        )

    logger.info(
        "quorum anchor pinned @ block %d (hash %s, age %ds, heads %s, conf %d, "
        "%d provider(s) agree)",
        anchor_number, hash_0[:10] + "…", int(age), heads, confirmations,
        len(winner),
    )
    anchor = Anchor(number=anchor_number, block_hash=hash_0, timestamp=ts_0, heads=heads,
                    participants=tuple(p.url_redacted for p in winner))
    return anchor, list(winner), outliers


def fetch_quorum_response_rpc(
    calls: Sequence[QuorumCall],
    quorum_number: int = 2,
    *,
    network: Optional[str] = None,
    poa: bool = False,
    confirmations: int = DEFAULT_CONFIRMATIONS,
    providers: Optional[ProviderPool] = None,
    anchor: Optional[Anchor] = None,
    max_age_sec: Optional[float] = None,
    now_ts: Optional[float] = None,
) -> QuorumResult:
    """Execute `calls` on `quorum_number` independent trusted providers at one
    pinned block and return the validated responses, or an error code.

    Pass `network` on the first invocation (the pool is probed and the anchor
    pinned); thread `result.providers` / `result.anchor` into subsequent
    invocations to keep every batch of a run on the same providers and the
    same coherent read block without re-probing or re-pinning.
    """
    if quorum_number < 1:
        raise ValueError("quorum_number must be >= 1")

    pool = providers
    if pool is None:
        if network is None:
            raise ValueError("network is required when no provider pool is passed")
        pool = build_provider_pool(network, poa=poa)

    if not pool.providers:
        reason = (
            f"no trusted RPC provider reachable across {pool.configured} candidate(s): "
            f"{'; '.join(pool.probe_errors) or 'none configured'}"
        )
        return QuorumResult(ok=False, error_code=ERR_NO_PROVIDER,
                            error_detail={"reason": reason})

    if len(pool.providers) < quorum_number:
        if pool.dropped_backends:
            code = ERR_SAME_BACKEND
            reason = (
                f"trusted URLs share one backend ({pool.dropped_backends[0]}) — not "
                "independent; fix ETH_NODE_URL to a non-Alchemy provider"
            )
        elif pool.configured < quorum_number:
            code = ERR_INSUFFICIENT_PROVIDERS
            reason = "no second trusted provider configured (ALCHEMY_API_KEY missing?)"
        else:
            code = ERR_INSUFFICIENT_PROVIDERS
            reason = f"only one trusted provider reachable ({'; '.join(pool.probe_errors)})"
        return QuorumResult(
            ok=False, providers=pool, error_code=code,
            error_detail={"reason": reason, "available": len(pool.providers),
                          "required": quorum_number},
        )

    active = pool.providers
    outliers: list = []
    if anchor is None:
        if len(active) >= 2:
            logger.info(
                "quorum provider pool up: %s",
                " + ".join(p.url_redacted for p in active),
            )
        try:
            anchor, participants, outliers = _pin_anchor(
                active, quorum_number, confirmations,
                max_age_sec=max_age_sec, now_ts=now_ts)
        except QuorumMismatchError as e:
            return QuorumResult(ok=False, providers=pool, error_code=ERR_HEADER_MISMATCH,
                                error_detail={**e.detail, "message": str(e)})
        except QuorumStaleError as e:
            return QuorumResult(ok=False, providers=pool, error_code=ERR_STALE_ANCHOR,
                                error_detail={**e.detail, "message": str(e)})
        except CallFailedError as e:
            return QuorumResult(ok=False, providers=pool, error_code=ERR_CALL_FAILED,
                                error_detail={**e.detail, "message": str(e)})
    else:
        # Anchor reuse across batches: only the providers whose header matched
        # the majority at pin time vote again. A forked provider CAN answer
        # eth_call at the anchor's block number, so "it will fail its calls"
        # is not a safe assumption — it is excluded here and re-reported as
        # an outlier. Call-stage failures are not sticky: a provider that
        # merely hiccuped on an earlier batch is retried.
        if anchor.participants:
            participants = [p for p in active if p.url_redacted in anchor.participants]
            for p in active:
                if p.url_redacted not in anchor.participants:
                    outliers.append((p.url_redacted, "header",
                                     "excluded: did not match the majority header at pin"))
        else:
            participants = list(active)

    responses_by_p: dict = {}
    call_failures: list = []
    for p, resp, err in _execute_on_all(participants, calls, anchor.number):
        if err is None:
            responses_by_p[p] = resp
        else:
            call_failures.append((p, err))
            outliers.append((p.url_redacted, "call", str(err)))
    if len(responses_by_p) < quorum_number:
        p, e = call_failures[0]
        return QuorumResult(
            ok=False, providers=pool, anchor=anchor, error_code=ERR_CALL_FAILED,
            error_detail={"provider": p.url_redacted, "message": str(e), **e.detail},
            outliers=tuple(outliers),
        )

    groups: dict = {}
    for p, resp in responses_by_p.items():
        groups.setdefault(resp, []).append(p)
    winner = _majority_group(groups, quorum_number)
    if winner is None:
        # No unique majority (a 1-v-1 disagreement, or an N-way split). Name
        # the first divergent pair and the first differing call, byte-exact.
        first = next(iter(responses_by_p))
        base = responses_by_p[first]
        p = next(q for q, r in responses_by_p.items() if r != base)
        resp = responses_by_p[p]
        i = next(j for j, (a, b) in enumerate(zip(base, resp)) if a != b)
        c = calls[i]
        blk = c.block if c.block is not None else anchor.number
        message = (
            f"providers disagree on eth_call response at pinned block {blk} "
            f"(call {i} to {c.to}): {first.url_redacted} vs {p.url_redacted}"
        )
        return QuorumResult(
            ok=False, providers=pool, anchor=anchor,
            error_code=ERR_RESPONSE_MISMATCH,
            error_detail={
                "message": message,
                "anchor_block": anchor.number,
                "call_index": i,
                "to": c.to,
                "data": c.data,
                "block": blk,
                "response_primary": "0x" + base[i].hex(),
                "response_secondary": "0x" + resp[i].hex(),
                "provider_primary": first.url_redacted,
                "provider_secondary": p.url_redacted,
            },
            outliers=tuple(outliers),
        )

    base = responses_by_p[winner[0]]
    for p, resp in responses_by_p.items():
        if resp != base:
            outliers.append((p.url_redacted, "response",
                             "byte-mismatch with the majority — outvoted"))
    if outliers:
        logger.warning(
            "quorum carried %d-of-%d with outlier(s): %s",
            len(winner), len(active),
            "; ".join(f"{u} [{stage}] {err}" for u, stage, err in outliers),
        )
    logger.info(
        "quorum %d-of-%d OK @ block %d: %d call(s) byte-identical",
        len(winner), len(active), anchor.number, len(calls),
    )
    return QuorumResult(ok=True, responses=base, anchor=anchor, providers=pool,
                        quorum_achieved=len(winner), outliers=tuple(outliers))


def raise_quorum_error(result: QuorumResult) -> None:
    """Convert a failed QuorumResult into the fail-closed exception family, for
    callers that want quorum failures to flow through an exception-based error
    path (the orchestrator turns these into a skipped tick + Slack page)."""
    if result.ok:
        raise ValueError("raise_quorum_error called on a successful result")
    detail = dict(result.error_detail)
    message = detail.get("message") or detail.get("reason") or result.error_code
    code = result.error_code
    if code == ERR_STALE_ANCHOR:
        raise QuorumStaleError(message, detail)
    if code in (ERR_HEADER_MISMATCH, ERR_RESPONSE_MISMATCH):
        raise QuorumMismatchError(message, detail)
    if code == ERR_CALL_FAILED:
        raise CallFailedError(message, detail)
    raise RuntimeError(message)
