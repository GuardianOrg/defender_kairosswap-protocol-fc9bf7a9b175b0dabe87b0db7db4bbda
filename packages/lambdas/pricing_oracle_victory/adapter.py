"""
ProtocolAdapter — the per-market seam for the multi-market risk-premium lambda.

Everything market-specific lives behind this interface; everything generic
(precheck → read → gate → sign → post → notify) lives in `orchestrator.run`.
The shared on-chain shell (poster/signer/posting-policy/rpc/slack) and the
destination RiskRateOracle contract are protocol-agnostic, so adding a market
is: implement `fetch_live_state` + `compute_quotes`, then add one config row.

The stable output contract the poster consumes is `list[Quote]` —
`(tenor_days, up_premium_apy, lo_premium_apy)` in APY fractions, both >= 0.

An adapter instance is configured per market from its config row:
    AaveAdapter(network="mainnet", oracle="0x…", tenors_days=(1,30,90), market_id="0x…USDC")
"""

from __future__ import annotations

import logging
import math
from abc import ABC, abstractmethod
from dataclasses import dataclass, field, replace
from typing import Any, Callable

from data.kairos_book import read_books
from data.kairos_pool import PoolGroup, check_market, read_pool_states
from models.inventory_lean import LeanParams, book_state, capacity, lean_for_tenor
from models.utilization_fee import FeeCurve, FeeDiscountParams, discount_for_pool, fee_depth, pool_utilization
from models.risk_premium import rate_to_cc
from models.settlement_gate import Underlying, charges_by_tenor

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Quote:
    """One tenor's two-sided premium, APY fractions (0.012 = 1.2%).

    `(tenor_days, up_premium_apy, lo_premium_apy)` is what postRiskPremiums
    consumes. `meta` carries market-specific display fields (bucket, x_norm,
    baseRate, …) for logging/Slack only — the poster ignores it.
    """

    tenor_days: int
    up_premium_apy: float
    lo_premium_apy: float
    meta: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Alert:
    """A market-detected condition worth paging on a post tick.

    `key`, when set, is the condition's identity for dedup: the orchestrator then
    pages once per (market, kind, key) instead of once per distinct
    (message, detail). For alerts whose message or detail carry a per-tick number
    — a gap in bp, a threshold that moves with the rate — so the page keeps the
    numbers while a condition that merely persists does not re-page every tick.
    """

    kind: str
    message: str
    detail: dict[str, Any] = field(default_factory=dict)
    key: tuple | None = None


# Adapter-defined opaque payload from fetch_live_state, handed back to
# compute_quotes / detect_anomalies / notify_complete. The orchestrator never
# inspects its shape — it is whatever live state a given market's model needs.
LiveState = Any


class ProtocolAdapter(ABC):
    """One per (protocol × market). Owns ALL market-specific logic: its source
    reads, its model, its premium_table (an implementation detail — never lift it
    into the shell). The orchestrator only calls the methods below.

    Subclasses set `name` and `tenors_days`; `network`/`oracle`/`market_id`
    come from the config row via `__init__`.
    """

    #: Stable display name, e.g. "aave-v3-usdc" / "morpho-cbbtc-usdc".
    name: str = "adapter"

    #: Tenors this market prices/posts, in days. Comes from the config row.
    tenors_days: tuple[int, ...] = ()

    #: Acking-style alerts: alert kind → the attribute holding the acknowledged
    #: baseline that `detect_anomalies` compares the live value against. The
    #: orchestrator treats a delivered page as the acknowledgement: it stores
    #: the paged `detail["live"]` (S3, monitoring/alert_state) and sets it on
    #: that attribute from then on, so the config row's value only seeds the
    #: first comparison. Empty → the adapter has no such alerts.
    BASELINE_KINDS: dict[str, str] = {}

    def __init__(
        self,
        *,
        network: str,
        oracle: str,
        tenors_days: tuple[int, ...] | list[int] | None = None,
        market_id: str = "",
        key: str | None = None,
        side: str = "borrow",
        acknowledged_irm: dict | None = None,
        settlement_gate: dict | None = None,
        inventory_lean: dict | None = None,
        fee_discount: dict | None = None,
    ):
        self.network = network          # chain to read from AND post to
        self.oracle = oracle            # RiskRateOracle address on `network`
        self.market_id = market_id      # Morpho: bytes32 id; Aave: reserve asset addr
        self.side = side                # borrow | supply
        self.acknowledged_irm = acknowledged_irm  # per-market IRM-alert baseline (or None)
        # Validated settlement-surcharge config, or None when this market declares
        # none (the default — see config._settlement_gate). Never a raw config dict:
        # config.py raises at import on an enabled-but-incomplete block, so an
        # adapter holding a non-None value holds a complete one.
        self.settlement_gate = settlement_gate
        # Validated inventory-lean config (config._inventory_lean), or None when the
        # market declares none. Independent of the gate: it names its own pair.
        self.inventory_lean = inventory_lean
        # Validated utilization-fee discount config (config._fee_discount), or
        # None. Rides on the lean: it is sized from the lean's pair read.
        self.fee_discount = fee_discount
        if tenors_days is not None:
            self.tenors_days = tuple(tenors_days)
        if key:                         # the config key names this instance (logs/metrics)
            self.name = key

    # ── Required: the two market-specific halves ──────────────────────

    @abstractmethod
    def fetch_live_state(self, *, will_write: bool | None = None) -> LiveState:
        """Read live source-chain state needed to price this market.

        `will_write` is this tick's write intent (True → the tick will post),
        threaded into `rpc_quorum_mode` so a tick that will write cross-checks
        its reads to the `require` standard even on a deployment whose
        CONTRACT_WRITES_ENABLED is unset (a per-invocation `enable_writes`
        override). None → fall back to the deployment's standing posture.
        """

    @abstractmethod
    def compute_quotes(self, live: LiveState) -> list[Quote]:
        """Pure, deterministic, deps-light. Map live state → one Quote per
        tenor in `tenors_days`. ALL pricing-model churn lives here."""

    # ── Settlement gate (shared; runs only for markets that opted in) ──
    #
    # Both halves live here because neither is protocol-specific: reading Kairos's
    # own pools is the same call batch for every market, and turning a threat into
    # two additive charges is the same arithmetic. What DOES differ per protocol —
    # the manipulable pool's size and how a held utilization becomes a rate — the
    # adapter passes in. See models/settlement_gate.py for why this is additive and
    # deliberately outside the calibrated premium.

    def read_kairos_pools(self, run, now_ts: int) -> dict[str, Any]:
        """`{"fixed"|"floating": PoolGroup}` for this market's manipulation group.

        Read through the SAME executor (and therefore the same pinned anchor) as
        the protocol state it will be compared against, so the pool depths and the
        pool size that sets the manipulation cost describe one block.

        Quoted ids are checked against the market they name — wrong side or wrong
        tenor raises. Group ids are checked for side only: their tenor is whatever
        the chain says, which is the point (they are read for their duration).
        """
        gate = self.settlement_gate
        if gate is None:
            return {}
        out: dict[str, Any] = {}
        for gate_side, by_tenor in gate["kairos_markets"].items():
            quoted_ids = [by_tenor[d] for d in self.tenors_days]
            group_ids = list(gate.get("group_markets", {}).get(gate_side, ()))
            reads = read_pool_states(run, gate["swap_core"],
                                     quoted_ids + group_ids, now_ts,
                                     gate["token_decimals"])
            quoted = {}
            for d in self.tenors_days:
                pool = reads[by_tenor[d]]
                check_market(pool, side=gate_side, tenor_days=d)
                quoted[d] = pool
            group = []
            for mid in group_ids:
                pool = reads[mid]
                check_market(pool, side=gate_side, tenor_days=pool.swap_term_days)
                group.append(pool)
            out[gate_side] = PoolGroup(quoted=quoted, group=tuple(group))
        return out

    def apply_settlement_gate(
        self,
        quotes: list[Quote],
        *,
        pools: dict,
        base_by_tenor: dict,
        base_compounded: bool,
        underlying_supply: float,
        underlying_borrow: float,
        available_liquidity: float,
        rates_for: Callable[[int], Any],
    ) -> list[Quote]:
        """Compose the surcharge onto `quotes` — `up` for a spike, `lo` for a crash.

        No-op (returns `quotes` unchanged) when this market declares no gate, so
        every existing market keeps exactly its current behavior.

        Under `mode: "observe"` the model runs in full and its charges and winning
        attack land in `meta` and the log, but the quote is left byte-identical to
        an ungated one. That is the only way to watch the gate against real pools
        before it moves a price: `enabled: false` returns None upstream and never
        computes, so "off" produces no observation at all.
        """
        gate = self.settlement_gate
        if gate is None:
            return quotes
        # The pair's two oracles, reconstructed from the one quote we read. The
        # BUY_FIXED slot is the compounded one; BUY_FLOATING reads the raw twin
        # under every convention (`Utils.probeOraclesForMarketCreation`). `up` is a
        # charged-basis delta and `lo` is a CC one — always — so each side's quote
        # composes against ITS OWN base. Reconstructing the bid from the bumped base
        # subtracts a CC delta from a compounded quote: ~2bp at 90d on a 4% base,
        # 321bp at 50%. Exactly the bug session 1 found, one layer down.
        charges = self.settlement_charges(
            quotes, pools=pools, base_by_tenor=base_by_tenor,
            base_compounded=base_compounded,
            underlying=Underlying(
                total_supply=underlying_supply,
                total_borrow=underlying_borrow,
                available_liquidity=available_liquidity,
                cost_multiplier=gate["cost_multiplier"],
            ),
            rates_for=rates_for,
        )
        return self.compose_settlement_charges(quotes, charges)

    def settlement_charges(
        self,
        quotes: list[Quote],
        *,
        pools: dict,
        base_by_tenor: dict,
        base_compounded: bool,
        underlying: Underlying,
        rates_for: Callable[[int], Any],
    ) -> dict:
        """The gate's per-tenor charges for ONE manipulable pool, not yet applied.

        Split out of `apply_settlement_gate` so a market whose reference is a
        blend of several pools (the Morpho benchmark) can run the gate once per
        member and sum the charges before composing — each member is its own
        pool with its own cost, and attacks on different members are
        independent, so the exposures add.
        """
        base_cc_by_tenor = {
            d: (rate_to_cc(r, d) if base_compounded else r)
            for d, r in base_by_tenor.items()
        }
        return charges_by_tenor(
            tenors_days=self.tenors_days,
            quotes_by_tenor={
                q.tenor_days: (base_by_tenor[q.tenor_days] + q.up_premium_apy,
                               base_cc_by_tenor[q.tenor_days] - q.lo_premium_apy)
                for q in quotes
            },
            base_charged_by_tenor=base_by_tenor,
            base_cc_by_tenor=base_cc_by_tenor,
            pools_by_side=pools,
            underlying=underlying,
            rates_for=rates_for,
        )

    def compose_settlement_charges(self, quotes: list[Quote], charges: dict) -> list[Quote]:
        """Apply (enforce) or record (observe) `charges` onto `quotes`."""
        gate = self.settlement_gate
        enforce = gate["mode"] == "enforce"
        out = []
        for q in quotes:
            c = charges[q.tenor_days]
            if c["up"] > 0.0 or c["lo"] > 0.0:
                logger.info(
                    "[%s] settlement surcharge %dd: up +%.1fbp lo +%.1fbp%s",
                    self.name, q.tenor_days, c["up"] * 1e4, c["lo"] * 1e4,
                    "" if enforce else "  (OBSERVE — not applied)",
                )
            out.append(replace(
                q,
                up_premium_apy=q.up_premium_apy + (c["up"] if enforce else 0.0),
                lo_premium_apy=q.lo_premium_apy + (c["lo"] if enforce else 0.0),
                # The mode travels WITH the charges: an archived tick that records a
                # surcharge but not whether it was applied cannot be read back.
                meta={**q.meta, "settlement_gate": {**c, "mode": gate["mode"]}},
            ))
        return out

    # ── Inventory lean (shared; runs only for markets that opted in) ──
    #
    # Same shape as the gate: a chain read at the pinned anchor in
    # fetch_live_state, then a pure composition step onto the quotes. The read
    # is each leaned tenor's pair — the two pools' depths (data/kairos_pool.py)
    # and their open books (data/kairos_book.py); the arithmetic is
    # models/inventory_lean.py.

    def read_kairos_lean(self, run, now_ts: int) -> tuple[dict, dict]:
        """`({tenor: {"fixed"|"floating": KairosPool}}, {market_id: KairosBook})`
        for the lean's pairs, both through one executor so depth (capacity) and
        book (state) describe one block. Each market's term for maturity comes
        from its own pool read, so it is what the chain says the term is, and
        every id is checked against the side and tenor it is configured as.

        Raises on a failed read; the caller decides what a tick without the pair
        does (the Aave adapter leans 0 and continues — the lean is inventory
        control, not a defence, so a tick without it posts an un-leaned quote
        rather than nothing).
        """
        lean = self.inventory_lean
        if lean is None:
            return {}, {}
        ids = [lean["kairos_markets"][side][t]
               for t in lean["tenors"] for side in ("fixed", "floating")]
        reads = read_pool_states(run, lean["swap_core"], ids, now_ts, lean["token_decimals"])
        pools: dict = {}
        term_s_by_id = {}
        for t in lean["tenors"]:
            pools[t] = {}
            for side in ("fixed", "floating"):
                pool = reads[lean["kairos_markets"][side][t]]
                check_market(pool, side=side, tenor_days=t)
                pools[t][side] = pool
                term_s_by_id[pool.market_id] = int(round(pool.swap_term_days * 86400))
        books = read_books(run, lean["swap_core"], term_s_by_id, now_ts, lean["token_decimals"])
        return pools, books

    @staticmethod
    def _lean_inputs(t: int, pools: dict, books: dict, base_by_tenor: dict | None):
        """What one tenor's lean needs, or why it cannot run this tick:
        `(skip, fixed_pool, float_pool, fixed_book, float_book, base)`. `skip`
        is None when the lean can run, else "book_not_read" (the pair or its
        books were not read) or "no_base_rate" (no finite base to size capacity
        on). The one place the prerequisites are stated: the fee discount runs
        only where the lean runs, and reads them here too."""
        pair = pools.get(t) or {}
        fixed_pool, float_pool = pair.get("fixed"), pair.get("floating")
        fixed_book = books.get(fixed_pool.market_id) if fixed_pool else None
        float_book = books.get(float_pool.market_id) if float_pool else None
        base = (base_by_tenor or {}).get(t)
        if fixed_book is None or float_book is None:
            return "book_not_read", fixed_pool, float_pool, fixed_book, float_book, base
        if base is None or not math.isfinite(base):
            return "no_base_rate", fixed_pool, float_pool, fixed_book, float_book, base
        return None, fixed_pool, float_pool, fixed_book, float_book, base

    def apply_inventory_lean(
        self,
        quotes: list[Quote],
        *,
        pools: dict,
        books: dict,
        base_by_tenor: dict | None,
        base_compounded: bool = False,
    ) -> list[Quote]:
        """Lean each configured tenor's pair by its book state. `pools` and
        `books` are `read_kairos_lean`'s two results.

        Each pool's capacity is sized on the rate the contract backs THAT market
        on (`SwapCore`: LP collateral uses the market's own base quote): the
        fixed market's on `base_by_tenor` as read, the floating market's on the
        raw CC rate — so a compounded (bumped) base is un-bumped for the floating
        pool, exactly as the settlement gate does.

        No-op (same objects out) for a market with no lean. A leaned tenor whose
        pair was not read this tick (`pools` or `books` lacks it) is left unmoved
        and says so in `meta`.

        The lean is slope × state: bp per 1% of the crowded pool sold, read off
        the book alone. The widths, the gate's charge and the center shifts do
        not enter it. The crowded side has no ceiling; the empty side is clamped
        at zero and the clamp is recorded.

        Under `mode: "observe"` the state and lean are computed and recorded in
        `meta` but the posted sides are left byte-identical.
        """
        lean = self.inventory_lean
        if lean is None:
            return quotes
        enforce = lean["mode"] == "enforce"
        params = LeanParams(**lean["params"])
        out = []
        for q in quotes:
            t = q.tenor_days
            if t not in lean["tenors"]:
                out.append(q)
                continue
            skip, fixed_pool, float_pool, fixed_book, float_book, base = self._lean_inputs(
                t, pools, books, base_by_tenor)
            if skip is not None:
                logger.warning("[%s] inventory lean %dd skipped: %s", self.name, t, skip)
                out.append(replace(q, meta={**q.meta, "inventory_lean": {
                    "mode": lean["mode"], "skipped": skip, "state": 0.0,
                    "slope_bp_per_pct": params.slope_bp_per_pct,
                    "lean": 0.0, "up": 0.0, "lo": 0.0}}))
                continue
            base_float = rate_to_cc(base, t) if base_compounded else base
            cap_fixed = capacity(fixed_pool.seasoned, fixed_pool.leverage_multiplier, base)
            cap_float = capacity(float_pool.seasoned, float_pool.leverage_multiplier, base_float)
            state, crowded = book_state(fixed_book.notional_years, float_book.notional_years,
                                        cap_fixed, cap_float)
            r = lean_for_tenor(state=state, crowded=crowded, params=params)
            up = max(0.0, q.up_premium_apy + r["up"]) if enforce else q.up_premium_apy
            lo = max(0.0, q.lo_premium_apy + r["lo"]) if enforce else q.lo_premium_apy
            if r["lean"] > 0.0:
                logger.info(
                    "[%s] inventory lean %dd: state %+.3f (%s crowded) slope %gbp/1%% "
                    "lean %.1fbp → up %+.1fbp lo %+.1fbp%s",
                    self.name, t, state, crowded, params.slope_bp_per_pct, r["lean"] * 1e4,
                    r["up"] * 1e4, r["lo"] * 1e4,
                    "" if enforce else "  (OBSERVE — not applied)",
                )
            out.append(replace(
                q, up_premium_apy=up, lo_premium_apy=lo,
                meta={**q.meta, "inventory_lean": {
                    **r, "mode": lean["mode"],
                    "notional_years": {"fixed": fixed_book.notional_years,
                                       "floating": float_book.notional_years},
                    "open_count": {"fixed": fixed_book.open_count,
                                   "floating": float_book.open_count},
                    "capacity": {"fixed": cap_fixed, "floating": cap_float},
                    # What the clamp at zero took back, per side (≥ 0).
                    "clamp": {"up": up - (q.up_premium_apy + r["up"]) if enforce else 0.0,
                              "lo": lo - (q.lo_premium_apy + r["lo"]) if enforce else 0.0},
                }},
            ))
        return out

    def apply_fee_discount(
        self,
        quotes: list[Quote],
        *,
        pools: dict,
        books: dict,
        base_by_tenor: dict | None,
    ) -> list[Quote]:
        """Take the contract's utilization fee off each discounted tenor's two
        sides. `pools` and `books` are `read_kairos_lean`'s two results and
        `base_by_tenor` the tick's base rates: the same inputs the lean takes,
        because the discount runs ONLY where the lean runs. The discount
        cancels the contract's size charge on the assumption that the lean
        prices the tilt; a tenor the lean will skip this tick (`_lean_inputs`:
        pair or books not read, no base rate) is left intact and says so, so a
        discounted side can never post without its lean.

        Per side, from its OWN pool — the fixed market's for `up`, the floating
        market's for `lo` — the discount is the fee a `share_of_pool` bite would
        pay at the pool's utilization as the contract prices it (locked over the
        seasoned depth capped at spot) on that market's own fee curve,
        capped at the fee rate at the kink (`models/utilization_fee.py`). Taken
        off the posted side and clamped at zero; the clamp is recorded. Applied
        BEFORE the lean: the lean reads the book, not the width, so it is
        unchanged, and its clamp at zero stays the one the chain sees.

        No-op (same objects out) for a market with no discount. Under `mode:
        "observe"` the fee and discount are recorded and the posted sides are
        byte-identical.
        """
        fd = self.fee_discount
        if fd is None:
            return quotes
        enforce = fd["mode"] == "enforce"
        params = FeeDiscountParams(share_of_pool=fd["share_of_pool"])
        out = []
        for q in quotes:
            t = q.tenor_days
            if t not in fd["tenors"]:
                out.append(q)
                continue
            skip, fixed_pool, float_pool, _, _, _ = self._lean_inputs(t, pools, books, base_by_tenor)
            if skip is not None:
                logger.warning("[%s] fee discount %dd skipped: %s (the lean cannot run)", self.name, t, skip)
                out.append(replace(q, meta={**q.meta, "fee_discount": {
                    "mode": fd["mode"], "skipped": skip,
                    "share_of_pool": params.share_of_pool,
                    "up": {"discount": 0.0, "applied": 0.0},
                    "lo": {"discount": 0.0, "applied": 0.0}}}))
                continue
            sides = {}
            for side, pool in (("up", fixed_pool), ("lo", float_pool)):
                curve = FeeCurve(slope=pool.util_fee_slope, kink=pool.kink_utilization,
                                 max_kink_fee=pool.max_kink_fee)
                # The contract's depth: the seasoned EMA capped at spot
                # (`Utils.accrueUtilAvg`), never the raw projection.
                depth = fee_depth(pool.seasoned, pool.spot)
                r = discount_for_pool(pool_utilization(depth, pool.locked), curve, params)
                sides[side] = {**r, "depth": depth, "locked": pool.locked,
                               "curve": {"slope": curve.slope, "kink": curve.kink,
                                         "max_kink_fee": curve.max_kink_fee}}
            up = max(0.0, q.up_premium_apy - sides["up"]["discount"]) if enforce else q.up_premium_apy
            lo = max(0.0, q.lo_premium_apy - sides["lo"]["discount"]) if enforce else q.lo_premium_apy
            for side, posted, before in (("up", up, q.up_premium_apy), ("lo", lo, q.lo_premium_apy)):
                applied = before - posted            # what came off the side (≥ 0)
                sides[side]["applied"] = applied
                # What the clamp at zero left uncovered (≥ 0; 0 under observe).
                sides[side]["clamp"] = (sides[side]["discount"] - applied) if enforce else 0.0
            logger.info(
                "[%s] fee discount %dd: up u %.3f fee %.1fbp → −%.1fbp, lo u %.3f fee %.1fbp → −%.1fbp%s",
                self.name, t, sides["up"]["u"], sides["up"]["fee"] * 1e4, sides["up"]["discount"] * 1e4,
                sides["lo"]["u"], sides["lo"]["fee"] * 1e4, sides["lo"]["discount"] * 1e4,
                "" if enforce else "  (OBSERVE — not applied)",
            )
            out.append(replace(
                q, up_premium_apy=up, lo_premium_apy=lo,
                meta={**q.meta, "fee_discount": {
                    "mode": fd["mode"], "share_of_pool": params.share_of_pool, **sides}},
            ))
        return out

    # ── Optional hooks (default to no-ops; adapters may override) ─────

    def detect_anomalies(self, live: LiveState, quotes: list[Quote]) -> list[Alert]:
        """Market-specific conditions to page on (IRM drift, flat-extrapolation,
        …). Logged every run; paged only on post ticks. Default: none."""
        return []

    def notify_complete(
        self,
        *,
        quotes: list[Quote],
        elapsed: float,
        tx_hash: str | None,
        dry_run: bool,
        error_reason: str | None,
        live: LiveState,
        trigger: str | None = None,
        prev: dict | None = None,
        reasons: list[str] | None = None,
    ) -> None:
        """Send the per-market completion Slack message. Default: no-op (the
        orchestrator already logs). Adapters override to preserve their rich,
        market-specific message (e.g. Aave's u_incept/u_kink table).

        Called only for NOTABLE posts (config.POST_CARD_MODE). `trigger` is the
        short why-we-posted one-liner (drift/heartbeat/bootstrap); `prev` is the
        pre-post on-chain state `{tenor_days: (up_apy, lo_apy, updated_at)}` so
        the card can show each tenor's move; `reasons` says why this post is
        notable (first post / clamped / anomaly / recovered)."""

    def notify_alerts(self, alerts: list[Alert]) -> bool:
        """Page the detected alerts (post ticks only) and report whether every
        page was actually delivered (e.g. Slack 2xx). The orchestrator persists
        "already paged" state only on True — claiming delivery for a page that
        never landed would mute that condition permanently. Default: no-op that
        delivers nothing, hence False."""
        return False
