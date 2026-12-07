"""
MorphoBenchmarkAdapter — the Morpho USDC benchmark (three-market blend) borrow
risk premium, behind the ProtocolAdapter seam.

The benchmark is the borrow-weighted mean of the constituent markets' borrow
rates (cbBTC/USDC, WBTC/USDC, wstETH/USDC on mainnet). Its settlement object is
`CumulativeIndexBorrowMorphoBlend` (PR #1188) and its baseRate ring is
`MorphoBaseRateBlendV1` on top of it. This adapter is the runtime around the
pure combiner in `adapters/morpho/benchmark.py` (#1177, #1231, #1245):

    each tick, at ONE pinned anchor block
      blend contract  → member ids, caps, checkpoint weights   (data/morpho_blend_reads)
      per member      → bound IRM, rateAtTarget, 24h index-ratio TWAR, totals
      blend ring      → baseRate(T) per tenor + its basis
      Kairos pools    → settlement-gate inputs (when the gate is configured)
    compute_benchmark_premiums(legs, weights = the CONTRACT's checkpoint weights)
    settlement gate   → run once per member, charges summed

WHY THE CONTRACT'S WEIGHTS. The premium and the settlement index must describe
one object. The checkpoint weights are what settlement uses from the anchor
until the next poke; the live borrow shares only say where the next checkpoint
will land. So the quote is struck at the checkpoint weights, and the live
capped shares are a diagnostic: a gap beyond `WEIGHT_DRIFT_ALERT` pages, because
it means a poke is overdue or a member's borrow moved sharply since the last one.

WHY PER-MEMBER STATE. The three markets share one IRM contract but each carries
its own rateAtTarget, so one blended rate maps to many (u₁,u₂,u₃) states with
very different tail risk. Each member's inception err is recovered from its own
index-ratio TWAR (`implied_err_from_twar`), the same coordinate its table was
calibrated under; the blend is never inverted.

WHY THE GATE IS PER MEMBER. A manipulation is bought on ONE member's pool and
paid off through that member's weight in the benchmark. Each member is its own
cost and its own payoff scale, so the gate runs once per member — the payoff
scaled by the member's stress weight (its cap while stressed, the absorber
giving up the difference so the scenario's weights still sum to 1), the cost
from the member's own pool, and each member measured against ITS SHARE of the
calibrated premium (checkpoint weight × premium) so the premium is credited
once across members — and the charges are summed, because attacks on
different members are independent and add. See `_gate`.

EXILED MEMBERS. A member the contract has dropped (checkpoint weight 0: below
its exposure floor or unreadable) is excluded from pricing exactly as it is
excluded from settlement, and paged.

Fails closed everywhere: blend unreadable, member ids not matching the
registry, a member TWAR that cannot describe a 24h state, baseRate invalid —
each skips the tick rather than posting a number the settlement will not match.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field, replace
from functools import partial

from adapter import Alert, ProtocolAdapter, Quote
from adapters.morpho.adapter import (
    TARGET_UTIL,
    MorphoAdapter,
    _cc_to_rate,
    _util_from_err,
    load_premium_table,
)
from adapters.morpho.benchmark import (
    MarketLeg,
    benchmark_weights,
    compute_benchmark_premiums,
    implied_err_from_twar,
)
from adapters.morpho.persistence import persistence_avg_cc
from config import poa_for, rpc_quorum_mode
from data.morpho_blend_reads import read_blend_config
from data.morpho_live import MORPHO_DEPLOYMENTS
from data.morpho_reads import (
    read_irm,
    read_market_totals,
    read_target_cc,
    read_twar_cc,
)
from data.quorum import execute_calls
from data.quorum_reader import QuorumReader
from data.tenor_oracle import read_base_rates
from models.risk_premium import rate_to_cc
from models.settlement_gate import RateModel, Underlying
from monitoring.slack import notify_complete as slack_notify_complete
from rpc import make_web3_with_fallback

logger = logging.getLogger(__name__)

# Page when the contract's checkpoint weight and the live capped borrow share
# of any member differ by more than this (fraction of the benchmark).
WEIGHT_DRIFT_ALERT = 0.05

_NEEDS_ORACLE = (
    "MorphoBenchmarkAdapter is wired except the benchmark baseRate ring address: "
    "pass base_rate_oracle (MorphoBaseRateBlendV1) so fetch_live_state can read "
    "baseRate(T). Until then it fails closed (the schedule entry stays disabled)."
)


@dataclass(frozen=True)
class BenchmarkMember:
    """One constituent as the registry declares it: which market, which table,
    which cap. `cap` None marks the uncapped absorber (the contract's member 0)."""

    key: str
    market_id: str
    table_path: object
    cap: float | None = None


@dataclass(frozen=True)
class BenchmarkLiveState:
    """Live inputs to price the benchmark, all from one anchor block."""

    legs: tuple                          # MarketLeg per priced member (exiled ones dropped)
    weights: tuple                       # the contract's checkpoint weights, per priced leg
    live_shares: tuple                   # capped live borrow shares, per priced leg (diagnostic)
    twar: dict = field(default_factory=dict)   # key → (twar_cc, window_sec)
    exiled: tuple = ()                   # member keys the contract carries at weight 0
    base_by_tenor: dict = field(default_factory=dict)
    base_compounded: bool = False
    quorum: str = "off"
    anchor_block: int | None = None
    totals: dict = field(default_factory=dict)          # key → MarketTotals
    kairos_pools: dict = field(default_factory=dict)


class MorphoBenchmarkAdapter(ProtocolAdapter):
    name = "morpho-benchmark-usdc"
    tenors_days = (30,)

    def __init__(self, *, network, oracle, tenors_days=None, market_id="",
                 key=None, side="borrow", members=(), base_rate_oracle=None,
                 token_decimals=6, acknowledged_irm=None, settlement_gate=None,
                 **kwargs):
        super().__init__(network=network, oracle=oracle, tenors_days=tenors_days,
                         market_id=market_id, key=key, side=side,
                         acknowledged_irm=acknowledged_irm,
                         settlement_gate=settlement_gate)
        if side != "borrow":
            raise NotImplementedError("MorphoBenchmarkAdapter prices the borrow rate only")
        if not market_id:
            raise ValueError("benchmark market requires marketId (the blend cumulative index address)")
        if network not in MORPHO_DEPLOYMENTS:
            raise ValueError(
                f"no Morpho deployment for network '{network}' — add it to "
                "data.morpho_live.MORPHO_DEPLOYMENTS")
        members = tuple(members)
        if len(members) < 2:
            raise ValueError("benchmark needs at least two members")
        if sum(1 for m in members if m.cap is None) != 1:
            raise ValueError("benchmark members need exactly one uncapped absorber (member 0)")
        if members[0].cap is not None:
            raise ValueError("the uncapped absorber must be member 0, as on the contract")
        self.members = members
        self._dep = MORPHO_DEPLOYMENTS[network]
        self.blend = market_id                      # CumulativeIndexBorrowMorphoBlend
        self.base_rate_oracle = base_rate_oracle    # MorphoBaseRateBlendV1 ring (None until deployed)
        # Loan-token decimals size the totals; the gate's own setting wins when
        # a gate is configured so both describe the same token.
        self.token_decimals = int(settlement_gate["token_decimals"]) if settlement_gate \
            else int(token_decimals)
        self._tables = {m.key: load_premium_table(m.table_path) for m in members}

    # ── read ──────────────────────────────────────────────────────────
    def fetch_live_state(self, *, will_write: bool | None = None) -> BenchmarkLiveState:
        if not self.base_rate_oracle:
            raise NotImplementedError(_NEEDS_ORACLE)
        mode = rpc_quorum_mode(live=will_write)
        poa = poa_for(self.network)
        if mode == "off":
            w3 = make_web3_with_fallback(self.network, poa=poa)
            head = w3.eth.get_block("latest")
            anchor_block, anchor_ts = int(head["number"]), int(head["timestamp"])
            run = partial(execute_calls, w3, default_block=anchor_block)
            label = "off"
        else:
            reader = QuorumReader(self.name, self.network, poa, mode)
            run = reader.run
            label = None
            anchor_block = anchor_ts = None

        # The blend read goes first: it pins the anchor in quorum mode and every
        # later read reuses it, so the whole tick is one chain state.
        blend = read_blend_config(run, self.blend)
        if label is None:
            anchor_block, anchor_ts = reader.anchor.number, reader.anchor.timestamp
            label = reader.label
        self._check_members(blend.market_ids, blend.caps)

        morpho = self._dep["morpho"]
        expected_irm = self._dep.get("irm", "")
        legs, weights, twar, totals, exiled = [], [], {}, {}, []
        for i, m in enumerate(self.members):
            w_ckpt = blend.checkpoint_weights[i]
            if w_ckpt == 0.0:
                exiled.append(m.key)
                continue
            irm_addr = read_irm(run, morpho, m.market_id, expected_irm=expected_irm)
            tgt_cc = read_target_cc(run, irm_addr, m.market_id)
            twar_cc, window_sec = read_twar_cc(
                run, morpho, m.market_id, anchor_block, anchor_ts,
                blocks_per_hour=self._dep["blocks_per_hour"],
            )
            tot = read_market_totals(run, morpho, m.market_id, self.token_decimals)
            err = implied_err_from_twar(twar_cc, tgt_cc, window_sec / 3600.0)
            legs.append(MarketLeg(key=m.key, err=err, tgt_cc=tgt_cc,
                                  borrow=tot.total_borrow, table=self._tables[m.key],
                                  cap=m.cap))
            weights.append(w_ckpt)
            twar[m.key] = (twar_cc, window_sec)
            totals[m.key] = tot
        if not legs:
            raise RuntimeError(f"{self.name}: every member is exiled on the blend — nothing to price")
        # The contract's weights sum to 1 over ALL members; with exiles dropped the
        # priced legs still sum to 1 because an exiled member carries 0.
        live_shares = tuple(benchmark_weights(legs)) if len(legs) == len(self.members) \
            else tuple(_shares_without_caps(legs))
        base = read_base_rates(run, self.base_rate_oracle, self.tenors_days)
        pools = self.read_kairos_pools(run, anchor_ts) if self.settlement_gate else {}
        if label and not label.startswith("single"):
            logger.info(
                "[%s] quorum %s OK @ block %d: blend config + %d members (IRM, "
                "rateAtTarget, TWAR, totals) + baseRate byte-identical across the majority",
                self.name, label, anchor_block, len(legs),
            )
        return BenchmarkLiveState(
            legs=tuple(legs), weights=tuple(weights), live_shares=live_shares,
            twar=twar, exiled=tuple(exiled),
            base_by_tenor=base.by_tenor, base_compounded=base.compounded,
            quorum=label, anchor_block=anchor_block,
            totals=totals, kairos_pools=pools,
        )

    def _check_members(self, chain_ids, chain_caps) -> None:
        """The registry's members must be the contract's, in order, with its caps.
        Anything else is a redeploy the tables were not bound to — refuse."""
        want = tuple(m.market_id.lower() for m in self.members)
        got = tuple(str(x).lower() for x in chain_ids[:len(want)])
        if want != got:
            raise RuntimeError(
                f"{self.name}: blend members on chain {got} differ from the registry "
                f"{want} — the tables are bound to the registry's markets, refusing"
            )
        for m, c in zip(self.members, chain_caps):
            if (m.cap is None) != (c is None) or (m.cap is not None and abs(m.cap - c) > 1e-12):
                raise RuntimeError(
                    f"{self.name}: member {m.key} cap on chain {c} differs from the "
                    f"registry {m.cap} — the floor is priced at the cap, refusing"
                )

    # ── model ─────────────────────────────────────────────────────────
    def compute_quotes(self, live: BenchmarkLiveState) -> list[Quote]:
        rows = compute_benchmark_premiums(
            list(live.legs), live.base_by_tenor, self.tenors_days,
            base_compounded=live.base_compounded, weights=list(live.weights),
        )
        quotes = [Quote(tenor_days=r["tenor_days"], up_premium_apy=r["up"],
                        lo_premium_apy=r["lo"],
                        meta={**r["meta"], "live_shares": dict(zip(
                            (l.key for l in live.legs), live.live_shares)),
                              "exiled": list(live.exiled)})
                  for r in rows]
        return self._gate(live, quotes)

    def _gate(self, live: BenchmarkLiveState, quotes: list[Quote]) -> list[Quote]:
        """Settlement surcharge, once per member, summed.

        Member m's attack: hold m's utilization for H, paid on m's pool, paid off
        through m's weight in the benchmark. So m's `avg_settle` is the BENCHMARK
        term average under that attack — m's ratchet path at its STRESS weight
        plus every other member on its honest persistence path — while m's carry
        rates are its own.

        Two rules make the per-member sum an honest bound on the joint attack:

        PREMIUM ALLOCATED ONCE. Each member's gate is run against ITS SHARE of
        the calibrated premium — checkpoint weight × (quote − honest benchmark
        settle), in CC — not the whole premium. Running every member against
        the full quote credited the premium once per member, so two members
        each moved a little less than the premium showed no edge while
        together they left part of it uncovered. Shares sum to the premium
        exactly once across members (Σ w = 1).

        STRESS WEIGHTS SUM TO ONE. A capped member is lifted to its cap for the
        scenario (as #1245 prices the floor) and the ABSORBER gives up the same
        amount, mirroring the contract's rule that only member 0 moves when a
        capped member's share changes. Lifting one weight without lowering
        another modelled a settle above any state the blend can be in, on both
        sides. The absorber itself is never lifted.
        """
        if self.settlement_gate is None:
            return quotes
        if not live.totals:
            raise RuntimeError(
                f"{self.name}: settlement gate is enabled but member totals were "
                "not read — refusing to quote ungated"
            )
        gate = self.settlement_gate
        keys = [l.key for l in live.legs]
        w = list(live.weights)
        absorber = next((i for i, l in enumerate(live.legs) if l.cap is None), None)

        # Honest benchmark settle per tenor (checkpoint weights) and the
        # premium each side carries over it, in CC.
        honest = {d: sum(wi * persistence_avg_cc(l.tgt_cc, l.err, d / 365.0)
                         for wi, l in zip(w, live.legs)) for d in self.tenors_days}
        prem_up, prem_lo = {}, {}
        for q in quotes:
            d = q.tenor_days
            base = live.base_by_tenor[d]
            base_cc = rate_to_cc(base, d) if live.base_compounded else base
            offer_cc = (rate_to_cc(base + q.up_premium_apy, d) if live.base_compounded
                        else base + q.up_premium_apy)
            prem_up[d] = offer_cc - honest[d]
            prem_lo[d] = honest[d] - (base_cc - q.lo_premium_apy)

        summed = None
        per_member = {}
        for i, leg in enumerate(live.legs):
            tot = live.totals[leg.key]
            stress = list(w)
            if leg.cap is not None and absorber is not None and leg.cap > w[i]:
                stress[absorber] -= leg.cap - w[i]
                stress[i] = leg.cap
            others = [(stress[j], l) for j, l in enumerate(live.legs) if j != i]
            # This member's share of the premium, expressed as the quote the gate
            # compares its attack against: honest + w_m × premium, per side.
            member_quotes = []
            for q in quotes:
                d = q.tenor_days
                base = live.base_by_tenor[d]
                base_cc = rate_to_cc(base, d) if live.base_compounded else base
                offer_m_cc = honest[d] + w[i] * prem_up[d]
                offer_m = _cc_to_rate(offer_m_cc, d) if live.base_compounded else offer_m_cc
                bid_m_cc = honest[d] - w[i] * prem_lo[d]
                member_quotes.append(replace(q, up_premium_apy=offer_m - base,
                                             lo_premium_apy=base_cc - bid_m_cc))
            charges = self.settlement_charges(
                member_quotes, pools=live.kairos_pools,
                base_by_tenor=live.base_by_tenor, base_compounded=live.base_compounded,
                underlying=Underlying(
                    total_supply=tot.total_supply, total_borrow=tot.total_borrow,
                    available_liquidity=tot.available_liquidity,
                    cost_multiplier=gate["cost_multiplier"],
                ),
                rates_for=lambda d, leg=leg, fw=stress[i], others=others, fee=tot.fee:
                    self._member_rate_model(d, leg, fw, others, fee),
            )
            for d in charges:
                charges[d]["stress_weights"] = dict(zip(keys, stress))
                charges[d]["premium_share"] = w[i]
            per_member[leg.key] = charges
            if summed is None:
                summed = {d: {"up": 0.0, "lo": 0.0,
                              "duration_collateral": c["duration_collateral"]}
                          for d, c in charges.items()}
            for d, c in charges.items():
                summed[d]["up"] += c["up"]
                summed[d]["lo"] += c["lo"]
        for d in summed:
            summed[d]["honest_cc"] = honest[d]
            summed[d]["per_member"] = {
                k: {kk: v for kk, v in per_member[k][d].items() if kk != "duration_collateral"}
                for k in keys}
        return self.compose_settlement_charges(quotes, summed)

    @staticmethod
    def _member_rate_model(tenor_days: int, leg: MarketLeg, stress_weight: float,
                           others: list, fee: float) -> RateModel:
        """Member `leg` attacked at `stress_weight`; `others` = [(weight, leg)] on
        their honest persistence paths, the weights summing with `stress_weight`
        to 1. Carry is the member's own (`MorphoAdapter._rate_model`), settle is
        the benchmark's."""
        own = MorphoAdapter._rate_model(tenor_days, leg.tgt_cc, fee)
        t_yr = tenor_days / 365.0
        rest = sum(wj * persistence_avg_cc(l.tgt_cc, l.err, t_yr) for wj, l in others)

        def avg_settle(u, hold_years, u_honest):
            return stress_weight * own.avg_settle(u, hold_years, u_honest) + rest

        return RateModel(
            avg_settle=avg_settle,
            avg_borrow=own.avg_borrow,
            avg_supply=own.avg_supply,
            cc_to_rate=lambda cc: _cc_to_rate(cc, tenor_days),
        )

    # ── observability ─────────────────────────────────────────────────
    def detect_anomalies(self, live: BenchmarkLiveState, quotes: list[Quote]) -> list[Alert]:
        alerts: list[Alert] = []
        for k in live.exiled:
            alerts.append(Alert("member_exiled",
                                f"benchmark member {k} carries weight 0 on the blend — "
                                "excluded from pricing as from settlement",
                                {"member": k}, key=(k,)))
        for leg, w, s in zip(live.legs, live.weights, live.live_shares):
            if abs(w - s) > WEIGHT_DRIFT_ALERT:
                alerts.append(Alert(
                    "benchmark_weight_drift",
                    f"{leg.key}: checkpoint weight {w:.3f} vs live capped share {s:.3f} "
                    f"({abs(w - s) * 100:.1f}pp apart) — poke overdue or borrow moved",
                    {"member": leg.key, "checkpoint": w, "live": s}, key=(leg.key,)))
        ref = 30 if 30 in self.tenors_days else self.tenors_days[0]
        m = next(q.meta for q in quotes if q.tenor_days == ref)
        open_gates = [(l["key"], l["stress_gate"]) for l in m["legs"] if l.get("stress_gate", 0.0) > 0.0]
        if open_gates:
            alerts.append(Alert(
                "stress_floor_binding",
                f"stress floor open at {ref}d on " +
                ", ".join(f"{k} (gate {g:.2f})" for k, g in open_gates),
                {"tenor_days": ref, "members": dict(open_gates)},
                key=tuple(k for k, _ in open_gates)))
        thin = [(l["key"]) for l in m["legs"] if l.get("n_episodes", 1) == 0]
        if thin:
            alerts.append(Alert(
                "flat_extrapolation",
                f"members {thin} pricing in an extrapolated bucket at {ref}d",
                {"members": thin, "tenor_days": ref}))
        return alerts

    def notify_complete(self, *, quotes, elapsed, tx_hash, dry_run, error_reason, live, trigger=None):
        # Aggregate state for the card: borrow-weighted err → utilization, kink U*.
        x = sum(w * l.err for w, l in zip(live.weights, live.legs)) if live.legs else 0.0
        slack_notify_complete(
            quotes=[{"tenor_days": q.tenor_days, "up_premium_apy": q.up_premium_apy,
                     "lo_premium_apy": q.lo_premium_apy} for q in quotes],
            u_incept=_util_from_err(x), u_kink=TARGET_UTIL, elapsed=elapsed,
            contract=self.oracle, tx_hash=tx_hash, dry_run=dry_run,
            error_reason=error_reason, trigger=trigger,
        )


def _shares_without_caps(legs) -> list:
    """Plain borrow shares over the priced legs — used only as the drift
    diagnostic when a member is exiled (the cap rule needs the full set)."""
    total = sum(l.borrow for l in legs)
    return [l.borrow / total for l in legs] if total > 0 else [0.0] * len(legs)


__all__ = ["BenchmarkLiveState", "BenchmarkMember", "MorphoBenchmarkAdapter", "WEIGHT_DRIFT_ALERT"]
