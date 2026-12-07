"""Model registry — what a `modelKey` in a schedule entry resolves to.

An oracle entry names its pricing model by key (`aaveUsdcBorrow`,
`aaveUsdcBorrow1d`, …). This module is the single place that key is
resolved: which adapter reads the market, which side and engine price it,
which committed artifact (premium table / signal params) parameterizes it,
and which tenors it is calibrated to price.

Deliberately network-agnostic. The Aave table is calibrated on mainnet USDC
and Base runs it on purpose (review/TODO.md, "Base decision"); a
Base-calibrated table later is a NEW model key, never a network branch in
here. The reserve address a model reads on a given chain lives in
config.json → networks.<net>.assets, keyed by the model's `asset`.

Everything in an entry is validated at import, including that every declared
artifact exists on disk — a missing table fails the deploy's validation step,
not the first tick after it.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from data.index_history import AAVE_MAINNET_USDC_NIGHTLY, Routine
from models.risk_premium import TENORS_DAYS

_HERE = Path(__file__).resolve().parent

ENGINES = frozenset({"util_bucket", "signal", "morpho", "benchmark"})
SIDES = frozenset({"borrow", "supply"})
PROTOCOLS = frozenset({"aave", "morpho", "morpho_benchmark"})


@dataclass(frozen=True)
class Member:
    """One constituent of a benchmark model: its asset key (config.json
    networks.<net>.assets → Morpho market id), its own premium table, and the
    weight cap the blend contract enforces on it (None = the uncapped absorber,
    which must be listed first, as the contract's member 0)."""

    key: str
    asset: str
    table_path: Path
    cap: float | None = None


@dataclass(frozen=True)
class Model:
    key: str                          # the entry's modelKey
    protocol: str                     # handler.ADAPTERS key
    asset: str                        # config.json networks.<net>.assets key
    side: str                         # borrow | supply
    engine: str                       # util_bucket | signal | morpho
    supported_tenors: tuple[int, ...]  # days this model can price; entry tenors ⊆ this
    table_path: Path | None = None            # util_bucket / morpho premium table
    signal_params_path: Path | None = None    # signal engine calibrated params
    leverage: float | None = None             # diagnostic default; entry may override
    posting: dict | None = None               # default drift bars / heartbeat block
    members: tuple | None = None              # benchmark engine: the constituents, member order
    routine: Routine | None = None            # signal engine: the market's scheduled flow, if any

    def __post_init__(self):
        if self.protocol not in PROTOCOLS:
            raise ValueError(f"model {self.key!r}: unknown protocol {self.protocol!r}")
        if self.side not in SIDES:
            raise ValueError(f"model {self.key!r}: unknown side {self.side!r}")
        if self.engine not in ENGINES:
            raise ValueError(f"model {self.key!r}: unknown engine {self.engine!r}")
        t = tuple(int(x) for x in self.supported_tenors)
        if not t or list(t) != sorted(set(t)) or any(x <= 0 for x in t):
            raise ValueError(
                f"model {self.key!r}: supported_tenors must be positive, unique, "
                f"ascending (got {self.supported_tenors})"
            )
        object.__setattr__(self, "supported_tenors", t)
        if self.engine == "signal":
            if self.side != "borrow":
                raise ValueError(f"model {self.key!r}: the signal engine prices the borrow side only")
            if self.signal_params_path is None:
                raise ValueError(f"model {self.key!r}: the signal engine needs signal_params_path")
            if self.routine is not None and not isinstance(self.routine, Routine):
                raise ValueError(f"model {self.key!r}: routine must be a data.index_history.Routine")
        elif self.engine == "benchmark":
            if self.protocol != "morpho_benchmark":
                raise ValueError(f"model {self.key!r}: the benchmark engine needs protocol morpho_benchmark")
            ms = tuple(self.members or ())
            if len(ms) < 2:
                raise ValueError(f"model {self.key!r}: the benchmark engine needs at least two members")
            if ms[0].cap is not None or sum(1 for m in ms if m.cap is None) != 1:
                raise ValueError(
                    f"model {self.key!r}: exactly one uncapped member, listed first (the contract's member 0)")
            caps = [m.cap for m in ms if m.cap is not None]
            if any(not (0.0 < c < 1.0) for c in caps) or sum(caps) >= 1.0:
                raise ValueError(f"model {self.key!r}: member caps must be in (0, 1) and sum below 1")
            if len({m.key for m in ms}) != len(ms):
                raise ValueError(f"model {self.key!r}: duplicate member keys")
            object.__setattr__(self, "members", ms)
        else:
            if self.table_path is None:
                raise ValueError(f"model {self.key!r}: engine {self.engine!r} needs table_path")
        if self.engine != "signal" and self.routine is not None:
            raise ValueError(f"model {self.key!r}: only the signal engine reads a routine")
        for p in (self.table_path, self.signal_params_path,
                  *(m.table_path for m in (self.members or ()))):
            if p is not None and not Path(p).is_file():
                raise FileNotFoundError(f"model {self.key!r}: artifact missing: {p}")
        if self.leverage is not None and not (float(self.leverage) > 0):
            raise ValueError(f"model {self.key!r}: leverage must be > 0")


_AAVE_TABLE = _HERE / "premium_table_aave_mainnet_usdc.json"
_AAVE_USDT_TABLE = _HERE / "premium_table_aave_mainnet_usdt.json"
_SIGNAL_PARAMS = _HERE / "signal_params_aave_mainnet_usdc.json"
_SIGNAL_PARAMS_USDT = _HERE / "signal_params_aave_mainnet_usdt.json"
_MORPHO_TABLE = _HERE / "premium_table_morpho_mainnet_cbbtc_usdc.json"
_MORPHO_SUPPLY_TABLE = _HERE / "premium_table_morpho_mainnet_cbbtc_usdc_supply.json"
_MORPHO_WBTC_TABLE = _HERE / "premium_table_morpho_mainnet_wbtc_usdc.json"
_MORPHO_WSTETH_TABLE = _HERE / "premium_table_morpho_mainnet_wsteth_usdc.json"

MODELS: dict[str, Model] = {m.key: m for m in (
    Model(key="aaveUsdcBorrow", protocol="aave", asset="usdc", side="borrow",
          engine="util_bucket", supported_tenors=TENORS_DAYS, table_path=_AAVE_TABLE),
    Model(key="aaveUsdcSupply", protocol="aave", asset="usdc", side="supply",
          engine="util_bucket", supported_tenors=TENORS_DAYS, table_path=_AAVE_TABLE),
    # Aave mainnet USDT borrow: same engine, its own table (calibrated on the
    # USDT datakit panel, 2024-07 → 2026-08). No oracle deployed yet — the
    # schedule entries are parked disabled until the RiskRateOracle exists.
    Model(key="aaveUsdtBorrow", protocol="aave", asset="usdt", side="borrow",
          engine="util_bucket", supported_tenors=TENORS_DAYS, table_path=_AAVE_USDT_TABLE),
    # Short-tenor mean-reversion engine (models/signal_premium). Its own oracle:
    # tenorBuckets [1d], minRateBoundWad 0. Tighter symmetric bars and a 2h
    # heartbeat because at 8x leverage 5bp of stale quote is 10% of collateral.
    # The market carries a nightly withdrawal, so the calm reference cuts its
    # slot and the guards allow a spike of its size inside its window.
    Model(key="aaveUsdcBorrow1d", protocol="aave", asset="usdc", side="borrow",
          engine="signal", supported_tenors=(1,), signal_params_path=_SIGNAL_PARAMS,
          leverage=8.0, routine=AAVE_MAINNET_USDC_NIGHTLY,
          posting={"increase_bps": 2, "decrease_bps": 2, "heartbeat_hours": 2}),
    # Aave mainnet USDT 1d: the same engine on its own calibration (the USDT
    # panel, 2024-07 → 2026-08). No scheduled flow on this reserve, so no
    # routine: the calm level is the plain 24h window and the guards fire on
    # every spike. Schedule entries parked disabled until its 1d oracle exists.
    Model(key="aaveUsdtBorrow1d", protocol="aave", asset="usdt", side="borrow",
          engine="signal", supported_tenors=(1,), signal_params_path=_SIGNAL_PARAMS_USDT,
          leverage=8.0, routine=None,
          posting={"increase_bps": 2, "decrease_bps": 2, "heartbeat_hours": 2}),
    # Morpho cbBTC/USDC borrow: adapters/morpho (handler.ADAPTERS["morpho"]). The
    # mainnet entry stays disabled until its baseRate wrapper and RiskRateOracle
    # exist (deploy/schedules.*.json); without the wrapper the tick fails closed.
    Model(key="morphoCbbtcUsdcBorrow", protocol="morpho", asset="cbbtc-usdc",
          side="borrow", engine="morpho", supported_tenors=TENORS_DAYS,
          table_path=_MORPHO_TABLE),
    # Morpho cbBTC/USDC SUPPLY market (the supplier swap on the #1310 interest-
    # only supply index): same adapter and engine with side="supply", its own
    # band cut on supply-rate paths (`calibrate_morpho --side supply`, same
    # panel vintage as the borrow table). The entry's `baseRateOracle` is the
    # MorphoSupplyBaseRateV1 ring over CumulativeIndexSupplyMorpho (#1310: same
    # blend as the borrow ring, target = rateAtTarget x 0.9 x (1 - fee)). Parked like the
    # borrow row until the ring and the RiskRateOracle exist.
    Model(key="morphoCbbtcUsdcSupply", protocol="morpho", asset="cbbtc-usdc",
          side="supply", engine="morpho", supported_tenors=TENORS_DAYS,
          table_path=_MORPHO_SUPPLY_TABLE),
    # Morpho USDC benchmark: the three-market blend (PR #1188 on chain, #1177 /
    # #1231 / #1245 combiner). `asset` resolves to the blend cumulative index
    # address; each member's asset to its Morpho market id. Caps mirror the
    # contract's constructor (WBTC 45%, wstETH 15%, cbBTC uncapped absorber) and
    # are re-checked against the chain every tick. handler.ADAPTERS registers
    # the adapter; the entry stays disabled until the blend is deployed.
    Model(key="morphoBenchmarkUsdcBorrow", protocol="morpho_benchmark", asset="benchmark-usdc",
          side="borrow", engine="benchmark", supported_tenors=TENORS_DAYS,
          members=(
              Member(key="cbbtc", asset="cbbtc-usdc", table_path=_MORPHO_TABLE, cap=None),
              Member(key="wbtc", asset="wbtc-usdc", table_path=_MORPHO_WBTC_TABLE, cap=0.45),
              Member(key="wsteth", asset="wsteth-usdc", table_path=_MORPHO_WSTETH_TABLE, cap=0.15),
          )),
)}


def model_for(key: str) -> Model:
    m = MODELS.get(str(key or ""))
    if m is None:
        raise ValueError(f"unknown modelKey {key!r} (known: {sorted(MODELS)})")
    return m
