"""
AaveAdapter — Aave V3 borrow & supply risk premiums, behind the ProtocolAdapter
seam. The config row's `side` selects the engine (`compute_risk_premiums` vs
`compute_supply_risk_premiums`) and the matching regime block of the shared
pool-level premium table; reads are identical for both sides (the supply engine
additionally consumes `pool_cfg.reserve_factor` and the IRM's base rate).

This is a thin wrapper: it calls the SAME live-read (`data/aave_live`) and
model (`models/risk_premium`) code the original `handler._run_pipeline` used,
just relocated behind `fetch_live_state` / `compute_quotes`. No pricing logic
changes here — the 145 existing tests gate that.

Reads come from the market's OWN network (`self.network`, resolving its Pool
via `AAVE_DEPLOYMENTS`) and posts go to the same chain. `market_id` is the
reserve asset address (required; config.json networks.<net>.assets), so a new
Aave market (weETH / USDT / other chain) is a model in models.registry plus a
schedule entry.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from functools import partial
from pathlib import Path

from adapter import Alert, ProtocolAdapter, Quote
from rpc import make_web3_with_fallback
from config import poa_for, rpc_quorum_mode
from data.quorum import execute_calls
from data.aave_live import (
    AAVE_DEPLOYMENTS,
    AavePoolConfig,
    UIncept,
    acknowledged_pool_config,
    fetch_irm_params,
    find_rate_change_block,
    rate_state_at,
    fetch_pool_config,
    fetch_u_incept,
    read_index_sample,
    read_irm_params,
    read_pool_config,
    read_u_incept,
    realized_cc_from_indices,
)
from data.index_history import Routine, read_rate_signals
from data.strike_error import RingReading, StrikeError, read_ring_twar, read_strike_error
from data.quorum_reader import QuorumReader
from data.tenor_oracle import fetch_base_rates, read_base_rates
from models.risk_premium import (
    ANCHOR_TENOR_DAYS,
    CALIBRATED_TENORS_DAYS,
    TENORS_DAYS,
    borrow_rate,
    cc_to_rate,
    check_min_width,
    compute_risk_premiums,
    compute_supply_risk_premiums,
    load_premium_table,
    rate_to_cc,
    supply_rate,
    twar_implied_util,
    util_from_cc,
)
from models.settlement_gate import RateModel
from models.signal_premium import (
    SignalParams,
    compute_signal_premium,
    load_params,
    strike_error_cap,
)
from monitoring.anomaly import aave_pool_diverged, extrapolated_tenors, irm_diverged
from monitoring.slack import (
    notify_aave_pool_change,
    notify_anomaly,
    notify_error,
    notify_heads_up,
    notify_irm_change,
)
from monitoring.slack import notify_complete as slack_notify_complete

logger = logging.getLogger(__name__)

# models/premium_table_aave_mainnet_usdc.json relative to the lambda root (adapter.py → aave → adapters → root)
_DEFAULT_TABLE_PATH = Path(__file__).resolve().parents[2] / "models" / "premium_table_aave_mainnet_usdc.json"

# u_incept smoothing window — Aave's calibrated value (kept at 12h, behavior-identical).
_U_INCEPT_HOURS = 12

# Length of the baseRate oracle's averaging window. A curve change inside it
# leaves the published quote describing a mix of the old and new curves — see
# models/irm_transition. Matches the Aave IndexBaseRateV1 12h TWAR.
#
# This is the DEFAULT. A market whose baseRate ring averages over a different
# window declares it per tenor (entry `baseWindowHours`), and the utilization
# those tenors are priced off is then implied from a rate averaged over THAT
# window — the premium must describe the same stretch of history as the baseRate
# it is added to. See `AaveAdapter.window_hours`.
_BASE_TWAR_HOURS = 12
# Windows an entry may declare: the ring windows that exist on-chain.
BASE_WINDOW_HOURS_ALLOWED = (12, 24)
# Log when the TWAR-implied state and the sampled mean differ by more than this
# (fraction of utilization). Diagnostic only — the implied value is still used.
_TWAR_UTIL_DIVERGENCE_ALERT = 0.005    # 0.5pp


def _curve_top_cc(irm) -> float:
    """The IRM's rate at full utilization, CC: the most the source index can
    compound at over the hour a strike-error sample looks ahead (data.strike_error)."""
    return float(irm.base_rate) + float(irm.slope1) + float(irm.slope2)


def validate_strike_error_oracles(oracles, tenors_days, *, engine: str) -> dict[int, str]:
    """An entry's `strikeErrorOracles` → {tenor_days: wrapper}, or ValueError. Pure.

    The utilization engine's per-tenor base-rate wrapper: the ring behind it is
    what that tenor's market is struck on. Its reading at the post is subtracted
    from the clean strike-window rate and carried as the `ring` shift, so the
    ring's interpolation lag is cancelled rather than charged
    (models.risk_premium STRIKE ERROR, `AaveAdapter._ring_shifts`). Per tenor
    because one RiskRateOracle serves markets on different rings (mainnet 30d
    on the 12h ring, 60d/90d on the 24h ring); the signal engine's single ring
    stays on `baseRateOracle`.
    """
    oracles = dict(oracles or {})
    for t in oracles:
        if t not in tenors_days:
            raise ValueError(f"strikeErrorOracles[{t}]: {t}d is not one of this entry's tenors")
        if t in ANCHOR_TENOR_DAYS:
            raise ValueError(
                f"strikeErrorOracles[{t}]: {t}d is priced off its {ANCHOR_TENOR_DAYS[t]}d "
                "anchor and charges that tenor's ring — declare it there"
            )
    if oracles and engine == "signal":
        raise ValueError(
            "strikeErrorOracles applies to the utilization engine only — the signal "
            "engine reads its ring through baseRateOracle"
        )
    return oracles


def validate_base_window_hours(windows, tenors_days, *, engine: str,
                               base_rate_oracle) -> dict[int, int]:
    """An entry's `baseWindowHours` → {tenor_days: hours}, or ValueError. Pure."""
    windows = dict(windows or {})
    for t, h in windows.items():
        if h not in BASE_WINDOW_HOURS_ALLOWED:
            raise ValueError(
                f"baseWindowHours[{t}]={h!r} — expected one of {BASE_WINDOW_HOURS_ALLOWED}"
            )
        if t not in tenors_days:
            raise ValueError(f"baseWindowHours[{t}]: {t}d is not one of this entry's tenors")
        if t in ANCHOR_TENOR_DAYS:
            raise ValueError(
                f"baseWindowHours[{t}]: {t}d is priced off its {ANCHOR_TENOR_DAYS[t]}d "
                "anchor and takes that tenor's window — declare it there"
            )
    if windows and engine == "signal":
        raise ValueError("baseWindowHours applies to the utilization engine only")
    if windows and base_rate_oracle:
        # One address serves one ring, so one window. Reading every tenor off
        # it would invert some of them through the wrong window.
        raise ValueError(
            "baseWindowHours cannot be combined with baseRateOracle: a single "
            "base-rate address describes a single window"
        )
    return windows


def validate_center_window_hours(windows, tenors_days, *, engine: str,
                                 window_hours) -> dict[int, int]:
    """An entry's `centerWindowHours` → {tenor_days: hours}, or ValueError. Pure.
    `window_hours(tenor)` is the window the tenor's market strikes on."""
    windows = dict(windows or {})
    for t, h in windows.items():
        if h not in BASE_WINDOW_HOURS_ALLOWED:
            raise ValueError(
                f"centerWindowHours[{t}]={h!r} — expected one of {BASE_WINDOW_HOURS_ALLOWED}"
            )
        if t not in tenors_days:
            raise ValueError(f"centerWindowHours[{t}]: {t}d is not one of this entry's tenors")
        if t in ANCHOR_TENOR_DAYS:
            raise ValueError(
                f"centerWindowHours[{t}]: {t}d is priced off its {ANCHOR_TENOR_DAYS[t]}d "
                "anchor and takes that tenor's center — declare it there"
            )
        if h == window_hours(t):
            raise ValueError(
                f"centerWindowHours[{t}]={h}: {t}d already strikes on the {h}h window, "
                "so there is nothing to shift"
            )
    if windows and engine == "signal":
        raise ValueError("centerWindowHours applies to the utilization engine only")
    return windows


def routine_skipped_message() -> str:
    """The page's text, in one place so it can be reworded without touching the check."""
    return ("Aave USDC whale may have skipped, moved, or sharply cut its nightly "
            "withdraw/re-supply routine.")


@dataclass(frozen=True)
class AaveLiveState:
    """Live Aave V3 inputs needed to price: IRM params + smoothed utilization.

    The provenance fields (defaulted, so model-only constructions in tests
    stay terse) record HOW the read was verified — quorum mode, the pinned
    anchor block/hash, and the raw utilization samples — for the run archive
    and mismatch forensics. Pricing reads `irm`, `u_incept`, and (optionally)
    `base_by_tenor` for exact-CC premium composition.
    """

    irm: object          # IRMParams (u_kink, slope1, slope2, base_rate, irm_address)
    u_incept: float
    quorum: str = "off"                       # "2-of-3" | "single: <why>" | "off"
    anchor_block: int | None = None           # pinned read block (None → live head)
    block_hash: str | None = None             # anchor hash agreed by both providers
    samples: tuple = ()                       # raw (block, debt, available) triples
    index_samples: tuple = ()                 # raw (block, liquidityIndex,
                                              # variableBorrowIndex, lastUpdateTs)
                                              # per sampled block — the base-rate
                                              # oracle's stand-in when it fails
    pool_cfg: AavePoolConfig | None = None    # pool/reserve guard snapshot
    base_by_tenor: dict | None = None         # baseRate(T) per tenor for exact-CC
                                              # premium composition; None → standalone
                                              # approximation (fail-open)
    transition: object | None = None          # IrmTransition when a curve change
                                              # landed inside the baseRate window;
                                              # None on an ordinary tick
    base_compounded: bool = False             # the quote's BASIS, from the oracle's own
                                              # isCompoundedTenorQuote(). True → bumped
                                              # (Cumulative BUY_FIXED slot); False → raw.
                                              # Never assumed: it decides how `up` composes
    kairos_pools: dict = field(default_factory=dict)   # settlement gate: {"fixed"|
                                              # "floating": {tenor: KairosPool}}; {}
                                              # when the market declares no gate
    kairos_lean_pools: dict = field(default_factory=dict)  # inventory lean: {tenor:
                                              # {"fixed"|"floating": KairosPool}}, the
                                              # leaned pairs' depths at the anchor
    kairos_books: dict = field(default_factory=dict)   # inventory lean: {kairos market
                                              # id: KairosBook} for the same pairs;
                                              # both {} when the market declares no
                                              # lean or the read failed (lean 0)
    index_ends: dict = field(default_factory=dict)     # {window_hours: index sample at
                                              # the far end of that window} for every
                                              # declared window other than the default,
                                              # whose far end the hourly walk never reaches
    transitions: dict = field(default_factory=dict)    # {window_hours: IrmTransition | None},
                                              # same windows as `index_ends`; the default
                                              # window's stays in `transition`
    signals: object | None = None             # RateSignals (spot/base/mean CC) for the
                                              # signal engine. None on every util-bucket
                                              # market — the long walk that produces it
                                              # is not run for them
    anchor_timestamp: int | None = None       # unix time of the read block — the
                                              # signal engine's clock for its routine
                                              # window (None → window off, guards on)
    strike_error: object | None = None        # StrikeError (data.strike_error): the
                                              # base-rate ring's strike minus the true
                                              # TWAR over the stretch a post covers.
                                              # Signal engine only; None elsewhere
    ring_readings: dict = field(default_factory=dict)  # utilization engine: {wrapper
                                              # address (lower): RingReading} — each
                                              # distinct ring's own reading at the
                                              # anchor block, for the `ring` shift;
                                              # {} for an entry without the map


class AaveAdapter(ProtocolAdapter):
    name = "aave"  # overridden per-instance by the entry label (e.g. mainnet-aaveUsdcBorrow)
    tenors_days = TENORS_DAYS  # default full set; overridden by the entry
    BASELINE_KINDS = {"irm_change": "acknowledged_irm", "aave_pool_change": "acknowledged_pool"}

    def __init__(self, *, network, oracle, tenors_days=None, market_id="",
                 key=None, side="borrow", table_path=None, acknowledged_irm=None,
                 base_rate_oracle=None, settlement_gate=None,
                 base_window_hours=None, strike_error_oracles=None,
                 center_window_hours=None, min_width=None,
                 engine="util_bucket", leverage=None,
                 signal_params: SignalParams | None = None,
                 signal_params_path=None, routine: Routine | None = None,
                 inventory_lean=None, fee_discount=None):
        super().__init__(network=network, oracle=oracle, tenors_days=tenors_days,
                         market_id=market_id, key=key, side=side,
                         acknowledged_irm=acknowledged_irm,
                         settlement_gate=settlement_gate,
                         inventory_lean=inventory_lean, fee_discount=fee_discount)
        # Which pricing model this market's row selected. Defaults to the
        # calibrated distance-to-kink engine, so every existing row — and every
        # test construction that predates this argument — behaves exactly as before
        # and issues exactly the same reads.
        if engine not in ("util_bucket", "signal"):
            raise ValueError(
                f"unknown engine {engine!r} — expected 'util_bucket' or 'signal'"
            )
        self.engine = engine
        if engine == "signal" and side != "borrow":
            # The signal engine's spike guard anchors on the BORROW curve's kink
            # rate (r0 + r1). The supply map's kink rate is not that, so the guard
            # would be measured against the wrong level.
            raise NotImplementedError(
                f"the signal engine prices the borrow side only, got side={side!r}"
            )
        # Diagnostic only (see models.signal_premium): lets a quote report that it
        # has closed a side. Never an input to pricing.
        self.leverage = leverage
        # The utilization engines' per-side minimum width (entry `minWidthBps`);
        # the signal engine carries its own floor in its parameters and takes
        # none here.
        if engine == "signal" and min_width is not None:
            raise ValueError("minWidthBps applies to the utilization engine only")
        self.min_width = check_min_width(min_width)
        # The signal engine's four parameters, resolved ONCE at build: the entry's
        # `signal` overrides applied to the committed artifact (handler does the
        # merge via params_with_overrides), or the artifact alone for a direct
        # construction. A bad override therefore fails the entry at build, not
        # mid-tick.
        self._signal_params: SignalParams | None = None
        if engine == "signal":
            self._signal_params = (signal_params if signal_params is not None
                                   else load_params(signal_params_path))
        # The market's scheduled flow (models.registry), or None. It places the
        # cut in the calm reference and opens the guards' window; a market with
        # none reads a plain 24h calm level and its guards fire on every spike.
        if routine is not None and engine != "signal":
            raise ValueError(f"{key or 'aave'}: only the signal engine reads a routine")
        self.routine = routine
        # Optional: the market's base-rate oracle (the UpgradableTenorRateOracle
        # wrapper the SwapCore market stores as baseSwapRateOracle — the exact
        # number the posted premium is added to). When set (entry `baseRateOracle`),
        # premiums use exact-CC composition; when unset or the read fails,
        # the model falls back to the standalone approximation (fail-open) — so
        # premium availability never depends on base-oracle health.
        #
        # The signal engine is the exception: it prices the strike error of the
        # ring behind this wrapper (data.strike_error), so the wrapper is required
        # and its read is not fail-open.
        if engine == "signal" and not base_rate_oracle:
            raise ValueError(
                f"{key or 'aave'}: the signal engine prices the base-rate ring's strike "
                "error and needs the market's baseRateOracle"
            )
        self.base_rate_oracle = base_rate_oracle
        # {tenor_days: hours} for tenors whose market strikes on a baseRate window
        # other than the default. Checked here as well as in the handler so a
        # direct construction cannot skip it.
        self.base_window_hours = validate_base_window_hours(
            base_window_hours, self.tenors_days,
            engine=engine, base_rate_oracle=base_rate_oracle,
        )
        # {tenor_days: base-rate wrapper} whose ring's strike error this tenor's
        # premium charges (entry `strikeErrorOracles`). Checked here as well as in
        # the handler so a direct construction cannot skip it.
        self.strike_error_oracles = validate_strike_error_oracles(
            strike_error_oracles, self.tenors_days, engine=engine,
        )
        # {tenor_days: hours} for tenors whose quote is centered on the rate over
        # a window other than the one their market strikes on (entry
        # `centerWindowHours`): the premium carries the difference as a center
        # shift. Checked here as well as in the handler.
        self.center_window_hours = validate_center_window_hours(
            center_window_hours, self.tenors_days,
            engine=engine, window_hours=self.window_hours,
        )
        if side not in ("borrow", "supply"):
            raise NotImplementedError(
                f"AaveAdapter prices side 'borrow' or 'supply', got {side!r}"
            )
        if not market_id:
            raise ValueError("aave market requires marketId (the reserve asset address)")
        if network not in AAVE_DEPLOYMENTS:
            raise ValueError(
                f"no Aave deployment configured for network '{network}' "
                "— add it to data.aave_live.AAVE_DEPLOYMENTS"
            )
        self.asset = market_id                  # reserve asset to read on the Pool
        self._dep = AAVE_DEPLOYMENTS[network]    # network-specific Pool / DataProvider
        # One pool-level table serves both sides; loading by side selects the
        # matching regime block (borrow and supply share the μ cells + hash).
        self._table = load_premium_table(table_path or _DEFAULT_TABLE_PATH, side=side)
        # Per-(network, asset) vetted pool/reserve baseline for the drift watcher
        # (None → not configured → the pool-drift alert is disabled here).
        self.acknowledged_pool = acknowledged_pool_config(network, market_id)
        if self.acknowledged_pool is None:
            logger.warning(
                "[%s] no ACKNOWLEDGED_POOL_CONFIG baseline for (%s, %s) — "
                "pool-config drift watching is DISABLED for this market; "
                "add a vetted row in data.aave_live to enable it",
                self.name, network, market_id,
            )

    # ── baseRate window per tenor ─────────────────────────────────────
    def window_hours(self, tenor_days: int) -> int:
        """Hours of rate history the utilization behind this tenor's premium is
        implied from — the averaging window of the baseRate its market strikes on.

        A prior-priced tenor takes its anchor's window: it is priced off the
        anchor's table cells, so it must be priced off the anchor's utilization too.
        """
        anchor = ANCHOR_TENOR_DAYS.get(tenor_days, tenor_days)
        return self.base_window_hours.get(anchor, _BASE_TWAR_HOURS)

    def strike_error_oracle(self, tenor_days: int) -> str | None:
        """The base-rate wrapper whose ring this tenor's market is struck on, or
        None for a tenor the entry does not shift. A prior-priced tenor takes its
        anchor's, as it takes its anchor's window."""
        anchor = ANCHOR_TENOR_DAYS.get(tenor_days, tenor_days)
        return self.strike_error_oracles.get(anchor)

    def center_hours(self, tenor_days: int) -> int | None:
        """The window whose rate this tenor's quote is centered on, when it is
        not the one the market strikes on; None otherwise. A prior-priced tenor
        takes its anchor's, as it takes its anchor's window."""
        anchor = ANCHOR_TENOR_DAYS.get(tenor_days, tenor_days)
        return self.center_window_hours.get(anchor)

    def pricing_hours(self, tenor_days: int) -> int:
        """The window whose state this tenor's premium is computed at: the
        center window where one is declared, else the window the market
        strikes on. Widths, anchors and the curve-change correction all come
        from this window, so a centered quote is the quote a market striking
        on the center window would get — the shift only carries it onto the
        strike window's base."""
        return self.center_hours(tenor_days) or self.window_hours(tenor_days)

    def _extra_windows(self) -> list[int]:
        """Declared strike windows other than the default, ascending. Empty for
        every entry without `baseWindowHours`, which therefore issues no extra
        read for its state."""
        return sorted({self.window_hours(t) for t in self.tenors_days} - {_BASE_TWAR_HOURS})

    def _windows_to_read(self) -> list[int]:
        """Every window a rate is measured over, ascending: each tenor's strike
        window and each declared center window. The default window is included
        on purpose — the utilization walk samples the anchor and the 11 hours
        before it, so its oldest sample sits one hour short of the window, and
        a rate measured between the walk's ends spans 11h, not 12h. Every
        window therefore takes its own far-end sample. The signal engine prices
        off its own index walk and measures no window here."""
        if self.engine == "signal":
            return []
        out = {self.window_hours(t) for t in self.tenors_days}
        out |= {h for t in self.tenors_days if (h := self.center_hours(t)) is not None}
        return sorted(out)

    def _read_windows(self, run, anchor_block: int) -> tuple[dict, dict]:
        """Far-end index sample for each window a rate is measured over, and the
        curve-change check for each window other than the default.

        The far-end sample is NOT fail-open: it IS the pricing input for these
        tenors, so an unreadable one skips the tick rather than pricing them off
        another window. The curve-change check keeps its own fail-open boundary.
        """
        index_ends, transitions = {}, {}
        for hours in self._windows_to_read():
            far = anchor_block - hours * self._dep["blocks_per_hour"]
            index_ends[hours] = read_index_sample(
                run, self._dep["data_provider"], self.asset, far
            )
            if hours != _BASE_TWAR_HOURS:      # the default window's check is the entry's own
                transitions[hours] = self._detect_transition(run, anchor_block, hours)
        return index_ends, transitions

    # ── read ──────────────────────────────────────────────────────────
    def _fetch_u(self, w3, head_block: int | None = None) -> UIncept:
        return fetch_u_incept(
            w3, self._dep["pool"], self._dep["data_provider"], self.asset,
            hours=_U_INCEPT_HOURS, blocks_per_hour=self._dep["blocks_per_hour"],
            head_block=head_block,
        )

    def fetch_live_state(self, *, will_write: bool | None = None) -> AaveLiveState:
        """Quorum-verified live read (see data/quorum.py).

        require: every eth_call executed on two independent trusted providers
        at one pinned anchor block, responses byte-identical — or raise
        (fail closed: skipped tick + page).
        warn: one provider is tolerated with a Slack warning.
        off:   legacy single-provider fallback ladder at the live head.

        `will_write` (this tick's write intent) selects the default strictness
        so a forced-live tick reads at `require` even where
        CONTRACT_WRITES_ENABLED is unset (see config.rpc_quorum_mode).
        """
        mode = rpc_quorum_mode(live=will_write)
        poa = poa_for(self.network)

        if mode == "off":
            w3 = make_web3_with_fallback(self.network, poa=poa)
            irm = fetch_irm_params(w3, self._dep["pool"], self.asset)
            pool_cfg = fetch_pool_config(
                w3, self._dep["pool"], self._dep["data_provider"], self.asset
            )
            u = self._fetch_u(w3)
            quorum, anchor_block, block_hash = "off", None, None
            transition = self._detect_transition(
                partial(execute_calls, w3), int(w3.eth.block_number)
            )
            # Anchored at the walk's own head so both ends of a longer window come
            # from one consistent view of the chain.
            index_ends, transitions = self._read_windows(
                partial(execute_calls, w3), u.head_block
            )
        else:
            reader = QuorumReader(self.name, self.network, poa, mode)
            irm = read_irm_params(reader.run, self._dep["pool"], self.asset)
            # Pool/reserve guard snapshot at the same pinned anchor as the IRM
            # read (reader.run pins the block on its first batch).
            pool_cfg = read_pool_config(
                reader.run, self._dep["pool"], self._dep["data_provider"], self.asset
            )
            # reader.anchor is pinned by the first batch; the utilization walk
            # is anchored to the same block so the whole tick reads one
            # coherent chain state.
            u = read_u_incept(
                reader.run, self._dep["pool"], self._dep["data_provider"], self.asset,
                anchor_block=reader.anchor.number,
                hours=_U_INCEPT_HOURS,
                blocks_per_hour=self._dep["blocks_per_hour"],
            )
            quorum = reader.label
            anchor_block, block_hash = reader.anchor.number, reader.anchor.block_hash
            transition = self._detect_transition(reader.run, anchor_block)
            index_ends, transitions = self._read_windows(reader.run, anchor_block)
            if quorum and not quorum.startswith("single"):
                logger.info(
                    "[%s] quorum %s OK @ block %d: IRM + %d utilization samples "
                    "byte-identical across the majority",
                    self.name, quorum, anchor_block, len(u.samples),
                )

        if not (0.0 <= u.u_incept <= 1.0):
            raise ValueError(
                f"{self.name}: u_incept {u.u_incept} outside [0,1] — refusing to price"
            )

        # Optional auxiliary read for exact-CC premium composition. It feeds an
        # on-chain post, so — like every other pricing input — it goes through
        # the quorum executor: the same pinned anchor as the IRM/utilization
        # reads (one coherent block) and cross-checked byte-for-byte across
        # providers. A lone provider can be up but lying, and fail-open on
        # *liveness* alone would let it set the posted premium; routing through
        # the quorum closes that. FAIL-OPEN is preserved but widened to cover
        # disagreement too: any failure — unset address, stale oracle, RPC
        # error, or a quorum mismatch/degradation — degrades to
        # base_by_tenor=None and the model's standalone approximation. A sub-bp
        # composition refinement must never block premium posting, so this read
        # is the one input allowed to fall back rather than fail the tick.
        base_by_tenor = None
        base_compounded = False
        if self.base_rate_oracle:
            try:
                if mode == "off":
                    quote = fetch_base_rates(w3, self.base_rate_oracle, self.tenors_days)
                else:
                    quote = read_base_rates(
                        reader.run, self.base_rate_oracle, self.tenors_days
                    )
                base_by_tenor, base_compounded = quote.by_tenor, quote.compounded
            except Exception as e:  # noqa: BLE001 — deliberate fail-open boundary
                logger.warning(
                    "[%s] baseRate oracle read failed (%s) — premiums fall back "
                    "to the standalone APY approximation this tick", self.name, e,
                )

        # Without a single baseRateOracle (an entry with `baseWindowHours`
        # cannot name one: one address is one window) the per-tenor wrappers in
        # `strikeErrorOracles` serve the same purpose, each tenor from the ring
        # its market strikes on. Same fail-open boundary as above: a failed or
        # inconsistent read degrades to the standalone approximation.
        if base_by_tenor is None and self.engine != "signal" and self.strike_error_oracles:
            try:
                run = partial(execute_calls, w3) if mode == "off" else reader.run
                base_by_tenor, base_compounded = self._read_tenor_bases(run)
            except Exception as e:  # noqa: BLE001 — deliberate fail-open boundary
                logger.warning(
                    "[%s] per-tenor baseRate read failed (%s) — premiums fall back "
                    "to the standalone APY approximation this tick", self.name, e,
                )
                base_by_tenor, base_compounded = None, False

        # Settlement gate (opt-in per market). Two consequences of switching it on:
        # the baseRate oracle stops being optional — the gate sizes an attacker's
        # notional in baseRate units, so an absent baseRate is not a sub-bp
        # refinement here but the whole scale factor — and Kairos's own pools are
        # read at the same pinned anchor as the Aave state they are weighed
        # against. Both fail the tick closed rather than quoting ungated.
        # Block time of the read — the signal engine's clock for its nightly
        # routine window. In quorum modes it is the pinned anchor's; in off mode
        # the live head's. Read once here and shared with the settlement gate.
        # Unknown → None: the window stays off and the guards fire as always,
        # which is the safe direction (the gate below still needs a real time).
        anchor_ts = self._anchor_timestamp(w3 if mode == "off" else None,
                                           None if mode == "off" else reader)

        kairos_pools = {}
        if self.settlement_gate is not None:
            if base_by_tenor is None:
                raise RuntimeError(
                    f"{self.name}: settlement gate is enabled but baseRate(T) is "
                    "unavailable — the gate sizes notional off baseRate, so it "
                    "cannot run without it. Failing closed."
                )
            run = partial(execute_calls, w3) if mode == "off" else reader.run
            if anchor_ts is None:
                raise RuntimeError(
                    f"{self.name}: settlement gate is enabled but the read block's "
                    "timestamp is unavailable — the gate ages Kairos pool state "
                    "off it. Failing closed."
                )
            kairos_pools = self.read_kairos_pools(run, anchor_ts)

        # Inventory lean (opt-in, independent of the gate): each leaned tenor's
        # pair — depths and open books — at the same anchor as the Aave state.
        # Fail-OPEN to a lean of zero: the lean is inventory control, not a
        # defence, so a tick that cannot read the pair posts the un-leaned quote
        # (and says so in meta) rather than leaving the last post standing.
        kairos_lean_pools, kairos_books = {}, {}
        if self.inventory_lean is not None:
            try:
                if anchor_ts is None:
                    raise RuntimeError("read block timestamp unavailable")
                run = partial(execute_calls, w3) if mode == "off" else reader.run
                kairos_lean_pools, kairos_books = self.read_kairos_lean(run, anchor_ts)
            except Exception as e:  # noqa: BLE001 — deliberate fail-open boundary
                logger.warning(
                    "[%s] kairos pair read failed (%s) — inventory lean is 0 this tick",
                    self.name, e,
                )
                kairos_lean_pools, kairos_books = {}, {}

        # Long-window index walk — the signal engine's three rates. Gated on the
        # engine so a util-bucket market issues not one extra call. Deliberately
        # NOT fail-open, unlike the baseRate read above: these are the quote
        # itself and the spike guard's reference level, so an unreadable window
        # skips the tick rather than pricing off a substitute.
        signals = None
        strike_error = None
        if self.engine == "signal":
            if self.routine is not None and anchor_ts is None:
                raise RuntimeError(
                    f"{self.name}: the signal engine's calm reference cuts the routine's "
                    "slot by the clock and the read block's timestamp is unavailable — "
                    "refusing to price off a reference placed by guesswork"
                )
            run = partial(execute_calls, w3) if mode == "off" else reader.run
            signal_block = int(w3.eth.block_number) if mode == "off" else anchor_block
            signals = read_rate_signals(
                run,
                self._dep["data_provider"], self.asset,
                anchor_block=signal_block,
                blocks_per_hour=self._dep["blocks_per_hour"],
                side=self.side,
                anchor_ts=anchor_ts,
                routine=self.routine,
            )
            # Part of the quote, like the walk: an unreadable strike error skips
            # the tick rather than posting a bid that ignores it.
            strike_error = read_strike_error(
                run, self.base_rate_oracle,
                anchor_block=signal_block,
                blocks_per_hour=self._dep["blocks_per_hour"],
                max_rate_cc=_curve_top_cc(irm),
            )

        # Utilization engine: the own reading of every ring this entry's tenors
        # are struck on, one read per distinct wrapper, at the same block as the
        # index samples the clean rate is measured from. NOT fail-open, for the
        # same reason as the signal engine's read: it is part of the quote (the
        # `ring` shift), and a tick that cannot measure it leaves the last post
        # standing rather than posting a premium centered on a guess. An entry
        # without the map issues no call here.
        ring_readings = {}
        if self.engine != "signal" and self.strike_error_oracles:
            run = partial(execute_calls, w3) if mode == "off" else reader.run
            read_block = int(w3.eth.block_number) if mode == "off" else anchor_block
            for wrapper in sorted({a.lower() for a in self.strike_error_oracles.values()}):
                rr = read_ring_twar(run, wrapper, block=read_block)
                # The ring's window must be the one this tenor's clean rate is
                # measured over (`baseWindowHours`): a wrapper on another ring
                # would cancel one market's lag against another market's rate.
                for t, a in self.strike_error_oracles.items():
                    if a.lower() == wrapper and rr.window_s != self.window_hours(t) * 3600:
                        raise RuntimeError(
                            f"{self.name}: strikeErrorOracles[{t}] = {a} sits on a "
                            f"{rr.window_s // 3600}h ring but {t}d is priced off a "
                            f"{self.window_hours(t)}h window — the map and "
                            "baseWindowHours disagree. Skipping the tick."
                        )
                ring_readings[wrapper] = rr

        return AaveLiveState(
            irm=irm,
            u_incept=u.u_incept,
            quorum=quorum,
            anchor_block=anchor_block,
            block_hash=block_hash,
            samples=u.samples,
            index_samples=u.index_samples,
            pool_cfg=pool_cfg,
            base_by_tenor=base_by_tenor,
            base_compounded=base_compounded,
            transition=transition,
            kairos_pools=kairos_pools,
            kairos_lean_pools=kairos_lean_pools,
            kairos_books=kairos_books,
            index_ends=index_ends,
            transitions=transitions,
            signals=signals,
            anchor_timestamp=anchor_ts,
            strike_error=strike_error,
            ring_readings=ring_readings,
        )

    def _read_tenor_bases(self, run) -> tuple[dict | None, bool]:
        """baseRate(T) per tenor from the wrappers in `strikeErrorOracles`: one
        `getRates` per distinct wrapper, each tenor read off the ring its market
        strikes on (a prior-priced tenor off its anchor's). The wrappers must
        agree on the quote's basis — a mix cannot be composed and raises, which
        the caller treats as fail-open. A tenor with no wrapper (the 1d bucket of
        a term oracle) is left out and composes on the standalone path."""
        by_wrapper: dict[str, list[int]] = {}
        for t in self.tenors_days:
            w = self.strike_error_oracle(t)
            if w is not None:
                by_wrapper.setdefault(w, []).append(t)
        out: dict = {}
        compounded: bool | None = None
        for wrapper, tenors in by_wrapper.items():
            quote = read_base_rates(run, wrapper, tenors)
            if compounded is None:
                compounded = quote.compounded
            elif quote.compounded != compounded:
                raise RuntimeError(
                    f"wrappers disagree on isCompoundedTenorQuote ({wrapper} says "
                    f"{quote.compounded}) — cannot compose one vector in two bases"
                )
            out.update(quote.by_tenor)
        return (out or None), bool(compounded)

    def _anchor_timestamp(self, w3, reader) -> int | None:
        """Unix time of the block this tick reads at, or None if unknowable."""
        try:
            if reader is not None:
                ts = getattr(reader.anchor, "timestamp", None)
            else:
                ts = w3.eth.get_block("latest")["timestamp"]
            return int(ts) if ts is not None else None
        except Exception as e:  # noqa: BLE001 — a clock, not a pricing input
            logger.warning("[%s] read-block timestamp unavailable (%s) — routine "
                           "window off this tick", self.name, e)
            return None

    def _detect_transition(self, run, anchor_block, window_hours: int = _BASE_TWAR_HOURS):
        """An IrmTransition when the curve changed inside the baseRate's window.

        Costs two IRM reads on an ordinary tick (the window's two ends) and
        ~log2(window) more only when they disagree. `w` is measured in BLOCKS
        rather than timestamps: post-merge slots are 12s apart except for the
        occasional miss, so over 12h this is accurate to about 1% — and `w` only
        scales a correction that is already decaying to zero.

        Fail-OPEN: an archive gap or a provider that cannot serve the window's
        start must not stop the tick. Losing the transition means pricing as the
        lambda did before this existed, which is the pre-fix behaviour, not a new
        risk — but it is logged loudly because it is a KNOWN blind spot.
        """
        if anchor_block is None:
            return None                      # off-mode live head: no historical anchor
        window_blocks = window_hours * self._dep["blocks_per_hour"]
        start = anchor_block - window_blocks
        try:
            change_block = find_rate_change_block(
                run, self._dep["pool"], self._dep["data_provider"], self.asset,
                start, anchor_block,
            )
            if change_block is None:
                return None
            at = lambda b: rate_state_at(
                run, self._dep["pool"], self._dep["data_provider"], self.asset, b)
            (before, before_rf) = at(change_block - 1)
            (after, after_rf) = at(anchor_block)
        except Exception as e:  # noqa: BLE001 — deliberate fail-open boundary
            logger.warning(
                "[%s] IRM-transition detection failed (%s) — pricing WITHOUT the "
                "curve-change correction this tick", self.name, e,
            )
            return None

        from models.irm_transition import Curve, IrmTransition
        w = (anchor_block - change_block) / window_blocks
        if not (0.0 <= w < 1.0):
            return None                      # fully absorbed; nothing to correct
        curve = lambda p: Curve(u_kink=p.u_kink, r0=p.base_rate, r1=p.slope1, r2=p.slope2)
        tr = IrmTransition(
            old=curve(before), new=curve(after), w=w,
            old_rf=before_rf / 10_000.0, new_rf=after_rf / 10_000.0,   # bps → fraction
        )
        logger.warning(
            "[%s] IRM CURVE CHANGE at block %d (%.0f%% absorbed by the %dh baseRate "
            "window): u_kink %.4f->%.4f r0 %.4f->%.4f r1 %.4f->%.4f r2 %.4f->%.4f — "
            "pricing off the blended curve and widening the stale side",
            self.name, change_block, w * 100, window_hours,
            before.u_kink, after.u_kink, before.base_rate, after.base_rate,
            before.slope1, after.slope1, before.slope2, after.slope2,
        )
        if before_rf != after_rf:
            logger.warning(
                "[%s] ...and the RESERVE FACTOR moved %dbps -> %dbps — supply-side only",
                self.name, before_rf, after_rf,
            )
        return tr

    # ── model ─────────────────────────────────────────────────────────
    def _pricing_util(self, live: AaveLiveState, rf: float = 0.0,
                      window_hours: int = _BASE_TWAR_HOURS) -> float:
        """The utilization the premium is keyed off, for tenors whose baseRate
        averages over `window_hours`.

        The premium is composed onto the baseRate, so both must describe the
        same state. The sampled mean utilization does not — mean(r(u)) ≠
        r(mean(u)) on a convex kinked IRM — and the gap is widest for a level
        held part of the window, which is what a manipulator manufactures.

        Two independent routes to that state, tried in order, and NO third:

          1. Invert the base-rate oracle's own TWAR (the normal path).
          2. Invert a TWAR reconstructed from Aave's cumulative indices —
             the same `ln(index ratio)·YEAR/elapsed` the oracle applies, read
             off the pool directly. Free: the utilization walk already fetches
             those indices.
          3. Raise. The tick is skipped.

        The sampled mean is deliberately NOT the fallback, even though it is
        sitting right there in `live.u_incept`. Both triggers for reaching a
        fallback — an unreadable oracle, or per-tenor readings pushed more than
        `TWAR_TENOR_AGREEMENT_CC` apart — are things an attacker can cause, so
        keeping it would let them *select* the pricing input and land the
        premium on exactly the quantity implied state exists to remove, at the
        moment they have been shaping the window. Safe-but-unavailable beats
        mispriced-but-available for an input this manipulation-sensitive.

        `live.u_incept` remains the sampled value, for diagnostics, anomaly
        detection, and the Jensen-gap log below.

        Route 1 takes the quotes of the tenors on THIS window only: a 12h
        quote must not be inverted for the 24h state or the reverse. A window
        none of the read quotes sit on (a center window on an entry with a
        single `baseRateOracle`) takes route 2.

        A window whose tenors are mapped to their ring (`strikeErrorOracles`)
        takes route 2 by design, not as a fallback. The two routes differ by
        exactly the ring's interpolation lag at its far boundary, and on such
        an entry that lag is cancelled through the `ring` shift: the quote is
        centered on the clean rate, so its state must be the clean rate's too,
        or the width would move with the lag the shift just removed. The
        ring's quote still serves the exact composition (the unit conversion),
        where it belongs.
        """
        default = window_hours == _BASE_TWAR_HOURS
        common = dict(
            u_kink=live.irm.u_kink,
            r0=live.irm.base_rate,
            r1=live.irm.slope1,
            r2=live.irm.slope2,
            side=self.side,
            rf=rf,
            transition=(live.transition if default
                        else live.transitions.get(window_hours)),
        )
        mapped = any(self.strike_error_oracle(t) is not None
                     for t in self.tenors_days if self.window_hours(t) == window_hours)
        on_window = {} if mapped else {t: b for t, b in (live.base_by_tenor or {}).items()
                                       if self.window_hours(t) == window_hours}
        implied = (twar_implied_util(on_window, base_compounded=live.base_compounded, **common)
                   if on_window else None)
        source = "oracle TWAR"

        if implied is None:
            # The window's far-end sample against the newest sample, for the
            # default window too (the walk's oldest sample is an hour short of
            # it). A live state assembled without the far end — only hand-built
            # ones; the read is not fail-open — measures between the walk's ends.
            far = live.index_ends.get(window_hours)
            newest = max(live.index_samples, key=lambda x: x[0], default=None)
            if far and newest:
                ends = (far, newest)
            elif default:
                ends = live.index_samples
            else:
                ends = ()
            cc = realized_cc_from_indices(ends, side=self.side)
            if cc is not None:
                implied = util_from_cc(cc, **common)
                source = "reconstructed index TWAR"
                if implied is not None and mapped:
                    source = "clean index TWAR"
                    logger.info(
                        "[%s] %dh state off the index reconstruction, the ring's lag "
                        "cancelled by the ring shift (cc=%.6f → u=%.4f)",
                        self.name, window_hours, cc, implied,
                    )
                elif implied is not None:
                    # Not configured is the documented fail-open default (a sub-bp
                    # composition refinement), so it logs at INFO; a CONFIGURED
                    # oracle that could not be used is worth a WARNING.
                    configured = bool(self.base_rate_oracle or self.strike_error_oracles)
                    (logger.warning if configured else logger.info)(
                        "[%s] %s — priced off the %dh index "
                        "reconstruction instead (cc=%.6f → u=%.4f)",
                        self.name,
                        ("base-rate read unusable for this window" if configured
                         else "no baseRateOracle configured"),
                        window_hours, cc, implied,
                    )

        if implied is None:
            raise ValueError(
                f"{self.name}: no implied utilization — the base-rate oracle is "
                "unreadable (or its tenors disagree) and the index "
                "reconstruction could not derive a rate from the sampled "
                "window. Refusing to price off the sampled mean utilization: "
                "it is the quantity an attacker shapes, and reaching this path "
                "is something they can trigger. Skipping the tick."
            )

        if abs(implied - live.u_incept) > _TWAR_UTIL_DIVERGENCE_ALERT:
            logger.info(
                "[%s] implied u=%.4f (%s) vs sampled u=%.4f (%.2fpp apart) — "
                "pricing off the implied state",
                self.name, implied, source, live.u_incept,
                (implied - live.u_incept) * 100,
            )
        return implied

    def _window_cc(self, live: AaveLiveState, hours: int) -> float:
        """The rate realized over the trailing `hours`, CC, from Aave's own
        indices: the window's far-end sample against the newest sample. Every
        window, the default included, takes its own far end — the utilization
        walk's oldest sample sits one hour short of it. Part of the quote, so
        unreadable is an error."""
        far = live.index_ends.get(hours)
        newest = max(live.index_samples, key=lambda x: x[0], default=None)
        ends = (far, newest) if far and newest else ()
        cc = realized_cc_from_indices(ends, side=self.side)
        if cc is None:
            raise ValueError(
                f"{self.name}: the {hours}h rate could not be measured from the "
                "sampled indices — a quote centered on it cannot be posted. "
                "Skipping the tick."
            )
        return cc

    def _window_shifts(self, live: AaveLiveState) -> dict[int, float]:
        """{tenor_days: CC shift} for every tenor with a declared center window:
        the rate over the center window minus the rate over the window the
        market strikes on, both raw from the index. The quote is priced at the
        center window's state (`pricing_hours`), curve-change correction
        included, so this shift is only the translation from one ring's base
        to the other's: a measured number, not a forecast. Empty when nothing
        is declared."""
        out: dict[int, float] = {}
        for t in self.tenors_days:
            hours = self.center_hours(t)
            if hours is not None:
                out[t] = self._window_cc(live, hours) - self._window_cc(live, self.window_hours(t))
        return out

    def _ring_shifts(self, live: AaveLiveState) -> dict[int, float]:
        """{tenor_days: CC shift} for every tenor with a mapped wrapper: the clean
        rate over the window the market strikes on minus the ring's own reading
        at the anchor block. The ring interpolates its far boundary between
        stored samples, so after a spike inside that bracket it lags the clean
        rate for hours; the quote is centered on the clean rate, and this shift
        carries it onto the ring's base, so ring plus premium lands on the center
        whatever the lag at the post. A measured number at one block, not a
        forecast; zero when the ring and the index agree. Empty for an entry
        without the map. A mapped tenor whose ring was not read refuses to
        price: the read is part of the quote (fetch_live_state fails the tick
        on it; this covers a live state assembled any other way)."""
        out: dict[int, float] = {}
        for t in self.tenors_days:
            wrapper = self.strike_error_oracle(t)
            if wrapper is None:
                continue
            rr: RingReading | None = live.ring_readings.get(wrapper.lower())
            if rr is None:
                raise ValueError(
                    f"{self.name}: {t}d strikes on the ring behind {wrapper} and this "
                    "live state carries no reading of it — refusing to price"
                )
            out[t] = self._window_cc(live, self.window_hours(t)) - rr.twar_cc
        return out

    def _per_window(self, live: AaveLiveState, price, rf: float = 0.0) -> list[dict]:
        """Price each group of tenors that shares a pricing window (the center
        window where declared, else the strike window) off that window's
        implied utilization and curve-change state, and return the quotes in
        the entry's tenor order. `price(tenors, u, transition)` is the
        side's multi-tenor model call.

        An entry with no declared window is one group on the default window, so
        it makes exactly the model call it made before windows existed.
        """
        by_tenor: dict[int, dict] = {}
        for hours in sorted({self.pricing_hours(t) for t in self.tenors_days}):
            tenors = [t for t in self.tenors_days if self.pricing_hours(t) == hours]
            transition = (live.transition if hours == _BASE_TWAR_HOURS
                          else live.transitions.get(hours))
            u = self._pricing_util(live, rf=rf, window_hours=hours)
            for q in price(tenors, u, transition):
                # Recorded only where windows are declared, so an entry without
                # them produces byte-identical quotes (the goldens do not move).
                # `base_window_hours` stays the STRIKE window: it names the ring
                # the posted premium is added to, not the state it was priced at.
                t = q["tenor_days"]
                by_tenor[t] = (
                    {**q, "base_window_hours": self.window_hours(t)} if self.base_window_hours else q
                )
        return [by_tenor[t] for t in self.tenors_days]

    def compute_quotes(self, live: AaveLiveState) -> list[Quote]:
        pool_cfg = getattr(live, "pool_cfg", None)
        # RF also feeds the settlement gate's supply-side carry on a BORROW market
        # (the crash lever is "supply more"), so it is resolved for both sides.
        # Absent pool_cfg is tolerated at 0 only where RF is not a pricing input.
        rf = pool_cfg.reserve_factor / 10_000.0 if pool_cfg else 0.0   # bps → fraction
        if pool_cfg is None and self.settlement_gate is not None:
            raise ValueError(
                f"{self.name}: the settlement gate needs pool_cfg (live reserve "
                "factor) to price the manipulation carry — refusing to quote "
                "a gated market off a guessed RF"
            )
        # The utilization engines carry two measured center shifts per tenor
        # (the signal engine has neither: it prices its single ring inside
        # _signal_quotes): the window shift and the ring shift.
        window_shifts = {} if self.engine == "signal" else self._window_shifts(live)
        ring_shifts = {} if self.engine == "signal" else self._ring_shifts(live)
        if self.engine == "signal":
            raw = self._signal_quotes(live)
        elif self.side == "supply":
            # RF is a PRICING input on the supply side (not just the drift
            # watcher's), so a live state without the quorum-verified pool
            # config must fail closed — never quote supply off a guessed RF.
            if pool_cfg is None:
                raise ValueError(
                    f"{self.name}: supply pricing needs pool_cfg (live reserve "
                    "factor) — refusing to quote without it"
                )
            raw = self._per_window(live, lambda tenors, u, transition: compute_supply_risk_premiums(
                u_incept=u,
                u_kink=live.irm.u_kink,
                r0=live.irm.base_rate,
                r1=live.irm.slope1,
                r2=live.irm.slope2,
                rf=rf,
                premium_table=self._table,
                tenors_days=tenors,
                base_by_tenor=live.base_by_tenor,
                base_compounded=live.base_compounded,
                transition=transition,
                window_shifts=window_shifts,
                ring_shifts=ring_shifts,
                min_width=self.min_width,
            ), rf=rf)
        else:
            raw = self._per_window(live, lambda tenors, u, transition: compute_risk_premiums(
                u_incept=u,
                u_kink=live.irm.u_kink,
                r1=live.irm.slope1,
                r2=live.irm.slope2,
                premium_table=self._table,
                tenors_days=tenors,
                base_by_tenor=live.base_by_tenor,
                base_compounded=live.base_compounded,
                transition=transition,
                window_shifts=window_shifts,
                ring_shifts=ring_shifts,
                min_width=self.min_width,
            ))
        # Keep the full per-tenor dict in meta so the rich Aave Slack message
        # (regime split, x_norm, bucket) renders exactly as before. A shifted
        # tenor also records which window its center was taken from; a tenor on
        # a mapped ring records the ring's reading the shift was measured
        # against, so the archive replays the shift.
        quotes = [
            Quote(
                tenor_days=q["tenor_days"],
                up_premium_apy=q["up_premium_apy"],
                lo_premium_apy=q["lo_premium_apy"],
                meta={
                    **q,
                    **({"center_window_hours": self.center_hours(q["tenor_days"])}
                       if q["tenor_days"] in window_shifts else {}),
                    **(self._ring_meta(live, q["tenor_days"])
                       if q["tenor_days"] in ring_shifts else {}),
                },
            )
            for q in raw
        ]
        return self._lean(live, self._discount(live, self._gate(live, quotes, rf=rf)))

    def _discount(self, live: AaveLiveState, quotes: list[Quote]) -> list[Quote]:
        """Take the contract's utilization fee off the sides after the gate and
        before the lean (no-op without a discount). Fed the lean's own inputs,
        so a tenor the lean will skip this tick is not discounted either."""
        if self.fee_discount is None:
            return quotes
        return self.apply_fee_discount(
            quotes, pools=live.kairos_lean_pools, books=live.kairos_books,
            base_by_tenor=live.base_by_tenor)

    def _lean(self, live: AaveLiveState, quotes: list[Quote]) -> list[Quote]:
        """Compose the inventory lean after the gate (no-op without a lean): the
        lean is the last shift onto the posted sides, so its clamp at zero is
        the one the chain sees."""
        if self.inventory_lean is None:
            return quotes
        return self.apply_inventory_lean(
            quotes, pools=live.kairos_lean_pools, books=live.kairos_books,
            base_by_tenor=live.base_by_tenor, base_compounded=live.base_compounded,
        )

    def _ring_meta(self, live: AaveLiveState, tenor_days: int) -> dict:
        """What the `ring` shift was measured from, for the archive."""
        rr = live.ring_readings[self.strike_error_oracle(tenor_days).lower()]
        return {
            "ring": rr.ring,
            "ring_twar_cc": rr.twar_cc,
            "strike_window_cc": self._window_cc(live, self.window_hours(tenor_days)),
        }

    def _signal_quotes(self, live: AaveLiveState) -> list[dict]:
        """Price every tenor off the reconstructed rate signals.

        The three signals are tenor-independent — they describe the rate's own
        recent history, not a horizon — so a multi-tenor row differs only in how
        each quote composes onto its own baseRate.

        The baseRate read stays optional here for the same reason as the
        utilization engine: it refines composition by the tenor bump and nothing
        else. What it must NOT do is supply `base`; that comes from the same
        reconstruction as `mean72h`, `quiet` and `calm`, because differencing two
        sources with different window boundaries puts a constant offset into the
        reversion signal (see data.index_history).
        """
        if live.signals is None:
            raise ValueError(
                f"{self.name}: the signal engine needs the index-history read and "
                "this live state carries none — refusing to price"
            )
        if live.strike_error is None:
            raise ValueError(
                f"{self.name}: the signal engine needs the base-rate ring's strike "
                "error and this live state carries none — refusing to price"
            )
        s = live.signals
        se = live.strike_error
        params = self._signal_params
        cap = strike_error_cap(live.irm.slope1, live.irm.slope2, se.span_s, se.window_s)
        return [
            compute_signal_premium(
                base_cc=s.base_cc,
                mean72h_cc=s.mean_cc,
                spot2h_cc=s.spot_cc,
                quiet_cc=s.quiet_cc,
                calm_cc=s.calm_cc,
                calm_spot_cc=s.calm_spot_cc,
                r0=live.irm.base_rate,
                r1=live.irm.slope1,
                r2=live.irm.slope2,
                tenor_days=t,
                params=params,
                base_rate=(live.base_by_tenor or {}).get(t),
                base_compounded=live.base_compounded,
                leverage=self.leverage,
                at_ts=live.anchor_timestamp,
                routine=self.routine,
                strike_error_cc=se.max_cc,
                strike_error_min_cc=se.min_cc,
                strike_error_cap_cc=cap,
            )
            for t in self.tenors_days
        ]

    def _gate(self, live: AaveLiveState, quotes: list[Quote], *, rf: float) -> list[Quote]:
        """Compose the settlement surcharge (no-op for a market with no gate).

        Aave's IRM is a FIXED curve, so the rate averaged over a hold is just the
        rate at that utilization. The settle rate is the side's OWN rate: a supply
        market settles on `g(u)`, and defending it with the borrow curve would
        overstate the edge by 1/(u(1−RF)).

        The model is nonetheless TENOR-DEPENDENT — it was not, and that was a bug.
        The IRM's rates are CC (they are what the index compounds at), while the
        fixed side's quote and the carry are charged basis. So the tenor bump enters
        twice, and both were missing here while Morpho had them:

          * `cc_to_rate` — the gate applies it to the settle rate on the FIXED side
            only. Passing the identity compared a CC realized rate against a bumped
            offer and understated the spike edge by the whole base-level bump
            (~2bp at 90d on today's 4% base, 321bp at 50%) — an UNDERcharge.
          * the CARRY rates. In charged basis `X·(rate(u*) − rate(u₀))·years` is
            exactly the compound-interest difference the attacker pays; leaving them
            in CC understates that cost, which is also an undercharge.
        """
        if self.settlement_gate is None:
            return quotes
        if not live.base_by_tenor:
            # Aave's baseRate oracle is fail-OPEN for pricing (a sub-bp composition
            # refinement). Enabling the gate promotes it to load-bearing: the gate
            # sizes an attacker's notional in baseRate units, so an absent baseRate
            # is the whole scale factor. fetch_live_state already refuses the tick;
            # this covers a live state assembled any other way.
            raise ValueError(
                f"{self.name}: settlement gate is enabled but baseRate(T) is "
                "unavailable — refusing to quote ungated"
            )
        scale = float(10 ** self.settlement_gate["token_decimals"])
        # Newest sample = the pinned anchor. Taken by block rather than by position
        # so it does not depend on the walk's ordering.
        _blk, debt, available = max(live.samples, key=lambda s: s[0])
        irm = live.irm

        return self.apply_settlement_gate(
            quotes,
            pools=live.kairos_pools,
            base_by_tenor=live.base_by_tenor,
            base_compounded=live.base_compounded,
            underlying_supply=(debt + available) / scale,
            underlying_borrow=debt / scale,
            available_liquidity=available / scale,
            rates_for=lambda d: self._rate_model(d, irm, rf),
        )

    def _rate_model(self, tenor_days: int, irm, rf: float) -> RateModel:
        """Aave's fixed curve, in the two bases the gate needs. Morpho's twin.

        A named method rather than a closure so the basis rule above is reachable
        from a test — it was a closure, and that is part of why the missing bump
        went unnoticed: nothing could see the model without running a whole tick.

        THE CURVE IS FIXED, so the hold length enters in exactly one place: the
        settlement average is the plain `H/T` dilution between the held level and the
        honest one, because the rate snaps back the instant the attacker stops. The
        carry rates ignore it — the rate at a level does not depend on how long you
        stand there. That asymmetry is the whole content of §4's proof, and letting the
        gate scan the hold rather than assume it turns the proof into a test.
        """
        term_years = tenor_days / 365.0

        def _borrow(u):
            return borrow_rate(u, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2)

        def _supply(u):
            return supply_rate(u, irm.u_kink, irm.base_rate, irm.slope1, irm.slope2, rf)

        settle = _supply if self.side == "supply" else _borrow

        def _avg_settle(u, hold_years, u_honest):
            """Term-average CC. Held at `u` for `hold_years`, honest for the rest."""
            if u_honest is None or not (term_years > 0.0):
                return settle(u)
            h = min(max(hold_years, 0.0), term_years)
            return (h * settle(u) + (term_years - h) * settle(u_honest)) / term_years

        # Charged basis over the HOLD, not the tenor: the compound-interest identity
        # `X·(rate(u*) − rate(u₀))·t = X·(e^(r*·t) − e^(r₀·t))` holds only when `t` is
        # the period the conversion was made over.
        def _hold_days(hold_years):
            return max(hold_years, 1e-12) * 365.0

        return RateModel(
            avg_settle=_avg_settle,                                     # CC
            avg_borrow=lambda u, hy: cc_to_rate(_borrow(u), _hold_days(hy)),
            avg_supply=lambda u, hy: cc_to_rate(_supply(u), _hold_days(hy)),
            cc_to_rate=lambda cc: cc_to_rate(cc, tenor_days),
        )

    # ── anomalies (logged every run; paged on post ticks) ─────────────
    def detect_anomalies(self, live: AaveLiveState, quotes: list[Quote]) -> list[Alert]:
        alerts: list[Alert] = []

        if self.engine == "signal":
            alerts.extend(self._signal_anomalies(live, quotes))
        else:
            # Scope to CALIBRATED tenors only — prior-priced 180/365 have no premium table
            # support of their own, so "outside support" is meaningless there (#873).
            # Tenors on different baseRate windows sit at different x_norm, so each
            # distinct x_norm is checked against the tenors priced at it (one group,
            # and one alert at most, for an entry with a single window).
            by_x: dict[float, set[int]] = {}
            for q in quotes:
                if q.tenor_days in CALIBRATED_TENORS_DAYS:
                    by_x.setdefault(q.meta["x_norm"], set()).add(q.tenor_days)
            for x_norm, calibrated in by_x.items():
                extrap = extrapolated_tenors(self._table, x_norm, only=calibrated)
                if extrap:
                    alerts.append(Alert(
                        "flat_extrapolation",
                        f"x_norm={x_norm:.4f} outside premium table support for {extrap}",
                        {"x_norm": x_norm, "u_incept": live.u_incept, "tenors": extrap},
                        # x_norm is a fresh float every tick; the CONDITION is which
                        # tenors are being extrapolated. Pages once while that set
                        # holds, again when it changes.
                        key=tuple(sorted(extrap)),
                    ))

        # IRM-change heads-up against THIS market's acknowledged baseline
        # (None → not configured → alert disabled for this market).
        if self.acknowledged_irm:
            liveirm = {
                "u_kink": live.irm.u_kink, "slope1": live.irm.slope1,
                "slope2": live.irm.slope2, "base_rate": live.irm.base_rate,
            }
            if irm_diverged(liveirm, self.acknowledged_irm):
                alerts.append(Alert(
                    "irm_change",
                    "Live Aave IRM differs from acknowledged",
                    {"live": liveirm, "acked": self.acknowledged_irm},
                ))

        # Pool/reserve config drift against THIS market's vetted baseline
        # (flash-premium routing, POOL_REVISION, reserve factor). None baseline
        # or a model-only live state (no pool_cfg) → alert disabled.
        pool_cfg = getattr(live, "pool_cfg", None)
        if self.acknowledged_pool and pool_cfg is not None:
            livepool = {
                "pool_revision": pool_cfg.pool_revision,
                "premium_to_protocol": pool_cfg.premium_to_protocol,
                "premium_total": pool_cfg.premium_total,
                "reserve_factor": pool_cfg.reserve_factor,
            }
            changed = aave_pool_diverged(livepool, self.acknowledged_pool)
            if changed:
                alerts.append(Alert(
                    "aave_pool_change",
                    "Live Aave pool config differs from acknowledged",
                    {"live": livepool, "acked": self.acknowledged_pool,
                     "changed": changed},
                ))
        return alerts

    # Divergence between the reconstructed base TWAR and the base-rate oracle's
    # own published one. They read the SAME index with the SAME formula, so a
    # persistent gap means one of them is wrong — and the reconstruction is what
    # the premium is priced on while the oracle's number is what the swap is
    # struck at. Small differences are expected (the windows do not share exact
    # boundaries, and the oracle interpolates its boundary index between anchors
    # spaced up to half its window apart, which smears a short excursion across
    # the reads on either side of it). That interpolation error is now measured
    # and priced (`live.strike_error`), so it is taken out of the gap first; what
    # remains is the reconstruction's own error, and this is sized to ignore
    # boundary misalignment and catch a real split, such as the two reading
    # different window lengths.
    _BASE_RECON_DIVERGENCE_CC = 0.0025        # 25bp

    # Heads-up that the market's routine did not happen. Checked in the hour
    # after its cut ends, when the 24h window holds tonight's slot and not
    # yesterday's, so the routine's lift on the strike (strike − calm) is
    # tonight's spike alone: ~15–20bp on a normal Aave USDC night, ~0 on a
    # skipped one. Under the threshold the slot was empty — skipped, or moved
    # to other hours. Approximate by design: a day whose other 22h ran ~2 points
    # above the slot can read low on a normal night.
    _ROUTINE_SKIPPED_LIFT_CC = 0.0005         # 5bp
    _ROUTINE_CHECK_MINUTES = 60

    def _signal_anomalies(self, live: AaveLiveState, quotes: list[Quote]) -> list[Alert]:
        alerts: list[Alert] = []
        s = live.signals
        if s is None:
            return alerts

        oracle_base = (live.base_by_tenor or {}).get(1)
        if oracle_base is not None and oracle_base > 0.0:
            oracle_cc = (rate_to_cc(oracle_base, 1) if live.base_compounded
                         else oracle_base)
            strike_now = live.strike_error.now_cc if live.strike_error is not None else 0.0
            gap = s.base_cc - (oracle_cc - strike_now)
            if abs(gap) > self._BASE_RECON_DIVERGENCE_CC:
                alerts.append(Alert(
                    "base_reconstruction_divergence",
                    f"reconstructed base {s.base_cc * 100:.3f}% vs oracle "
                    f"{oracle_cc * 100:.3f}% net of its strike error "
                    f"{strike_now * 1e4:+.1f}bp ({gap * 1e4:+.0f}bp)",
                    {"reconstructed": s.base_cc, "oracle": oracle_cc,
                     "strike_error_bp": strike_now * 1e4, "gap_bp": gap * 1e4},
                    # Dedup on sign and on which multiple of the threshold the gap
                    # sits in: a split that persists pages once, one that widens
                    # into the next 25bp band or flips direction pages again.
                    key=("+" if gap > 0 else "-",
                         int(abs(gap) // self._BASE_RECON_DIVERGENCE_CC)),
                ))

        # A strike error past its physical bound is either a bad read or an IRM
        # change inside the ring's bracket (the bound is taken on the live curve);
        # either way the clamp may undercharge, so it is paged, not just archived.
        clamped = [q for q in quotes if q.meta.get("strike_error_clamped")]
        if clamped and live.strike_error is not None:
            se = live.strike_error
            m = clamped[0].meta
            bound = max(abs(m["strike_error_cc"]), abs(m["strike_error_min_cc"]))
            alerts.append(Alert(
                "strike_error_clamped",
                f"strike error [{se.min_cc * 1e4:+.1f}, {se.max_cc * 1e4:+.1f}]bp exceeds its "
                f"bound ±{bound * 1e4:.1f}bp on the live curve — charged at the bound",
                {"max_bp": se.max_cc * 1e4, "min_bp": se.min_cc * 1e4,
                 "ring": se.ring, "span_s": se.span_s},
            ))

        skipped = self._routine_skipped(live, quotes)
        if skipped is not None:
            alerts.append(skipped)

        # A quote that has priced a side out of existence. Sometimes correct (see
        # models.signal_premium), never something to discover from a user asking
        # why nothing fills.
        closed = [
            (q.tenor_days, side)
            for q in quotes
            for side, flag in (("BUY_FIXED", q.meta.get("closes_up")),
                               ("BUY_FLOATING", q.meta.get("closes_lo")))
            if flag
        ]
        if closed:
            ratchet_bound = any(q.meta.get("ratchet_bound") for q in quotes)
            offer_floor_bound = any(q.meta.get("offer_floor_bound") for q in quotes)
            alerts.append(Alert(
                "entry_closed",
                "quote exceeds the liquidatable-at-entry threshold for "
                + ", ".join(f"{t}d {s}" for t, s in closed),
                {"closed": closed,
                 "threshold": quotes[0].meta.get("close_threshold"),
                 "ratchet_bound": ratchet_bound,
                 "offer_floor_bound": offer_floor_bound,
                 # A closure inside the routine window means the spike exceeded
                 # the routine's allowance — not the nightly whale.
                 "routine_active": any(q.meta.get("routine_active") for q in quotes)},
                # The threshold drifts with the strike every tick; the condition is
                # WHICH sides are closed and whether a guard is what did it.
                key=(tuple(closed), ratchet_bound, offer_floor_bound),
            ))
        return alerts

    def _routine_skipped(self, live: AaveLiveState, quotes: list[Quote]) -> Alert | None:
        ts = live.anchor_timestamp
        if self.routine is None or ts is None or not quotes:
            return None
        cut_end = self.routine.cut_utc[1]
        if (int(ts) // 60 - cut_end) % (24 * 60) >= self._ROUTINE_CHECK_MINUTES:
            return None
        lift = quotes[0].meta.get("routine_strike_lift_cc")
        if lift is None or lift >= self._ROUTINE_SKIPPED_LIFT_CC:
            return None
        night = time.strftime("%Y-%m-%d", time.gmtime(int(ts)))
        return Alert(
            "routine_skipped",
            routine_skipped_message(),
            {"lift_bp": lift * 1e4, "threshold_bp": self._ROUTINE_SKIPPED_LIFT_CC * 1e4,
             "night": night},
            # One page per night: the lift moves every tick inside the hour.
            key=(night,),
        )

    # ── notifications (preserve the exact existing Aave messages) ─────
    def notify_alerts(self, alerts: list[Alert]) -> bool:
        delivered = True
        for a in alerts:
            # bool(...) — a stubbed notifier returning None reads as undelivered,
            # not a crashed tick.
            if a.kind == "flat_extrapolation":
                delivered &= bool(notify_anomaly(a.detail["x_norm"], a.detail["u_incept"], a.detail["tenors"]))
            elif a.kind == "irm_change":
                delivered &= bool(notify_irm_change(a.detail["live"], a.detail["acked"]))
            elif a.kind == "routine_skipped":
                # The whale moves the whole Aave USDC reserve, so the card names the
                # reserve, not the 1d entry that happens to measure it.
                delivered &= bool(notify_heads_up("Aave USDC whale routine skipped", a.message))
            elif a.kind == "aave_pool_change":
                delivered &= bool(notify_aave_pool_change(
                    a.detail["live"], a.detail["acked"], a.detail["changed"]
                ))
            else:
                # Signal-engine alerts (base_reconstruction_divergence,
                # entry_closed) have no bespoke card. A generic page beats the
                # previous behaviour for an unrecognised kind, which was to count
                # it delivered and never send anything.
                delivered &= bool(notify_error(
                    RuntimeError(a.message), context=f"{self.name}: {a.kind}"
                ))
        return delivered

    def notify_complete(self, *, quotes, elapsed, tx_hash, dry_run, error_reason, live,
                        trigger=None, prev=None, reasons=None):
        slack_notify_complete(
            quotes=[q.meta for q in quotes],          # original dicts the message expects
            u_incept=live.u_incept,
            u_kink=live.irm.u_kink,
            elapsed=elapsed,
            contract=self.oracle,
            tx_hash=tx_hash,
            dry_run=dry_run,
            error_reason=error_reason,
            trigger=trigger,
            prev=prev,
            reasons=reasons, network=self.network,
        )
