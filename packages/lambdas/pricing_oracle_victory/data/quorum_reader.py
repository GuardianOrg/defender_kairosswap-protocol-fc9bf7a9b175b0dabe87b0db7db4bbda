"""Stateful quorum executor shared by the protocol adapters.

`data/quorum.py` is the pure primitive: given a batch of calls it probes the
trusted providers, pins an anchor, and returns validated bytes or an error
code — it deliberately holds no state and takes no policy position. This is the
thin stateful wrapper the adapters actually drive: it holds the provider pool
and pinned anchor across the call batches of one tick (so IRM, utilization, and
baseRate all read one coherent block) and applies the RPC_QUORUM_MODE policy
the primitive stays out of.

Promoted out of the Aave adapter once Morpho became a second consumer — a
`fetch_live_state` on any protocol wants exactly this behavior, so there is one
implementation, not one per adapter.

    require: any quorum error fails the tick closed (raised exception →
             skipped tick + Slack page via the orchestrator).
    warn:    a missing second independent provider degrades to quorum_number=1
             with a Slack warning — for fail-closed callers only; fail-open
             callers take their safe default in every mode (an unverifiable
             1-of-1 answer is never better than a declared safe default).
             Everything else still fails closed (a mismatch between two live
             providers is never tolerable).

`fail_open` inverts the terminal direction for the POSTING path (see
output/poster.py). On a pricing read the safe response to "can't verify" is to
skip — posting from unverified pricing is the thing to prevent — so the pricing
callers keep the default `fail_open=False` and a quorum error raises. On a
posting-path read the safe response inverts: the gate read that decides *whether*
to post must fail toward posting (skipping is a silent-suppression attack), and
the clamp read must fail toward posting the raw target unclamped (the contract's
own clamp is the real backstop). Those callers pass `fail_open=True`; a terminal
quorum failure then pages and returns `None` instead of raising, and the caller
substitutes its safe default. The value quorum adds on the post side is not
fail-closed behavior — it is that a single lying provider can no longer produce
a trusted-looking answer: its lie collapses into a two-provider mismatch, which
routes to the safe default.
"""

from __future__ import annotations

import logging

from config import confirmations_for
from data.quorum import (
    ERR_INSUFFICIENT_PROVIDERS,
    ERR_SAME_BACKEND,
    fetch_quorum_response_rpc,
    raise_quorum_error,
)
from monitoring.slack import notify_quorum_degraded, notify_quorum_outlier

logger = logging.getLogger(__name__)


class QuorumReader:
    """Executor over data.quorum.fetch_quorum_response_rpc that holds the
    provider pool and pinned anchor across call batches — every read of a tick
    comes from one coherent block — and applies the RPC_QUORUM_MODE policy the
    generic primitive deliberately stays out of (see module docstring)."""

    def __init__(self, name: str, network: str, poa: bool, mode: str,
                 *, fail_open: bool = False):
        self._name = name
        self._network = network
        self._poa = poa
        self._mode = mode
        self._fail_open = fail_open
        self._quorum_number = 2
        self._providers = None
        self._outliers_paged: set = set()  # providers already paged as outvoted
        self.anchor = None
        self.label = ""            # "2-of-3" | "single: <why>" once established
        self.degraded = False      # True once a fail-open sentinel was returned

    def run(self, calls):
        """Execute `calls` at the pinned anchor and return the response bytes.

        On a terminal quorum failure: raise (fail-closed, the default) so the
        orchestrator skips the tick + pages; or, when `fail_open=True`, page and
        return None so the caller falls back to its safe default. `None` is only
        ever returned in fail-open mode — fail-closed callers always get bytes
        or an exception.
        """
        res = fetch_quorum_response_rpc(
            calls, self._quorum_number,
            network=self._network, poa=self._poa,
            confirmations=confirmations_for(self._network),
            providers=self._providers, anchor=self.anchor,
        )
        if not res.ok and res.error_code in (ERR_INSUFFICIENT_PROVIDERS, ERR_SAME_BACKEND):
            reason = res.error_detail.get("reason", res.error_code)
            # Caller type outranks mode. A fail-open caller has declared a safe
            # default, and an unverifiable 1-of-1 answer is never better than
            # that default — so the sentinel wins in EVERY mode, warn included.
            # Otherwise a lone (possibly lying) provider could steer the
            # gate/clamp decision, the exact thing quorum on the posting path
            # exists to prevent. warn's 1-of-1 tolerance below is the trade-off
            # for callers with NO alternative (pricing reads), only.
            if self._fail_open:
                return self._fail_open_sentinel(reason)
            if self._mode != "warn":
                # Only one independent provider reachable — nothing to
                # cross-check against, so we cannot trust a single answer.
                raise RuntimeError(
                    f"{self._name}: RPC quorum unavailable — {reason}. "
                    "Failing closed (RPC_QUORUM_MODE=require); set RPC_QUORUM_MODE=warn "
                    "to tolerate degraded single-provider reads."
                )
            logger.warning(
                "[%s] quorum degraded to single provider: %s", self._name, reason,
            )
            notify_quorum_degraded(self._network, reason)
            self._quorum_number = 1
            self.label = f"single: {reason}"
            res = fetch_quorum_response_rpc(
                calls, 1,
                network=self._network, poa=self._poa,
                confirmations=confirmations_for(self._network),
                providers=res.providers, anchor=self.anchor,
            )
        if not res.ok:
            # A live-provider mismatch / stale anchor / call failure — the exact
            # "one node is lying" case. Fail-closed raises; fail-open substitutes
            # the safe default rather than trusting either divergent answer.
            if self._fail_open:
                reason = (res.error_detail.get("message")
                          or res.error_detail.get("reason") or res.error_code)
                return self._fail_open_sentinel(reason)
            raise_quorum_error(res)
        self._providers, self.anchor = res.providers, res.anchor
        quorum_label = f"{res.quorum_achieved}-of-{len(res.providers.providers)}"
        if not self.label:
            self.label = quorum_label
        # A majority carried the read but a provider was down, lagging, or
        # outvoted — page it once per provider per READER, not per batch (a
        # reader runs several batches and the same outlier reappears in each).
        # The dedup set is per instance: the adapter read and each poster read
        # page independently, so a tick may page a few times, never per batch.
        for url, stage, err in res.outliers:
            if url in self._outliers_paged:
                continue
            self._outliers_paged.add(url)
            logger.warning("[%s] quorum outlier %s [%s]: %s",
                           self._name, url, stage, err)
            notify_quorum_outlier(self._network, quorum_label, url, stage, err)
        return res.responses

    def _fail_open_sentinel(self, reason):
        """Page and return None: the posting-path caller substitutes its safe
        default (bootstrap → post, or leave targets unclamped). Never raises —
        a page must not block the safe default."""
        self.degraded = True
        logger.warning(
            "[%s] quorum unverifiable (%s) — failing OPEN to the caller's safe default",
            self._name, reason,
        )
        try:
            notify_quorum_degraded(self._network, f"post-path, failing open: {reason}")
        except Exception:  # noqa: BLE001 — a page must never block the safe default
            logger.warning("[%s] notify_quorum_degraded failed while degrading",
                           self._name, exc_info=True)
        return None
