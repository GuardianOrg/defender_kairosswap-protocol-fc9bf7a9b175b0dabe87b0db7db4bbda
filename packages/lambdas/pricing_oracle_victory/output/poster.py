"""
On-chain poster: submits dual-sided risk premiums to RiskRateOracle on Base.

Calls `postRiskPremiums(tenors, upRates, loRates, observedAt, deadline, signatures)` —
EIP-712 N-of-M signed. Both rate vectors are signed together so the
up/lo pair is atomic; a partial post cannot exist on chain.

Day-1 signing is 1-of-1 (single KMS key). The contract already verifies
arbitrary N-of-M via `BaseTimelockedOracle._verifySignatures`, so scaling up
later is a deploy-time change to the oracle's signer set + adding more
KMS_SIGNER_KEY_IDS to this lambda's config — no contract change required.

Inputs to this module are decimal-APY floats; WAD scaling happens here at
the contract boundary so upstream stays protocol-agnostic.
"""

import logging
import os
import random
import re
import time
from typing import List, Optional, Sequence, Tuple

from eth_abi import decode as abi_decode
from eth_abi import encode as abi_encode
from eth_utils import keccak
from web3 import Web3
from web3.exceptions import TimeExhausted

from config import (
    AWS_REGION,
    NETWORK,
    chain_id_for,
    get_kms_key_id,
    legacy_gas_for,
    min_priority_fee_wei_for,
    min_signer_balance_for,
    poa_for,
    rpc_quorum_mode,
)
from data.quorum import QuorumCall
from data.quorum_reader import QuorumReader
from monitoring import watchdog
from monitoring.slack import (
    notify_error, notify_low_balance, notify_post_rejected, notify_rate_clamped,
)
from output.kms_signer import KmsSigner
from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)

WAD = 10**18
MAX_RETRIES = 3
BACKOFF_BASE = 2  # seconds

# ---- Nonce / fee handling: DEFENCE IN DEPTH, NOT A LOCK ----------------------
# Same-chain sends are serialized by DESIGN: one EventBridge schedule per chain
# delivers every oracle on that chain to one invocation, which posts them in
# order; the function timeout is below the schedule period and async retries
# are off, so two ticks for one chain never overlap. What is left is the
# accidental case — a manual `aws lambda invoke` while a tick is running, or a
# tx from a previous invocation still sitting in the mempool. The rules below
# make that self-heal instead of burning the retry ladder:
#   * the nonce is read at "pending", so a still-pending tx of ours is queued
#     behind rather than replaced by accident;
#   * a nonce race on send (nonce too low / underpriced / already known) is a
#     CHEAP retry — re-read, jitter, re-send — not a failed attempt;
#   * a receipt that never arrives is REPLACED at the same nonce with a fee bump
#     (EIP-1559 needs ≥ +12.5% on both fields), not queued behind forever.
NONCE_RETRY_MAX = 4        # cheap re-reads per invocation before giving up
REPLACE_MAX = 3            # fee bumps per invocation before giving up
FEE_BUMP = 1.125           # geth/op-geth replacement threshold (+12.5%)
MAX_FEE_BASE_MULT = 8      # never bid more than this × baseFee for maxFeePerGas
NONCE_JITTER_SEC = (0.5, 2.0)

# Receipt-wait sizing for the retry loop. Uncapped, the worst case is
# MAX_RETRIES × RECEIPT_TIMEOUT_SEC ≈ 360s+ — structurally over the Lambda
# timeout, so a tx slow to mine on early attempts guaranteed a hard kill
# mid-wait (the 2026-08-30 prod incident). Each attempt now sizes its wait to
# the remaining invocation budget (watchdog.remaining_sec) and the loop aborts
# cleanly — through the normal error paths, with the real reason — when no
# useful attempt fits.
RECEIPT_TIMEOUT_SEC = 120   # per-attempt receipt wait when budget allows
MIN_RECEIPT_WAIT_SEC = 30   # an attempt with less wait than this isn't useful
BUDGET_MARGIN_SEC = 30      # keep for post-loop work + later markets; must
                            # exceed watchdog.GRACE_SEC so a clean abort lands
                            # before the imminent-timeout page would fire


def _receipt_budget(remaining) -> Optional[int]:
    """Seconds the next attempt may wait for its receipt given ~`remaining`s of
    Lambda budget, or None when there is no room for a useful attempt.
    `remaining=None` (no watchdog armed: run_local, tests) means unlimited."""
    if remaining is None:
        return RECEIPT_TIMEOUT_SEC
    usable = int(remaining - BUDGET_MARGIN_SEC)
    if usable < MIN_RECEIPT_WAIT_SEC:
        return None
    return min(RECEIPT_TIMEOUT_SEC, usable)

# Re-ping interval for a SUSTAINED low balance, per post network. The condition
# persists until a human tops up, but the check runs every tick (and once per
# market), so without a cooldown one underfunded signer is ~100 pings/day — noise
# that trains the channel to ignore the one alert that needs a human. State is
# in-memory: a cold start forgets and re-pings once, which is acceptable (rare at
# a 15-minute cadence, and a fresh ping after a deploy is arguably a feature).
BALANCE_ALERT_COOLDOWN_SEC = float(os.environ.get("BALANCE_ALERT_COOLDOWN_HOURS", "6")) * 3600.0
_last_balance_alert_monotonic: dict[str, float] = {}


def _check_and_alert_balance(w3: Web3, address: str, network: str = "") -> None:
    """Check the signer's native-token balance on the post chain; Slack ping if low.

    The threshold is PER-NETWORK (config.min_signer_balance_for): a postRiskPremiums
    tx burns ~0.0001 ETH on Base but ~10–50× more on mainnet, so each post chain
    carries its own threshold from config.json (env-overridable per network).

    A sustained breach pings at most once per BALANCE_ALERT_COOLDOWN_SEC per
    network; recovering above the threshold clears the state, so the NEXT breach
    pings immediately (edge-triggered, with a slow heartbeat while it persists).

    Best-effort: any exception (RPC blip, malformed value, etc.) is swallowed
    with a warning so the post path is never blocked by a balance check.
    """
    try:
        threshold_eth = min_signer_balance_for(network)
        balance_wei = w3.eth.get_balance(Web3.to_checksum_address(address))
        balance_eth = float(Web3.from_wei(balance_wei, "ether"))
        if balance_eth < threshold_eth:
            now = time.monotonic()
            last = _last_balance_alert_monotonic.get(network)
            if last is not None and now - last < BALANCE_ALERT_COOLDOWN_SEC:
                logger.warning(
                    "Signer %s balance %.6f ETH below threshold %.6f — alert suppressed "
                    "(cooldown, last ping %.0fs ago)",
                    address, balance_eth, threshold_eth, now - last,
                )
                return
            logger.warning(
                "Signer %s balance %.6f ETH below threshold %.6f — alerting",
                address, balance_eth, threshold_eth,
            )
            # Record the ping only after the notify call returns: if a future
            # notify path ever raises, the outer except must not leave a phantom
            # cooldown suppressing alerts nobody received. (_post itself swallows
            # delivery errors today, so this guards the exception path only.)
            notify_low_balance(address=address, balance_eth=balance_eth, chain=network)
            _last_balance_alert_monotonic[network] = now
        else:
            _last_balance_alert_monotonic.pop(network, None)
            logger.info(
                "Signer balance OK: %.6f ETH (threshold %.6f)",
                balance_eth, threshold_eth,
            )
    except Exception as e:
        logger.warning("Failed to check signer balance for %s: %s", address, e)


def precheck_signer_balance(*, network: Optional[str] = None) -> None:
    """Pre-pipeline signer balance check.

    Called at the top of the lambda pipeline so an already-empty wallet pings
    Slack *before* we spend time fetching source-chain state and running the
    model. Covers the case the AI reviewer flagged: if the wallet is below
    usable gas, the send_raw_transaction path fails and a post-success check
    would never fire. Build a one-shot post-chain web3, run the check, return.
    Best-effort: never raises.
    """
    try:
        net = network or NETWORK
        signer = _get_signer()
        address = signer.get_ethereum_address()
        w3 = make_web3_with_fallback(net, poa=poa_for(net))
        _check_and_alert_balance(w3, address, network=net)
    except Exception as e:
        logger.warning("precheck_signer_balance skipped due to error: %s", e)


def _selector(signature: str) -> str:
    """4-byte function/error selector as `0x` hex (e.g. `0xe4025932`)."""
    return "0x" + keccak(text=signature)[:4].hex()


# Known custom errors thrown by RiskRateOracle / BaseTimelockedOracle on
# `postRiskPremiums`. Mapped from selector → (name, abi_types) so we can
# decode the revert data into a human-readable message and decide whether
# retrying is pointless.
_KNOWN_REVERTS: dict[str, Tuple[str, list[str]]] = {
    _selector("UpdateTooFrequent(uint256,uint256)"):       ("UpdateTooFrequent",       ["uint256", "uint256"]),
    _selector("RateExceedsBounds(uint256,int256)"):        ("RateExceedsBounds",       ["uint256", "int256"]),
    _selector("RateChangeTooLarge(uint256,int256,int256,uint256)"): ("RateChangeTooLarge", ["uint256", "int256", "int256", "uint256"]),
    _selector("ArrayLengthMismatch()"):                    ("ArrayLengthMismatch",     []),
    _selector("EmptyArray()"):                             ("EmptyArray",              []),
    _selector("TenorCountMismatch(uint256,uint256)"):      ("TenorCountMismatch",      ["uint256", "uint256"]),
    _selector("TenorMismatch(uint256,uint256)"):           ("TenorMismatch",           ["uint256", "uint256"]),
    _selector("DeadlineExpired()"):                        ("DeadlineExpired",         []),
    _selector("InsufficientSignatures(uint256,uint256)"):  ("InsufficientSignatures",  ["uint256", "uint256"]),
    _selector("UnauthorizedSigner(address)"):              ("UnauthorizedSigner",      ["address"]),
    _selector("DuplicateOrUnsortedSigner(address)"):       ("DuplicateOrUnsortedSigner", ["address"]),
    _selector("ObservedAtInFuture(uint256)"):              ("ObservedAtInFuture",      ["uint256"]),
    _selector("ObservedAtTooStale(uint256)"):              ("ObservedAtTooStale",      ["uint256"]),
}


def _decode_revert(exc: BaseException) -> Optional[str]:
    """Best-effort: pull a 4-byte selector out of an exception and decode it
    against `_KNOWN_REVERTS`. Returns a human-readable string like
    `UpdateTooFrequent(lastUpdate=1778192551, minInterval=14400)` or None
    when the exception isn't a recognised contract revert.

    web3.py wraps revert data in different shapes depending on whether the
    error came from `eth_call` (gas estimation) or `eth_sendRawTransaction`,
    so rather than walking those structures we scrape the string repr for
    a plausible 0x-hex blob — works across web3.py versions and RPC providers.

    Every hex blob is tried, not just the first. Provider errors routinely carry
    OTHER hex before the revert data — the `from` address in an echoed tx dict, the
    contract address in a prose message — and taking the first blob decoded those to
    None. The cost of that was not cosmetic: an undecoded revert is treated as a
    transient error, so a `RateChangeTooLarge` bounce got three pointless retries
    (its cause cannot change in seconds) and, worse, never reached
    `_page_if_rate_change_too_large` — the one alert that exists to say the quote is
    frozen and drifting toward staleness. Matching on the SELECTOR rather than on
    position is what makes the scrape robust: a 20-byte address cannot collide with a
    known error selector except by 1-in-4-billion accident.
    """
    blob = " ".join(str(a) for a in (exc.args or [])) + " " + str(exc)
    for match in re.finditer(r"0x[0-9a-fA-F]{8,}", blob):
        raw = match.group(0)
        entry = _KNOWN_REVERTS.get(raw[:10])
        if entry is not None:
            break
    else:
        return None
    name, types = entry
    if not types:
        return f"{name}()"
    payload = bytes.fromhex(raw[10:])
    expected = 32 * len(types)
    if len(payload) < expected:
        # Truncated — show what we have rather than crashing the caller.
        return f"{name}(<malformed payload>)"
    try:
        decoded = abi_decode(types, payload[:expected])
    except Exception:  # noqa: BLE001 — defensive; never let decoding kill the caller
        return f"{name}(<undecodable>)"
    args = ", ".join(repr(v) for v in decoded)
    return f"{name}({args})"

# Signature deadline window — must be far enough out for the tx to mine,
# but tight enough that a stalled mempool signature cannot be replayed
# after a fresh post lands.
DEADLINE_BUFFER_SEC = 600  # 10 minutes

# Backdate the attested observation time by a small margin. The contract rejects
# `observedAt > block.timestamp` with zero tolerance, so a lambda host clock running
# ahead of the L2 sequencer (or L2 block-timestamp lag) could otherwise revert an
# otherwise-valid post as `ObservedAtInFuture`. The data is in fact observed slightly
# before this point (source fetch + model run), so backdating is also more accurate;
# the margin is negligible against an hours-scale `maxAgeSec`.
OBSERVED_AT_BACKDATE_SEC = 120  # 2 minutes

# ABI for the dual-sided posting interface. Inline so config changes don't
# need to touch this file when other oracle ABIs are tweaked.
#
# `postRiskPremiums` carries a signer-attested `observedAt` (audit L-11).
_RISK_PREMIUMS_VIEW_ABI = [
    {
        "inputs": [],
        "name": "forecastNonce",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "requiredSignatures",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    # Read on an `UpdateTooFrequent` bounce to tell "our own payload already
    # landed" (stored value == the observed_at we signed) from a genuine
    # cadence race (see `_resolve_update_too_frequent`).
    {
        "inputs": [],
        "name": "lastObservedAt",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    # Per-tenor stored premiums + the active circuit-breaker config, read so
    # the poster can pre-clamp each side to within `maxRateChangeWad` of the
    # last *fresh* on-chain rate (mirrors `_validateRateVector`).
    {
        "inputs": [{"name": "", "type": "uint256"}],
        "name": "riskPremiums",
        "outputs": [
            {"name": "upRate", "type": "int256"},
            {"name": "loRate", "type": "int256"},
            {"name": "updatedAt", "type": "uint256"},
        ],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "maxRateChangeWad",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "maxAgeSec",
        "outputs": [{"name": "", "type": "uint256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "minRateBoundWad",
        "outputs": [{"name": "", "type": "int256"}],
        "stateMutability": "view",
        "type": "function",
    },
    {
        "inputs": [],
        "name": "maxRateBoundWad",
        "outputs": [{"name": "", "type": "int256"}],
        "stateMutability": "view",
        "type": "function",
    },
]

_POST_RISK_PREMIUMS_FN = {
    "inputs": [
        {"name": "tenors", "type": "uint256[]"},
        {"name": "upRates", "type": "int256[]"},
        {"name": "loRates", "type": "int256[]"},
        {"name": "observedAt", "type": "uint256"},
        {"name": "deadline", "type": "uint256"},
        {"name": "signatures", "type": "bytes[]"},
    ],
    "name": "postRiskPremiums",
    "outputs": [],
    "stateMutability": "nonpayable",
    "type": "function",
}


def _risk_premiums_abi() -> list:
    """ABI for the observed-at (current) posting schema."""
    return [_POST_RISK_PREMIUMS_FN, *_RISK_PREMIUMS_VIEW_ABI]

# Module-level signer (cached across warm Lambda invocations).
_signer: Optional[KmsSigner] = None


def _get_signer() -> KmsSigner:
    """Get or create the KMS signer (cached for Lambda warm starts)."""
    global _signer
    if _signer is None:
        kid = get_kms_key_id()
        if not kid:
            raise ValueError(
                "No KMS_ORACLE_SIGNER_KEY_ID configured — cannot sign "
                "premium posts. Set via env var or Secrets Manager."
            )
        _signer = KmsSigner(kms_key_id=kid, region=AWS_REGION)
    return _signer


def apy_float_to_wad(apy: float) -> int:
    """Decimal APY (e.g. 0.0123 = 1.23%) → int256 WAD.

    Premiums are non-negative by construction (`FLOOR_PREMIUM`, 50bp per side, in
    risk_premium.py). Negative inputs clip to zero rather than crash, but note that
    zero is NOT a postable value on the shipped oracle: the deployed
    `minRateBoundWad` is 50bp — the same 50bp — so a zero here survives only because
    `_clamp_rate_changes` lifts it to the bound. That tie is load-bearing and
    unguarded across two repos; see review/TODO.md § "Session 14" F1.
    """
    if apy < 0:
        return 0
    return int(round(apy * WAD))


# ── Raw calldata for the posting-path quorum reads ────────────────────────
# The gate (read_oracle_state) and clamp (_clamp_rate_changes) read the oracle's
# stored premiums and circuit-breaker config off the DESTINATION chain. Those
# reads decide *whether* and *what* to post, so a single lying provider on the
# post side can suppress posts or ratchet the value down (the drift/heartbeat
# gate and the clamp both trust their inputs). They go through the same RPC
# quorum the pricing path uses — same trusted providers, one pinned block,
# byte-identical — but FAIL OPEN (see QuorumReader(fail_open=True)): an
# unverifiable read yields the safe default (post / leave unclamped), never a
# trusted single-provider answer. Encoded as raw calldata (via the existing
# `_selector`, which returns `0x`-hex) so the quorum primitive can execute them
# without a live contract object.
_SEL_RISK_PREMIUMS = _selector("riskPremiums(uint256)")
_SEL_MAX_RATE_CHANGE_WAD = _selector("maxRateChangeWad()")
_SEL_MAX_AGE_SEC = _selector("maxAgeSec()")
_SEL_MIN_RATE_BOUND_WAD = _selector("minRateBoundWad()")
_SEL_MAX_RATE_BOUND_WAD = _selector("maxRateBoundWad()")


def _risk_premiums_call(oracle: str, tenor_seconds: int) -> QuorumCall:
    """`riskPremiums(uint256)` calldata → (int256 upRate, int256 loRate,
    uint256 updatedAt)."""
    data = _SEL_RISK_PREMIUMS + abi_encode(["uint256"], [int(tenor_seconds)]).hex()
    return QuorumCall(to=oracle, data=data)


def _config_call(oracle: str, selector: str) -> QuorumCall:
    """A no-arg view getter on the oracle (maxRateChangeWad / maxAgeSec /
    minRateBoundWad / maxRateBoundWad); `selector` is `0x`-hex calldata."""
    return QuorumCall(to=oracle, data=selector)


def read_oracle_state(
    contract_address: str,
    tenor_days: Sequence[int],
    *,
    network: Optional[str] = None,
    chain_id: Optional[int] = None,
    live: bool | None = None,
) -> Tuple[dict, int]:
    """Read current on-chain premium state for the posting pre-check.

    Returns ``(stored, now_ts, bounds)`` where:
      * ``bounds`` is ``(minRateBoundWad, maxRateBoundWad)`` as APY floats, or
        None when they could not be read. The gate clips its targets to them
        before comparing (orchestrator): a side the model prices UNDER the
        oracle's minimum is stored AT the minimum by the clamp below, and a
        gate that kept comparing the raw target against that stored value
        would read a fall every tick and post every tick for as long as the
        bound binds — paying gas and paging each time for a number the
        contract will never hold. Clipped, the comparison is between what
        would be stored and what is stored.
      * ``stored`` is ``{tenor_days: (up_apy, lo_apy, updated_at)}`` for every
        tenor whose ``riskPremiums(tenor)`` read succeeded — WAD→APY converted.
        Tenors that fail to read (or the whole call, on RPC error) are absent,
        which the posting policy treats as bootstrap → post.
      * ``now_ts`` is the destination-chain block timestamp (matches the
        contract's clock; falls back to the host clock if the read fails).

    This read decides *whether* to post, so a single lying provider that
    fabricates "stored already equals your target, updated just now" would
    defeat both the drift and heartbeat triggers and silently suppress posts.
    In ``require``/``warn`` mode the read is cross-checked through the RPC quorum
    (same trusted providers as the pricing path, one pinned block); an
    unverifiable read (mismatch / stale / single-provider in ``require``) FAILS
    OPEN — empty ``stored`` → bootstrap → post — because skipping is the
    suppression attack. ``now_ts`` then comes from the quorum's bounded-age
    pinned anchor, which a lying head cannot fabricate past ``data.quorum``'s age
    check. ``off`` mode keeps the legacy single-provider read. ``live`` is this
    tick's write intent, forwarded to ``rpc_quorum_mode``.

    Read-only: never signs. Reuses the ``riskPremiums`` view getter (PR #857).
    """
    net = network or NETWORK
    mode = rpc_quorum_mode(live=live)
    if mode == "off":
        return _read_oracle_state_single(contract_address, tenor_days, net)
    return _read_oracle_state_quorum(contract_address, tenor_days, net, mode)


def _read_bounds_single(contract) -> Optional[Tuple[float, float]]:
    try:
        return (int(contract.functions.minRateBoundWad().call()) / WAD,
                int(contract.functions.maxRateBoundWad().call()) / WAD)
    except Exception as e:  # noqa: BLE001 — bounds unreadable → the gate compares raw targets
        logger.warning("read_oracle_state: bounds read failed (%s); gate compares raw targets", e)
        return None


def _read_oracle_state_single(
    contract_address: str, tenor_days: Sequence[int], net: str,
) -> Tuple[dict, int, Optional[Tuple[float, float]]]:
    """Legacy single-provider gate read (RPC_QUORUM_MODE=off) — the liveness-only
    fallback ladder, best-effort and fail-open on any error."""
    stored: dict = {}
    try:
        w3 = make_web3_with_fallback(net, poa=poa_for(net))
        contract = w3.eth.contract(
            address=Web3.to_checksum_address(contract_address),
            abi=_risk_premiums_abi(),
        )
        try:
            now_ts = int(w3.eth.get_block("latest")["timestamp"])
        except Exception:  # noqa: BLE001 — clock fallback; never block the read
            now_ts = int(time.time())
        bounds = _read_bounds_single(contract)
        for d in tenor_days:
            try:
                up_wad, lo_wad, updated_at = contract.functions.riskPremiums(int(d) * 86400).call()
                stored[int(d)] = (int(up_wad) / WAD, int(lo_wad) / WAD, int(updated_at))
            except Exception as e:  # noqa: BLE001 — per-tenor read failure → bootstrap that tenor
                logger.warning("read_oracle_state: tenor %dd read failed (%s); treating as bootstrap", d, e)
        return stored, now_ts, bounds
    except Exception as e:  # noqa: BLE001 — total failure → fail open (post)
        logger.warning("read_oracle_state failed (%s); gate will fail open (post)", e)
        return {}, int(time.time()), None


def _read_oracle_state_quorum(
    contract_address: str, tenor_days: Sequence[int], net: str, mode: str,
) -> Tuple[dict, int, Optional[Tuple[float, float]]]:
    """Cross-checked gate read via the RPC quorum, fail-open (see
    read_oracle_state). A None sentinel (quorum unverifiable) or an undecodable
    response degrades to empty/partial ``stored`` → bootstrap → post. The two
    absolute bounds ride in the same batch (same pinned anchor); undecodable →
    None → the gate compares raw targets."""
    reader = QuorumReader(f"{net}:oracle-gate", net, poa_for(net), mode, fail_open=True)
    calls = [_config_call(contract_address, _SEL_MIN_RATE_BOUND_WAD),
             _config_call(contract_address, _SEL_MAX_RATE_BOUND_WAD)]
    calls += [_risk_premiums_call(contract_address, int(d) * 86400) for d in tenor_days]
    try:
        responses = reader.run(calls)
    except Exception as e:  # noqa: BLE001 — fail_open shouldn't raise, but never block the gate
        logger.warning("read_oracle_state quorum read errored (%s); gate fails open (post)", e)
        return {}, int(time.time()), None
    if responses is None:  # quorum unverifiable → fail open (post)
        return {}, int(time.time()), None
    bounds: Optional[Tuple[float, float]] = None
    try:
        bounds = (int(abi_decode(["int256"], responses[0])[0]) / WAD,
                  int(abi_decode(["int256"], responses[1])[0]) / WAD)
    except Exception as e:  # noqa: BLE001 — undecodable bounds → the gate compares raw targets
        logger.warning("read_oracle_state: bounds decode failed (%s); gate compares raw targets", e)
    stored: dict = {}
    for d, resp in zip(tenor_days, responses[2:]):
        try:
            up_wad, lo_wad, updated_at = abi_decode(["int256", "int256", "uint256"], resp)
            stored[int(d)] = (int(up_wad) / WAD, int(lo_wad) / WAD, int(updated_at))
        except Exception as e:  # noqa: BLE001 — undecodable → bootstrap that tenor
            logger.warning("read_oracle_state: tenor %dd decode failed (%s); treating as bootstrap", d, e)
    now_ts = int(reader.anchor.timestamp) if reader.anchor else int(time.time())
    return stored, now_ts, bounds


_heartbeat_warned: set = set()
# (oracle, tenor, side, below|above): absolute-bound clamps already paged by this
# process. A side the model prices under the oracle's minimum is an expected,
# standing state until the bound is lowered (the gate above stops it posting on
# its own), so it pages once per process, not on every heartbeat post. The
# per-post change-cap page is left as it was: each of those is an event.
_bound_paged: set = set()


def _warn_if_heartbeat_outlives_the_quote(max_age: int, network: str,
                                          heartbeat_sec: Optional[float] = None,
                                          oracle: str = "") -> None:
    """Page once per process if our posting cadence is slower than the oracle's
    staleness window.

    `config.HEARTBEAT_HOURS` carries the comment "Must stay well under the oracle's
    maxAgeSec (24h)" — and until now nothing checked it. `maxAgeSec` is chosen at
    DEPLOYMENT, per oracle, and no off-chain value mirrors it, so the comment was an
    assumption about a number we had never read.

    The failure it guards is silent in the worst way. If `maxAgeSec` is shorter than
    the heartbeat, a quiet market drifts past it between posts, the oracle reports
    `isValid=false`, and every consumer rejects our quotes — while the lambda logs
    nothing wrong, because from its side nothing IS wrong: there was no drift, so it
    correctly chose not to post.

    Checked here because this is the one place the on-chain value is already read;
    `scripts/preflight.py` makes the same comparison before a deploy, against the
    declared `ORACLE_MAX_AGE_SEC`. This one catches the case the preflight cannot:
    the parameter being changed after deployment.
    """
    from config import HEARTBEAT_HOURS

    # The heartbeat is PER ORACLE (entry `posting.heartbeat_hours`, threaded down
    # from the orchestrator); the deployment global is only the fallback for a
    # caller that has none. Each oracle carries its own maxAgeSec, so the dedup
    # key is (network, oracle) too.
    hb = float(heartbeat_sec) if heartbeat_sec is not None else HEARTBEAT_HOURS * 3600.0
    key = f"{network}:{oracle.lower()}"
    if max_age <= 0 or hb < max_age * 0.5 or key in _heartbeat_warned:
        return
    _heartbeat_warned.add(key)
    msg = (f"posting heartbeat {hb / 3600:g}h vs oracle maxAgeSec "
           f"{max_age / 3600:g}h on {network} ({oracle or 'oracle'}) — quotes can expire "
           f"between posts; lower the entry's posting.heartbeat_hours or raise maxAgeSec")
    logger.error("%s", msg)
    try:
        notify_error(RuntimeError(msg), context="posting cadence vs oracle staleness")
    except Exception:  # noqa: BLE001 — a page must never block a post
        logger.warning("failed to page heartbeat/maxAgeSec mismatch", exc_info=True)


def _clamp_rate_changes(
    w3: Web3,
    contract,
    tenors: Sequence[int],
    up_wad: Sequence[int],
    lo_wad: Sequence[int],
    *,
    network: str,
    heartbeat_sec: Optional[float] = None,
) -> Tuple[List[int], List[int], bool]:
    """Clamp each side's post to a value the oracle's `_validateRateVector`
    will accept — both the absolute bounds *and* the per-post change cap.

    `_validateRateVector` (BaseTimelockedOracle) applies two guards:

      1. `RateExceedsBounds` — *unconditional*: every posted rate must lie in
         `[minRateBoundWad, maxRateBoundWad]`.
      2. `RateChangeTooLarge` — *only while the stored rate is fresh*
         (`updatedAt > 0 && block.timestamp - updatedAt <= maxAgeSec`): the
         move from the stored rate may be at most `maxRateChangeWad`.

    A 6-hourly model that jumps past either guard would otherwise be rejected
    every run and the oracle would eventually go stale (`isValid=false` to
    consumers). Instead we converge: clamp each tenor into the intersection of

      - `[minRateBoundWad, maxRateBoundWad]`                       (always), and
      - `[prev - maxRateChangeWad, prev + maxRateChangeWad]`       (iff fresh),

    per side (up clamps vs stored `upRate`, lo vs stored `loRate`). A large
    move then lands at the bound / over several posts rather than being
    dropped. `delta == maxRateChangeWad` is allowed (the contract uses strict
    `>`), so we may converge fully to the cap edge.

    Clamping is always conservative: time only moves forward between this read
    and the mine, which can only *relax* the freshness check (never tighten
    it), and the contract calls `_resetStoredRates()` on any bounds change, so
    a fresh `prev` is always within the current bounds — the intersection is
    non-empty and a rate we clamp here can never trip the contract.

    `prev` and the config are the safety rail, so a single lying provider that
    fabricates a low `prev` could walk the posted value down one `maxRateChangeWad`
    step per post. In `require`/`warn` mode these reads go through the RPC quorum
    (cross-checked at one pinned block); an unverifiable read FAILS OPEN —
    targets returned unclamped so the contract's own `_validateRateVector`
    arbitrates against the real on-chain `prev` (worst case a bounced post, never
    a poisoned value). `off` mode keeps the legacy single-provider read. Clamp
    runs only on a real post, so the quorum default is `require` (live).

    Failing open is safe for *value* but not for *liveness*: the clamp only ever
    matters when the real move exceeds the cap, and in exactly that case an
    unclamped post reverts `RateChangeTooLarge` and never lands. A single
    lying/unreachable provider can force the mismatch every tick, so during a
    genuine >cap move every post bounces and the quote freezes toward
    `maxAgeSec` — the same suppression the quorum exists to prevent. We cannot
    fix this here (clamping *needs* a trusted `prev`, which is precisely what we
    lack), so we surface it instead: the returned `clamp_degraded` flag lets the
    poster escalate the `RateChangeTooLarge` bounce as suppression rather than a
    routine cadence race.

    Returns (up_wad, lo_wad, clamp_degraded). `clamp_degraded` is True when any
    side was posted without a verified rail — the whole read failed open (`cfg is
    None`) or an individual tenor's `prev` was unreadable.
    """
    up_out = list(up_wad)
    lo_out = list(lo_wad)
    mode = rpc_quorum_mode(live=True)  # only reached on a real (live) post
    if mode == "off":
        cfg = _read_clamp_inputs_single(w3, contract, tenors)
    else:
        cfg = _read_clamp_inputs_quorum(contract.address, tenors, network, mode)
    if cfg is None:  # unreadable / unverifiable → leave unclamped, contract arbitrates
        return up_out, lo_out, True
    max_change, max_age, min_bound, max_bound, now, prevs = cfg
    _warn_if_heartbeat_outlives_the_quote(max_age, network, heartbeat_sec,
                                          oracle=str(getattr(contract, "address", "")))

    clamp_degraded = False
    for i, tenor in enumerate(tenors):
        pv = prevs.get(int(tenor))
        if pv is None:  # per-tenor read failure → leave that tenor unclamped
            clamp_degraded = True
            continue
        prev_up, prev_lo, updated_at = pv

        # The change cap only binds while the stored rate is fresh; the bounds
        # always bind (mirrors the two guards in `_validateRateVector`).
        fresh = updated_at != 0 and now - int(updated_at) <= max_age

        for label, prev, target, out in (
            ("up", int(prev_up), up_out[i], up_out),
            ("lo", int(prev_lo), lo_out[i], lo_out),
        ):
            lo_clamp, hi_clamp = min_bound, max_bound
            if fresh:
                lo_clamp = max(lo_clamp, prev - max_change)
                hi_clamp = min(hi_clamp, prev + max_change)
            clamped = max(lo_clamp, min(target, hi_clamp))
            if clamped != target:
                # Hitting an absolute bound means the model wants a rate the
                # oracle can't represent — louder than ordinary convergence.
                at_bound = target > max_bound or target < min_bound
                (logger.warning if at_bound else logger.info)(
                    "  rate-limit %s tenor=%dd: target=%d clamped=%d "
                    "(prev=%d, cap=±%d, bounds=[%d,%d])%s",
                    label, int(tenor) // 86400, target, clamped, prev, max_change,
                    min_bound, max_bound,
                    " — at oracle bound" if at_bound else " — converging over multiple posts",
                )
                out[i] = clamped
                # A live clamp means either a genuine regime jump past
                # maxRateChangeWad or a bad model input — page a human either
                # way. Best-effort: never let Slack block the post.
                if at_bound:
                    key = (str(getattr(contract, "address", "")).lower(), int(tenor), label,
                           "below" if target < min_bound else "above")
                    if key in _bound_paged:
                        continue
                    _bound_paged.add(key)
                try:
                    notify_rate_clamped(
                        tenor_days=int(tenor) // 86400,
                        side=label,
                        target_wad=target,
                        clamped_wad=clamped,
                        prev_wad=prev,
                        at_bound=at_bound,
                    )
                except Exception as e:  # noqa: BLE001
                    logger.warning("notify_rate_clamped failed: %s", e)

    return up_out, lo_out, clamp_degraded


# Clamp inputs = (max_change, max_age, min_bound, max_bound, now, prevs) where
# `prevs` maps tenor-seconds → (prev_up, prev_lo, updated_at) for the tenors that
# read cleanly. Both readers return None to mean "leave everything unclamped and
# let the contract arbitrate" (config unreadable, or quorum unverifiable).
def _read_clamp_inputs_single(w3: Web3, contract, tenors: Sequence[int]):
    """Legacy single-provider clamp read (RPC_QUORUM_MODE=off)."""
    try:
        max_change = int(contract.functions.maxRateChangeWad().call())
        max_age = int(contract.functions.maxAgeSec().call())
        min_bound = int(contract.functions.minRateBoundWad().call())
        max_bound = int(contract.functions.maxRateBoundWad().call())
        now = int(w3.eth.get_block("latest")["timestamp"])
    except Exception as e:  # noqa: BLE001 — never block the post on a config read
        logger.warning("Could not read rate-limit config (%s); posting targets unclamped", e)
        return None
    prevs: dict = {}
    for tenor in tenors:
        try:
            prev_up, prev_lo, updated_at = contract.functions.riskPremiums(int(tenor)).call()
            prevs[int(tenor)] = (int(prev_up), int(prev_lo), int(updated_at))
        except Exception as e:  # noqa: BLE001 — per-tenor read failure → leave that tenor unclamped
            logger.warning("Could not read stored premium for tenor %ds (%s); leaving unclamped", tenor, e)
    return max_change, max_age, min_bound, max_bound, now, prevs


def _read_clamp_inputs_quorum(oracle: str, tenors: Sequence[int], network: str, mode: str):
    """Cross-checked clamp read via the RPC quorum, fail-open (see
    _clamp_rate_changes). Config getters + per-tenor `riskPremiums` in one batch
    at a single pinned anchor. None (quorum unverifiable / undecodable config) →
    leave everything unclamped."""
    reader = QuorumReader(f"{network}:oracle-clamp", network, poa_for(network), mode, fail_open=True)
    config_calls = [
        _config_call(oracle, _SEL_MAX_RATE_CHANGE_WAD),
        _config_call(oracle, _SEL_MAX_AGE_SEC),
        _config_call(oracle, _SEL_MIN_RATE_BOUND_WAD),
        _config_call(oracle, _SEL_MAX_RATE_BOUND_WAD),
    ]
    prem_calls = [_risk_premiums_call(oracle, int(t)) for t in tenors]
    try:
        responses = reader.run(config_calls + prem_calls)
    except Exception as e:  # noqa: BLE001 — fail_open shouldn't raise; never block the post
        logger.warning("clamp quorum read errored (%s); posting targets unclamped", e)
        return None
    if responses is None:  # quorum unverifiable → unclamped, contract arbitrates
        logger.warning("clamp: quorum unverifiable; posting targets unclamped (contract arbitrates)")
        return None
    try:
        max_change = int(abi_decode(["uint256"], responses[0])[0])
        max_age = int(abi_decode(["uint256"], responses[1])[0])
        min_bound = int(abi_decode(["int256"], responses[2])[0])
        max_bound = int(abi_decode(["int256"], responses[3])[0])
    except Exception as e:  # noqa: BLE001 — undecodable config → leave unclamped
        logger.warning("clamp: undecodable rate-limit config (%s); posting targets unclamped", e)
        return None
    now = int(reader.anchor.timestamp) if reader.anchor else int(time.time())
    prevs: dict = {}
    for tenor, resp in zip(tenors, responses[4:]):
        try:
            prev_up, prev_lo, updated_at = abi_decode(["int256", "int256", "uint256"], resp)
            prevs[int(tenor)] = (int(prev_up), int(prev_lo), int(updated_at))
        except Exception as e:  # noqa: BLE001 — undecodable → leave that tenor unclamped
            logger.warning("clamp: undecodable stored premium tenor %ds (%s); leaving unclamped", tenor, e)
    return max_change, max_age, min_bound, max_bound, now, prevs


def _assemble_signatures(
    signers: Sequence[KmsSigner],
    oracle_address: str,
    chain_id: int,
    deadline: int,
    tenors: Sequence[int],
    up_wad: Sequence[int],
    lo_wad: Sequence[int],
    observed_at: int,
) -> List[bytes]:
    """Sign the digest with each KMS signer and return signatures sorted by signer
    address (ascending), as required by `BaseTimelockedOracle._verifySignatures`.

    `observed_at` is the signer-attested observation time bound into the digest
    (audit L-11); it is also the ordering/replay key — the digest does NOT bind the
    on-chain forecastNonce (H-02).
    """
    sigs = []
    for s in signers:
        sig = s.sign_risk_premium_update(
            oracle_address=oracle_address,
            chain_id=chain_id,
            deadline=deadline,
            tenors=list(tenors),
            up_rates=list(up_wad),
            lo_rates=list(lo_wad),
            observed_at=observed_at,
        )
        sigs.append((s.get_ethereum_address().lower(), sig))
    sigs.sort(key=lambda pair: pair[0])
    return [sig for _, sig in sigs]


class PostResult:
    """Result of a `post_premiums` call.

    Exactly one of `tx_hash`, `error_reason`, or `skipped_reason` is set on a
    real run; for a dry run, `tx_hash == "DRY_RUN_SKIPPED"` and the rest are
    None. Kept
    as a tiny dataclass-ish object instead of a tuple so callers (the
    handler, slack notifier) can pull fields by name without unpacking
    discipline that breaks on signature changes.

    `posted_up_wad`/`posted_lo_wad` are the FINAL WAD vectors handed to the
    contract (post-clamp) — what actually landed on chain, for the run
    archive. None when the attempt died before the vectors were assembled.
    """

    __slots__ = ("tx_hash", "error_reason", "posted_up_wad", "posted_lo_wad",
                 "skipped_reason")

    def __init__(
        self,
        tx_hash: Optional[str] = None,
        error_reason: Optional[str] = None,
        posted_up_wad: Optional[List[int]] = None,
        posted_lo_wad: Optional[List[int]] = None,
        skipped_reason: Optional[str] = None,
    ):
        self.tx_hash = tx_hash
        self.error_reason = error_reason
        self.posted_up_wad = posted_up_wad
        self.posted_lo_wad = posted_lo_wad
        self.skipped_reason = skipped_reason

    @property
    def ok(self) -> bool:
        return self.tx_hash is not None and self.tx_hash != "DRY_RUN_SKIPPED"

    @property
    def skipped(self) -> bool:
        """Benign no-post outcome: the chain already carries a post fresher than
        `minUpdateIntervalSec`, so this tick's vector is superseded, not lost.
        Not a failure — the orchestrator must not raise on it."""
        return self.skipped_reason is not None


def _resolve_update_too_frequent(
    w3: Web3,
    contract,
    decoded: str,
    *,
    observed_at: int,
    broadcast_hashes: List,
    tenors: List[int],
    up_wad: List[int],
    lo_wad: List[int],
) -> PostResult:
    """Turn an `UpdateTooFrequent` bounce into what it actually is.

    The contract gates cadence on `observedAt` vs stored `lastObservedAt`, so
    this revert has exactly two causes, neither of which is a crash:

      1. **Our own post already landed.** The common path: an earlier attempt's
         tx confirmed slower than `wait_for_transaction_receipt`'s timeout, the
         retry re-estimated against the now-updated state, and the contract
         rejected the duplicate. The tick SUCCEEDED — report it that way.
         Detected by a mined status-1 receipt for a hash we broadcast, or —
         when the broadcast hash was lost to a provider failover — by the
         stored `lastObservedAt` equalling the `observed_at` we signed AND the
         stored per-tenor vector equalling the exact WADs we signed.
         `observed_at` alone is NOT proof: it is wall-clock seconds with a
         fixed backdate, so a concurrent re-run can legitimately post a
         DIFFERENT vector in the same second; only timestamp + full-vector
         equality fingerprints our payload.
      2. **A fresher post beat us inside the window** (an AWS re-run of this
         invocation, or a competing poster). Our vector is superseded, not
         lost — the next tick re-evaluates against fresh state. A benign skip.

    Never raises: resolution reads are best-effort, and an unresolvable state
    degrades to the skip outcome — still not a failure, because the revert
    itself proves the chain holds a post younger than `minUpdateIntervalSec`.
    """
    for tx_hash in reversed(broadcast_hashes):
        try:
            receipt = w3.eth.get_transaction_receipt(tx_hash)
        except Exception:  # noqa: BLE001 — unmined/unknown hash; keep looking
            continue
        if receipt is not None and receipt["status"] == 1:
            hex_hash = tx_hash.hex() if not isinstance(tx_hash, str) else tx_hash
            logger.info(
                "Contract reverted with %s but our earlier broadcast %s is mined "
                "and successful — the post landed; reporting success",
                decoded, hex_hash,
            )
            return PostResult(tx_hash=hex_hash, posted_up_wad=up_wad, posted_lo_wad=lo_wad)

    try:
        stored = int(contract.functions.lastObservedAt().call())
        if stored == observed_at:
            # Timestamp equality alone can collide with a concurrent poster in
            # the same second — require the stored vector to be byte-for-byte
            # the WADs we signed before claiming the post as ours.
            vector_matches = True
            for t, up, lo in zip(tenors, up_wad, lo_wad):
                s_up, s_lo, _updated = contract.functions.riskPremiums(t).call()
                if int(s_up) != up or int(s_lo) != lo:
                    vector_matches = False
                    break
            if vector_matches:
                logger.info(
                    "Contract reverted with %s but stored lastObservedAt == our "
                    "signed observed_at (%d) and the stored vector equals our "
                    "signed WADs — our payload landed under an untracked hash; "
                    "reporting success",
                    decoded, observed_at,
                )
                return PostResult(
                    tx_hash="CONFIRMED_VIA_OBSERVED_AT",
                    posted_up_wad=up_wad, posted_lo_wad=lo_wad,
                )
    except Exception as e:  # noqa: BLE001 — best-effort read; skip is still benign
        logger.warning("oracle state read failed while resolving %s: %s", decoded, e)

    reason = (
        f"Contract reverted: {decoded} — a fresher post already holds the "
        "cadence window; superseded, next tick re-evaluates"
    )
    logger.info("%s", reason)
    return PostResult(skipped_reason=reason)


def _handle_decoded_revert(
    decoded: str,
    *,
    network: str,
    contract_address: str,
    clamp_degraded: bool,
) -> PostResult:
    """Terminal handling for a post that reverted with a known custom error.

    The chain's current state rejects this exact payload, so retrying with the
    same `tenors`/rates won't change the answer — log, page where warranted, and
    fail fast so the next scheduled run tries again. Example: `RateChangeTooLarge`
    (a real move past `maxRateChangeWad` was refused — the quote did NOT update and
    is drifting toward staleness). `UpdateTooFrequent` never reaches here — it is
    resolved to success-or-skip by `_resolve_update_too_frequent`.

    A `RateChangeTooLarge` bounce always pages: it is the ground-truth signal that
    the quote is frozen. When `clamp_degraded` is set the vector went out
    UNCLAMPED because the clamp read couldn't be cross-checked this tick, so the
    bounce is the single-provider suppression path (see `_clamp_rate_changes`),
    not a routine cadence race — the page says so. Extracted from `post_premiums`
    so this revert→page wiring is unit-testable without driving the broadcast loop.
    """
    logger.error(
        "Contract reverted with %s — not retrying (the chain's "
        "state will not change in the seconds before the next attempt). "
        "Address: %s",
        decoded, contract_address,
    )
    _page_if_rate_change_too_large(
        decoded, network=network, contract_address=contract_address,
        clamp_degraded=clamp_degraded,
    )
    return PostResult(error_reason=f"Contract reverted: {decoded}")


def _page_if_rate_change_too_large(
    decoded: Optional[str],
    *,
    network: str,
    contract_address: str,
    clamp_degraded: bool,
) -> None:
    """Best-effort suppression/staleness page, shared by the pre-broadcast revert
    path and the mined-but-reverted (`status==0`) path.

    Pages iff the revert is `RateChangeTooLarge` — the ground-truth "the quote is
    frozen and drifting toward staleness" signal. `_decode_revert` returns
    "Name(arg, ...)" (or "Name(<malformed payload>)"), never the bare name, so we
    match on the error NAME, not the whole string. A page must never mask the
    caller's terminal result."""
    if decoded is None or decoded.split("(", 1)[0] != "RateChangeTooLarge":
        return
    try:
        notify_post_rejected(
            network=network,
            contract_address=contract_address,
            revert=decoded,
            clamp_degraded=clamp_degraded,
        )
    except Exception as ne:  # noqa: BLE001 — never let Slack block the return
        logger.warning("notify_post_rejected failed: %s", ne)


def _recover_mined_revert_reason(post_call, sender_address: str, block_number: int) -> Optional[str]:
    """A `status==0` receipt carries no revert reason. Re-simulate the call pinned
    to the block it reverted in and decode the raised revert data.

    Best-effort: pinning the historical block reproduces the contract-level cause
    (e.g. `RateChangeTooLarge`) faithfully in the common case. It can miss when a
    competing post ordered earlier in the SAME block shifts state, or when the
    replay no longer reverts — both yield None, which the caller treats as "reason
    unrecoverable" (logged, not paged, since we can't confirm suppression). Returns
    the decoded "Name(args)" string or None."""
    try:
        post_call.call({"from": sender_address}, block_identifier=block_number)
    except Exception as e:  # noqa: BLE001 — the revert we want to decode
        return _decode_revert(e)
    return None  # replay didn't revert — original reason unrecoverable


class FeeCapExceeded(RuntimeError):
    """A replacement would bid above MAX_FEE_BASE_MULT × baseFee; abort rather than
    chase a congested mempool — the next tick supersedes this post anyway."""


def _fee_fields(w3, net: str, *, prev: Optional[dict] = None) -> dict:
    """Gas-price fields for a new tx on `net`, or for a REPLACEMENT of `prev`.

    EIP-1559 (every configured chain): tip = max(eth_maxPriorityFeePerGas,
    config floor), maxFee = 2 × pending baseFee + tip — enough headroom for the
    base fee to double before inclusion, and the sender only ever pays the
    actual base fee plus the tip. Legacy (`legacy_gas: true` in config.json):
    gasPrice × 1.1 as before. A replacement bumps every field ≥ FEE_BUMP over
    what `prev` bid, which is what nodes require to swap a pending tx.
    """
    if legacy_gas_for(net):
        gp = int(w3.eth.gas_price * 1.1)
        if prev and prev.get("gasPrice"):
            gp = max(gp, int(prev["gasPrice"] * FEE_BUMP) + 1)
        return {"gasPrice": gp}
    try:
        base = int(w3.eth.get_block("pending")["baseFeePerGas"])
    except Exception:  # noqa: BLE001 — some providers refuse "pending"
        base = int(w3.eth.get_block("latest")["baseFeePerGas"])
    floor = min_priority_fee_wei_for(net)
    try:
        tip = int(w3.eth.max_priority_fee)
    except Exception:  # noqa: BLE001 — eth_maxPriorityFeePerGas unsupported
        tip = floor
    tip = max(tip, floor)
    max_fee = 2 * base + tip
    if prev and prev.get("maxFeePerGas"):
        tip = max(tip, int(prev["maxPriorityFeePerGas"] * FEE_BUMP) + 1)
        max_fee = max(2 * base + tip, int(prev["maxFeePerGas"] * FEE_BUMP) + 1)
    cap = MAX_FEE_BASE_MULT * base + tip
    if max_fee > cap:
        raise FeeCapExceeded(
            f"replacement maxFeePerGas {max_fee} exceeds cap {cap} "
            f"({MAX_FEE_BASE_MULT}× baseFee {base} + tip {tip})"
        )
    return {"type": 2, "maxFeePerGas": max_fee, "maxPriorityFeePerGas": tip}


def _classify_send_error(exc: Exception) -> Optional[str]:
    """Which nonce/fee race a send failure is, or None for anything else."""
    m = str(exc).lower()
    if "nonce too low" in m or "nonce is too low" in m:
        return "nonce_low"
    if "underpriced" in m:
        return "underpriced"
    if "already known" in m or "known transaction" in m or "alreadyknown" in m:
        return "known"
    return None


def _receipt_or_none(w3, tx_hash):
    try:
        return w3.eth.get_transaction_receipt(tx_hash)
    except Exception:  # noqa: BLE001 — TransactionNotFound or a flaky provider
        return None


def _pending_nonce(w3, sender_address: str) -> int:
    latest = w3.eth.get_transaction_count(sender_address, "latest")
    pending = w3.eth.get_transaction_count(sender_address, "pending")
    if pending > latest:
        logger.warning(
            "  %d tx(s) from %s pending ahead of us (latest nonce %d, pending %d) — "
            "queuing behind; a stalled one is replaced on receipt timeout",
            pending - latest, sender_address, latest, pending,
        )
    return max(pending, latest)


class _MinedLate(Exception):
    """Internal control flow: a receipt is in hand (from the wait, or found after a
    nonce race) — route it through the one receipt-handling block."""

    def __init__(self, receipt, tx_hash):
        super().__init__("mined")
        self.receipt, self.tx_hash = receipt, tx_hash


def post_premiums(
    contract_address: str,
    tenors: Sequence[int],
    up_premiums_apy: Sequence[float],
    lo_premiums_apy: Sequence[float],
    dry_run: bool = False,
    *,
    network: Optional[str] = None,
    chain_id: Optional[int] = None,
    heartbeat_sec: Optional[float] = None,
) -> PostResult:
    """Post dual-sided risk premiums to RiskRateOracle.

    Args:
        contract_address: RiskRateOracle address on the destination chain.
        tenors: Tenor durations in seconds.
        up_premiums_apy: Upper premium per tenor (decimal APY) — BUY_FIXED side.
        lo_premiums_apy: Lower premium per tenor (decimal APY) — BUY_FLOATING side.
        dry_run: If True, log the WAD-scaled values and skip the tx.

    Returns:
        PostResult with `tx_hash` set on success ("DRY_RUN_SKIPPED" for dry
        runs) or `error_reason` set on failure. Failure reasons are
        formatted for human consumption (e.g. decoded contract reverts
        like `UpdateTooFrequent(1778192551, 14400)`) so the lambda
        handler can forward them straight to Slack.
    """
    if not contract_address:
        msg = "No oracle contract address provided"
        logger.error(msg)
        return PostResult(error_reason=msg)

    if len(tenors) != len(up_premiums_apy) or len(tenors) != len(lo_premiums_apy):
        msg = (
            f"array length mismatch: tenors={len(tenors)} "
            f"up={len(up_premiums_apy)} lo={len(lo_premiums_apy)}"
        )
        logger.error(msg)
        return PostResult(error_reason=msg)

    up_wad: List[int] = [apy_float_to_wad(x) for x in up_premiums_apy]
    lo_wad: List[int] = [apy_float_to_wad(x) for x in lo_premiums_apy]
    tenor_list: List[int] = [int(t) for t in tenors]

    if dry_run:
        logger.info("Dry run — skipping on-chain post")
        for t, u, lo in zip(tenor_list, up_wad, lo_wad):
            logger.info("  %dd  up=%d  lo=%d  (WAD)", t // 86400, u, lo)
        return PostResult(tx_hash="DRY_RUN_SKIPPED", posted_up_wad=up_wad, posted_lo_wad=lo_wad)

    # Day-1: 1-of-1. To scale up to N-of-M, replace this list with one
    # KmsSigner per authorized key — `_assemble_signatures` already handles
    # ordering by recovered signer address.
    net = network or NETWORK
    cid = chain_id if chain_id is not None else chain_id_for(net)

    signers: List[KmsSigner] = [_get_signer()]
    sender_address = signers[0].get_ethereum_address()

    w3 = make_web3_with_fallback(net, poa=poa_for(net))

    contract = w3.eth.contract(
        address=Web3.to_checksum_address(contract_address),
        abi=_risk_premiums_abi(),
    )
    logger.info("Posting risk premiums with the observed-at EIP-712 schema")

    # Sanity: bail loudly if the on-chain signer threshold can't be met
    # before we burn gas on a tx that will revert with InsufficientSignatures.
    try:
        required = int(contract.functions.requiredSignatures().call())
        if required > len(signers):
            msg = (
                f"Configured {len(signers)} KMS signer(s) but contract requires "
                f"{required}. Add more KMS keys before posting."
            )
            logger.error(msg)
            return PostResult(error_reason=msg)
    except Exception as e:
        logger.warning("Could not pre-check requiredSignatures (%s); attempting post anyway", e)

    # Converge instead of stalling: clamp each side to within the oracle's
    # `maxRateChangeWad` of its last fresh on-chain rate so a model jump past
    # the cap lands over several posts rather than reverting `RateChangeTooLarge`
    # every run (which would let the oracle go stale → isValid=false). Done once
    # before the retry loop so all retries re-sign the same clamped vector.
    up_wad, lo_wad, clamp_degraded = _clamp_rate_changes(
        w3, contract, tenor_list, up_wad, lo_wad, network=net, heartbeat_sec=heartbeat_sec,
    )

    # `observed_at` binds the signature to when the premiums were observed (audit
    # L-11). Captured once, before the retry loop: every retry re-signs the *same*
    # premiums, so the attested observation time must not drift forward per attempt
    # — that would re-launder stale data, the exact thing L-11 prevents. Backdated
    # by `OBSERVED_AT_BACKDATE_SEC` so host/sequencer clock skew can't trip the
    # contract's `ObservedAtInFuture` check.
    observed_at = int(time.time()) - OBSERVED_AT_BACKDATE_SEC

    last_error: Optional[str] = None
    # Every hash we broadcast this invocation. A later attempt's
    # `UpdateTooFrequent` bounce checks these first: the usual cause is our own
    # earlier tx confirming just past the receipt timeout — success, not failure.
    broadcast_hashes: List = []
    attempt = 0             # broadcasts (full attempts) so far
    cheap_retries = 0       # nonce-race re-reads (never broadcast)
    replacements = 0        # fee bumps at a held nonce
    inflight: Optional[dict] = None          # {"nonce","hash","fees","gas"} of our last broadcast
    plan_nonce: Optional[int] = None         # None → read pending
    plan_fees: Optional[dict] = None         # None → market fees
    plan_gas: Optional[int] = None           # None → estimate
    while True:
        if attempt >= MAX_RETRIES:
            msg = f"All {MAX_RETRIES} attempts failed: {last_error}"
            logger.error("%s for %s", msg, contract_address)
            return PostResult(error_reason=msg)
        # Size this attempt's receipt wait to the remaining Lambda budget; abort
        # cleanly (a paged, handled failure) rather than let the runtime kill
        # the process mid-wait with nothing but an `Errors >= 1` alarm.
        budget = watchdog.remaining_sec()
        receipt_wait = _receipt_budget(budget)
        if receipt_wait is None:
            msg = (
                f"aborting before attempt {attempt + 1}: ~{budget:.0f}s of Lambda budget left "
                f"(a useful attempt needs ≥{MIN_RECEIPT_WAIT_SEC + BUDGET_MARGIN_SEC}s)"
            )
            if last_error:
                msg += f"; last attempt: {last_error}"
            if broadcast_hashes:
                msg += (
                    f"; broadcast tx {broadcast_hashes[-1].hex()} may still mine — "
                    "the next tick resolves it"
                )
            logger.error("  %s", msg)
            return PostResult(error_reason=msg)
        broadcast = False
        try:
            tx_nonce = plan_nonce if plan_nonce is not None else _pending_nonce(w3, sender_address)
            fees = plan_fees if plan_fees is not None else _fee_fields(w3, net)

            # H-02: the forecast digest no longer binds the on-chain forecastNonce,
            # so we do not read it here. Ordering/replay is enforced by observed_at.
            deadline = int(time.time()) + DEADLINE_BUFFER_SEC

            signatures = _assemble_signatures(
                signers=signers,
                oracle_address=Web3.to_checksum_address(contract_address),
                chain_id=cid,
                deadline=deadline,
                tenors=tenor_list,
                up_wad=up_wad,
                lo_wad=lo_wad,
                observed_at=observed_at,
            )

            post_call = contract.functions.postRiskPremiums(
                tenor_list, up_wad, lo_wad, observed_at, deadline, signatures,
            )

            # build_transaction estimates gas once (no separate estimate_gas call);
            # a replacement reuses the previous estimate so the swap is byte-for-
            # byte the same call with only nonce/fees changed.
            tx = post_call.build_transaction({
                "from": sender_address,
                "nonce": tx_nonce,
                "chainId": cid,
                **fees,
            })
            tx["gas"] = plan_gas if plan_gas is not None else int(tx["gas"] * 1.2)  # 20% buffer

            logger.info(
                "  Attempt %d: tx_nonce=%d, observed_at=%d, deadline=%d, gas=%d, fees=%s",
                attempt + 1, tx_nonce, observed_at, deadline, tx["gas"],
                {k: v for k, v in fees.items() if k != "type"},
            )

            signed_tx_bytes = signers[0].sign_transaction(tx, cid)
            try:
                tx_hash = w3.eth.send_raw_transaction(signed_tx_bytes)
            except Exception as send_err:
                kind = _classify_send_error(send_err)
                if kind is None:
                    raise
                if kind == "known":
                    # Our exact bytes are already in the mempool (a re-send after a
                    # dropped response). Wait on them; do not send again.
                    tx_hash = Web3.keccak(signed_tx_bytes)
                    logger.info("  tx already known to the node: %s — waiting on it", tx_hash.hex())
                else:
                    if kind == "nonce_low" and inflight is not None:
                        rcpt = _receipt_or_none(w3, inflight["hash"])
                        if rcpt is not None:
                            # It was OUR earlier broadcast that consumed the nonce.
                            receipt, tx_hash = rcpt, inflight["hash"]
                            broadcast = True
                            attempt += 1
                            inflight = None
                            plan_nonce = plan_fees = plan_gas = None
                            raise _MinedLate(receipt, tx_hash)
                    cheap_retries += 1
                    if cheap_retries > NONCE_RETRY_MAX:
                        raise RuntimeError(
                            f"nonce race not resolved after {NONCE_RETRY_MAX} re-reads: {send_err}"
                        ) from send_err
                    if kind == "nonce_low":
                        # Someone else (another invocation) took this nonce: start
                        # over from the node's view of pending.
                        logger.warning("  nonce %d taken by another tx — re-reading pending (%s)", tx_nonce, send_err)
                        inflight = None
                        plan_nonce = plan_fees = plan_gas = None
                    else:
                        # underpriced: a tx at this nonce is pending with fees ≥ ours.
                        # Outbid it at the SAME nonce so ours supersedes.
                        logger.warning("  nonce %d underpriced — bumping fees (%s)", tx_nonce, send_err)
                        plan_nonce = tx_nonce
                        plan_fees = _fee_fields(w3, net, prev=fees)
                        plan_gas = tx["gas"]
                    time.sleep(random.uniform(*NONCE_JITTER_SEC))
                    continue

            broadcast = True
            attempt += 1
            inflight = {"nonce": tx_nonce, "hash": tx_hash, "fees": fees, "gas": tx["gas"]}
            if tx_hash not in broadcast_hashes:
                broadcast_hashes.append(tx_hash)
            plan_nonce = plan_fees = plan_gas = None
            try:
                receipt = w3.eth.wait_for_transaction_receipt(tx_hash, timeout=receipt_wait)
            except TimeExhausted:
                latest = w3.eth.get_transaction_count(sender_address, "latest")
                if latest > tx_nonce:
                    rcpt = _receipt_or_none(w3, tx_hash)
                    if rcpt is not None:
                        receipt = rcpt                          # mined late — ours
                    else:
                        # The nonce was consumed by a tx that is not ours: another
                        # sender on this key raced us. Start over at pending.
                        last_error = (
                            f"nonce {tx_nonce} consumed by another tx while waiting "
                            f"for {tx_hash.hex()} — re-reading pending"
                        )
                        logger.warning("  %s", last_error)
                        inflight = None
                        continue
                else:
                    # Still pending (or dropped): REPLACE at the queue head with a
                    # fee bump instead of queuing another tx behind a stuck one.
                    replacements += 1
                    if replacements > REPLACE_MAX:
                        last_error = (
                            f"no receipt for {tx_hash.hex()} after {REPLACE_MAX} fee bumps "
                            f"(nonce {tx_nonce})"
                        )
                        logger.error("  %s", last_error)
                        continue
                    plan_nonce = latest
                    plan_fees = _fee_fields(w3, net, prev=fees) if latest == tx_nonce else None
                    plan_gas = tx["gas"]
                    last_error = (
                        f"no receipt for {tx_hash.hex()} within {receipt_wait}s — "
                        f"replacing at nonce {latest} with a {int((FEE_BUMP - 1) * 100)}% fee bump"
                    )
                    logger.warning("  %s", last_error)
                    continue
            raise _MinedLate(receipt, tx_hash)   # unify the receipt path below

        except _MinedLate as done:
            receipt, tx_hash = done.receipt, done.tx_hash
            if receipt["status"] == 1:
                logger.info(
                    "  Transaction confirmed: %s, gas used: %d",
                    tx_hash.hex(), receipt["gasUsed"],
                )
                return PostResult(tx_hash=tx_hash.hex(), posted_up_wad=up_wad, posted_lo_wad=lo_wad)
            # Mined but reverted: gas estimation passed, then a state race before
            # the mine (a competing post moved `prev`/`updatedAt`/nonce) flipped it.
            # The quote did NOT land — recover the on-chain reason and route it
            # through the same suppression page as the pre-broadcast path, so a
            # mine-time `RateChangeTooLarge` isn't silently swallowed.
            reason = _recover_mined_revert_reason(
                post_call, sender_address, receipt["blockNumber"],
            )
            if reason is not None and reason.split("(", 1)[0] == "UpdateTooFrequent":
                # Same cadence race, lost by one block instead of pre-broadcast:
                # a post (possibly our own earlier attempt) mined first inside
                # the window. Resolve to success-or-skip, never a crash.
                return _resolve_update_too_frequent(
                    w3, contract, reason,
                    observed_at=observed_at,
                    broadcast_hashes=[h for h in broadcast_hashes if h != tx_hash],
                    tenors=tenor_list, up_wad=up_wad, lo_wad=lo_wad,
                )
            msg = f"Transaction reverted on chain: {tx_hash.hex()}"
            if reason is not None:
                msg += f" ({reason})"
            logger.error("  %s", msg)
            _page_if_rate_change_too_large(
                reason, network=net, contract_address=contract_address,
                clamp_degraded=clamp_degraded,
            )
            return PostResult(error_reason=msg, posted_up_wad=up_wad, posted_lo_wad=lo_wad)

        except FeeCapExceeded as e:
            msg = f"{e}; pending tx {broadcast_hashes[-1].hex() if broadcast_hashes else '(none)'} left for the next tick"
            logger.error("  %s", msg)
            return PostResult(error_reason=msg)

        except Exception as e:
            decoded = _decode_revert(e)
            if decoded is not None and decoded.split("(", 1)[0] == "UpdateTooFrequent":
                return _resolve_update_too_frequent(
                    w3, contract, decoded,
                    observed_at=observed_at,
                    broadcast_hashes=broadcast_hashes,
                    tenors=tenor_list, up_wad=up_wad, lo_wad=lo_wad,
                )
            if decoded is not None:
                return _handle_decoded_revert(
                    decoded,
                    network=net,
                    contract_address=contract_address,
                    clamp_degraded=clamp_degraded,
                )

            if not broadcast:
                attempt += 1                 # a failure before send still spends an attempt
            last_error = f"{type(e).__name__}: {e}"
            logger.warning("  Attempt %d failed: %s", attempt, e)
            if attempt >= MAX_RETRIES:
                continue                     # loop head reports "All N attempts failed"

        wait_time = BACKOFF_BASE ** attempt
        logger.info("  Retrying in %ds...", wait_time)
        time.sleep(wait_time)
