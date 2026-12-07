"""
Configuration for the Victory Pricing Oracle Lambda.
Secrets, ABI, constants — follows the same pattern as pricing_oracle.
"""

import os
import json
import logging
from pathlib import Path
from typing import Dict, List, NamedTuple, Optional
from urllib.parse import urlparse

import boto3

logger = logging.getLogger(__name__)

# ============ Declarative config (config.json) ============
# networks are DATA — they live in config.json so a network can be added or
# edited without touching importable Python. Which oracles run, with which model
# and tenors, is NOT here: that is the per-environment schedule file
# (deploy/schedules.<env>.json) delivered to the handler as the event payload.
# Everything computed (RPC/chain helpers, per-entry knob resolution) stays here.
# Loaded once at import; validated on load so a typo fails fast at startup.

_CONFIG_PATH = Path(__file__).with_name("config.json")


def _load_config() -> dict:
    with _CONFIG_PATH.open() as f:
        return json.load(f)


_CONFIG = _load_config()

# ============ AWS ============

SECRET_NAME = os.environ.get("SECRET_NAME", "kairos/lambda/crank-oracles/dev")
AWS_REGION = os.environ.get("AWS_REGION", "us-east-1")

# KMS oracle signer key ID (set via env var or Secrets Manager)
KMS_ORACLE_SIGNER_KEY_ID = os.environ.get("KMS_ORACLE_SIGNER_KEY_ID", "")

# ============ Secrets (populated at runtime) ============

_secrets_cache: Optional[Dict[str, str]] = None


def get_secrets() -> Dict[str, str]:
    """Fetch secrets from AWS Secrets Manager with caching."""
    global _secrets_cache
    if _secrets_cache is not None:
        return _secrets_cache

    client = boto3.client("secretsmanager", region_name=AWS_REGION)
    response = client.get_secret_value(SecretId=SECRET_NAME)
    _secrets_cache = json.loads(response["SecretString"])
    return _secrets_cache


def get_rpc_url(network: str = "base") -> str:
    """Get the primary RPC URL for a given network. Env var wins over Secrets
    Manager so .env.local works without AWS access for local --dry-run."""
    key = f"ETH_NODE_URL_{network.upper()}"
    url = os.environ.get(key, "")
    if not url:
        url = get_secrets().get(key, "")
    if not url:
        raise ValueError(f"No RPC URL found for network '{network}' (key: {key})")
    return url


# Single per-network registry — the source of truth for everything
# network-shaped (chain_id_for / poa_for / get_rpc_urls all read it). Loaded from
# config.json; see the note there on archive-vs-full-node RPCs.
NETWORKS: Dict[str, dict] = _CONFIG["networks"]


def _validate_networks(networks: Dict[str, dict]) -> None:
    if not networks:
        raise ValueError("config.json: 'networks' is empty")
    for name, cfg in networks.items():
        for field in ("chain_id", "poa", "public_rpcs"):
            if field not in cfg:
                raise ValueError(f"config.json: network '{name}' missing '{field}'")
        if not isinstance(cfg["chain_id"], int):
            raise ValueError(f"config.json: network '{name}' chain_id must be an int")
        if not isinstance(cfg["public_rpcs"], list) or not cfg["public_rpcs"]:
            raise ValueError(f"config.json: network '{name}' needs a non-empty public_rpcs list")
        if not isinstance(cfg.get("uniblock_provider", ""), str):
            raise ValueError(
                f"config.json: network '{name}' uniblock_provider must be a string "
                "(an upstream name, or \"\" for auto-routing)"
            )
        assets = cfg.get("assets", {})
        if not isinstance(assets, dict) or any(
            not isinstance(k, str) or not isinstance(v, str) or not v.strip()
            for k, v in assets.items()
        ):
            raise ValueError(
                f"config.json: network '{name}' assets must map asset name → non-empty id"
            )


_validate_networks(NETWORKS)


def reserve_address(network: str, asset: str) -> str:
    """The read id a model's `asset` resolves to on `network` — the Aave reserve
    address or the Morpho market bytes32 — from config.json networks.<net>.assets.
    Raises naming what exists, so a schedule entry for an asset that has no id on
    its chain fails at build rather than reading a blank address."""
    cfg = NETWORKS.get(network)
    if cfg is None:
        raise ValueError(f"unknown network {network!r} (known: {sorted(NETWORKS)})")
    assets = cfg.get("assets", {})
    addr = assets.get(asset)
    if not addr:
        raise ValueError(
            f"{network} has no reserve id for asset {asset!r} (have: {sorted(assets)}) — "
            "add it under config.json networks.<net>.assets"
        )
    return addr


def legacy_gas_for(network: str) -> bool:
    """True when `network` needs legacy (type-0, gasPrice) transactions. Every
    configured chain speaks EIP-1559; the flag exists for one that does not."""
    return bool(NETWORKS.get(network, {}).get("legacy_gas", False))


def min_priority_fee_wei_for(network: str) -> int:
    """Floor for the EIP-1559 priority fee on `network` (config.json
    networks.<net>.min_priority_fee_gwei; default 1 gwei). A floor, not the tip:
    the poster takes max(eth_maxPriorityFeePerGas, floor)."""
    gwei = NETWORKS.get(network, {}).get("min_priority_fee_gwei", 1.0)
    return int(float(gwei) * 1e9)


# Per-network low-balance alert threshold (ETH). Declared per network in
# config.json (DATA) so multi-chain posting alerts on each chain's real gas needs
# — Base ~0.01, mainnet ~0.1 — instead of one global value that's wrong for some.
DEFAULT_MIN_SIGNER_BALANCE_ETH = 0.005


def min_signer_balance_for(network: str) -> float:
    """Low-balance alert threshold (ETH) for `network`. Precedence:
    MIN_SIGNER_BALANCE_ETH_<NET> env override → config.json network value → default."""
    env = os.environ.get(f"MIN_SIGNER_BALANCE_ETH_{network.upper()}")
    if env:
        try:
            return float(env)
        except ValueError:
            logger.warning("Bad MIN_SIGNER_BALANCE_ETH_%s=%r — ignoring", network.upper(), env)
    cfg = NETWORKS.get(network, {}).get("min_signer_balance_eth")
    if cfg is not None:
        return float(cfg)
    return DEFAULT_MIN_SIGNER_BALANCE_ETH


def _alchemy_url(network: str) -> Optional[str]:
    key = os.environ.get("ALCHEMY_API_KEY", "")
    if not key:
        try:
            key = get_secrets().get("ALCHEMY_API_KEY", "")
        except Exception as e:
            # Local dry-run without AWS access: just skip the Alchemy tier.
            logger.warning("Could not read ALCHEMY_API_KEY from Secrets Manager: %s", e)
            return None
    sub = NETWORKS.get(network, {}).get("alchemy")
    if not key or not sub:
        return None
    return f"https://{sub}.g.alchemy.com/v2/{key}"


def _uniblock_key() -> str:
    key = os.environ.get("UNIBLOCK_API_KEY", "")
    if not key:
        try:
            key = get_secrets().get("UNIBLOCK_API_KEY", "")
        except Exception as e:
            # Local dry-run without AWS access: just skip the Uniblock tier.
            logger.warning("Could not read UNIBLOCK_API_KEY from Secrets Manager: %s", e)
            return ""
    return key


# Upstreams Uniblock can be pinned to (`?provider=`). CASE-SENSITIVE: Uniblock
# answers `chainstack` with an HTTP 400, so a wrong-case pin is refused here
# rather than discovered at probe time. Verified list as of 2026-09-22.
UNIBLOCK_PROVIDERS = (
    "Alchemy", "Ankr", "Infura", "Moralis", "Tatum", "Thirdweb", "QuickNode",
    "BlockDaemon", "Helius", "Pokt", "Nodies", "Shyft", "Uniblock", "Chainstack",
    "AllThatNode", "Dwellir", "OnFinality", "dRPC", "DRPC",
)
# Upstreams we already read directly. Pinning Uniblock to one of them makes its
# vote a second vote from the same backend — and the quorum identifies backends
# by domain, so the collision is invisible to it. Refused outright.
UNIBLOCK_PROVIDERS_FORBIDDEN = ("Alchemy", "QuickNode")


def uniblock_provider_for(network: str) -> str:
    """The upstream Uniblock is pinned to on `network`, or "" for auto-routing.
    Precedence: UNIBLOCK_PROVIDER_<NET> env (non-empty) → config.json
    networks.<net>.uniblock_provider → "". Per-network only — there is no
    global override, because upstream chain coverage differs by chain."""
    env = os.environ.get(f"UNIBLOCK_PROVIDER_{network.upper()}", "").strip()
    if env:
        return env
    return str(NETWORKS.get(network, {}).get("uniblock_provider", "") or "").strip()


def uniblock_pin_refusal(provider: str) -> Optional[str]:
    """Why `provider` cannot be a Uniblock pin, or None if it is acceptable.
    "" (auto-routing) is acceptable as a CONFIG value — it means "Uniblock is
    not a quorum member on this network" — but never as a route: see
    _uniblock_url, which admits no unpinned endpoint to the trusted pool."""
    if not provider:
        return None
    if provider in UNIBLOCK_PROVIDERS_FORBIDDEN:
        return (f"{provider} is an upstream we read directly — a Uniblock vote from it "
                "is the same backend voting twice")
    if provider not in UNIBLOCK_PROVIDERS:
        exact = next((p for p in UNIBLOCK_PROVIDERS if p.lower() == provider.lower()), None)
        hint = f" (case-sensitive — did you mean {exact!r}?)" if exact else ""
        return f"not a known Uniblock upstream{hint}"
    return None


def _uniblock_url(network: str) -> Optional[str]:
    """Uniblock differs from Alchemy in shape: the chain is a `?chainId=`
    query param (not a subdomain) and the API key travels in an `X-API-KEY`
    header (see trusted_rpc_headers), never in the URL. The configured upstream
    pin rides along as `&provider=`. An UNPINNED route is never admitted: the
    API key is shared across networks, so a network with no pin would otherwise
    join the trusted pool auto-routed the moment the key exists — possibly via
    Alchemy or QuickNode, which the domain-based independence check cannot
    see, letting one faulty upstream cast two agreeing votes. A refused or
    empty pin leaves Uniblock OUT of that network's pool (2-of-2 continues)."""
    chain_id = NETWORKS.get(network, {}).get("chain_id")
    if not chain_id or not _uniblock_key():
        return None
    pin = uniblock_provider_for(network)
    if not pin:
        logger.info("Uniblock has no upstream pin for %s — not a quorum member there", network)
        return None
    why = uniblock_pin_refusal(pin)
    if why:
        logger.error(
            "Uniblock pin %r for %s refused: %s — Uniblock left out of the quorum pool",
            pin, network, why,
        )
        return None
    return f"https://api.uniblock.dev/uni/v1/json-rpc?chainId={chain_id}&provider={pin}"


def trusted_rpc_headers(url: str) -> Optional[dict]:
    """Extra HTTP headers a trusted RPC URL needs, or None. Uniblock is the
    only header-authed provider; QuikNode/Alchemy embed their key in the URL."""
    try:
        host = urlparse(url).netloc.lower()
    except Exception:
        return None
    if host == "api.uniblock.dev":
        key = _uniblock_key()
        return {"X-API-KEY": key} if key else None
    return None


def get_rpc_urls(network: str = "base") -> list:
    """Ordered RPC candidates: QuikNode (primary) -> Alchemy -> public list.
    Alchemy is archive-capable on mainnet; the public tier is not."""
    urls: list = []
    try:
        urls.append(get_rpc_url(network))
    except ValueError:
        pass
    alc = _alchemy_url(network)
    if alc:
        urls.append(alc)
    urls.extend(NETWORKS.get(network, {}).get("public_rpcs", []))
    if not urls:
        raise ValueError(f"No RPC URLs available for network '{network}'")
    return urls


def get_trusted_rpc_urls(network: str = "base") -> list:
    """RPC candidates whose data we are willing to POST from: QuikNode,
    Alchemy, and Uniblock only. The public tier is deliberately excluded —
    pricing reads (data.quorum) must never source from an endpoint we don't
    have a relationship with. Returns 0–3 URLs; the caller decides whether
    fewer than quorum_number is acceptable (see RPC_QUORUM_MODE)."""
    urls: list = []
    try:
        urls.append(get_rpc_url(network))
    except ValueError:
        pass
    alc = _alchemy_url(network)
    if alc:
        urls.append(alc)
    uni = _uniblock_url(network)
    if uni:
        urls.append(uni)
    return urls


def get_kms_key_id() -> str:
    """Get the KMS key ID for oracle forecast signing."""
    if KMS_ORACLE_SIGNER_KEY_ID:
        return KMS_ORACLE_SIGNER_KEY_ID
    secrets = get_secrets()
    return secrets.get("KMS_ORACLE_SIGNER_KEY_ID", "")


# ============ Chain / Network ============

# Fallback chain/network — only used when a caller doesn't pass a per-market
# value (the multi-market path always does; each market carries its own).
CHAIN_ID = int(os.environ.get("CHAIN_ID", "8453"))
NETWORK = os.environ.get("NETWORK", "base")

def chain_id_for(network: str) -> int:
    """Chain id for a network name (from NETWORKS); falls back to CHAIN_ID."""
    cfg = NETWORKS.get(network)
    return cfg["chain_id"] if cfg else CHAIN_ID


def poa_for(network: str) -> bool:
    """Whether this network needs PoA middleware (OP-stack / L2s)."""
    cfg = NETWORKS.get(network)
    return bool(cfg["poa"]) if cfg else False


# Fallback confirmation depth for quorum anchor pinning when a network row
# doesn't declare one. Deep enough to be final on every configured chain.
DEFAULT_ANCHOR_CONFIRMATIONS = 5


def confirmations_for(network: str) -> int:
    """Blocks behind head to pin the quorum anchor for `network` — deep enough
    that both trusted providers have certainly seen it and reorgs are gone
    (mainnet ~3×12s; OP-stack ~10×2s), from config.json with a safe default."""
    cfg = NETWORKS.get(network, {}).get("confirmations")
    return int(cfg) if cfg is not None else DEFAULT_ANCHOR_CONFIRMATIONS


# ============ RPC quorum (pricing-read integrity) ============

# How strictly pricing reads require two trusted providers to agree
# (see data/quorum.py). Runtime-tunable via env, like the posting knobs:
#   require — 2-of-2 byte-identical or the tick fails closed (no post + page).
#   warn    — single trusted provider allowed; Slack warning on degradation.
#   off     — legacy single-provider fallback path (local/dev escape hatch).
# An explicit RPC_QUORUM_MODE always wins. Otherwise the default tracks whether
# THIS tick is actually going to write:
#   * `live` passed → require when the tick will post, warn when it won't. This
#     is the correct signal: a tick can be forced live per-invocation (handler
#     `enable_writes`/`dry_run` event override) on a deployment whose
#     CONTRACT_WRITES_ENABLED is unset, and its reads must be cross-checked to
#     the same standard as its write. The write decision and the read-integrity
#     decision must not key off different signals.
#   * `live` omitted (None) → fall back to the deployment's standing posture
#     (CONTRACT_WRITES_ENABLED) for callers with no per-tick write intent
#     (ad-hoc scripts, off-mode convenience reads).
def rpc_quorum_mode(live: bool | None = None) -> str:
    v = os.environ.get("RPC_QUORUM_MODE", "").strip().lower()
    if v in ("require", "warn", "off"):
        return v
    if v:
        logger.warning("Bad RPC_QUORUM_MODE=%r — ignoring", v)
    if live is not None:
        return "require" if live else "warn"
    writes = os.environ.get("CONTRACT_WRITES_ENABLED", "").strip().lower() == "true"
    return "require" if writes else "warn"


# ============ Posting Policy (pre-check thresholds) ============

# The lambda runs on a fixed schedule but only posts when the premium has
# moved materially since the last on-chain post, or when the on-chain value
# is getting stale. Both knobs are runtime-tunable via
# `aws lambda update-function-configuration --environment` — no code redeploy —
# and survive code deploys (deploy.sh preserves existing env vars on update).

# Post when any tenor×side premium has moved at least this many bps since the
# last on-chain post. This is also the max staleness of the on-chain quote
# between heartbeats: a smaller value tracks tighter at the cost of more posts.
POST_INCREASE_THRESHOLD_BPS = float(os.environ.get("POST_INCREASE_THRESHOLD_BPS", "5"))

# Asymmetric gate on the DIRECTION the premium moves (not the up/lo side): a
# premium that DECREASES posts only when it moves at least this larger bar.
# Premiums rise on POST_INCREASE_THRESHOLD_BPS but are slow to fall, so a transient
# utilization blip (e.g. a brief supply withdrawal aliasing through the 12h
# u_incept window) holds the conservative level instead of churning posts. Set
# == POST_INCREASE_THRESHOLD_BPS to restore symmetric behavior.
POST_DECREASE_THRESHOLD_BPS = float(os.environ.get("POST_DECREASE_THRESHOLD_BPS", "15"))

# Always post at least this often regardless of drift, so the oracle never goes
# stale to consumers. Must stay well under the oracle's `maxAgeSec`: the
# 30/60/90 oracles' limit is going from 24h to 6h, so 2h leaves two missed
# ticks of slack (the 1-day entries already run 2h against their 6h). Deploy
# this BEFORE the on-chain limit is shortened — 6h against 6h is a stale oracle
# after one quiet stretch.
HEARTBEAT_HOURS = float(os.environ.get("HEARTBEAT_HOURS", "2"))

# Slack completion-card policy. A post is the lambda doing its job, so by
# default it is NOT a Slack message:
#   notable (default) — card only when a human should look: the market's first
#                       post (bootstrap), the poster clamped a value this tick,
#                       an anomaly fired this tick, or this post is the recovery
#                       after a failed tick. Heartbeats and drift posts of any
#                       size are silent — they belong to the run archive and the
#                       daily digest. Dry-run ticks never card.
#   all               — every post cards (the pre-09/2026 behavior; dry-run too).
#   off               — never card. Alerts (⚠️/🚨) are unaffected by this knob.
_POST_CARD_MODES = ("notable", "all", "off")
POST_CARD_MODE = os.environ.get("POST_CARD_MODE", "notable").strip().lower() or "notable"
if POST_CARD_MODE not in _POST_CARD_MODES:
    raise ValueError(f"POST_CARD_MODE={POST_CARD_MODE!r} must be one of {_POST_CARD_MODES}")


class PostingPolicy(NamedTuple):
    increase_bps: float
    decrease_bps: float
    heartbeat_hours: float


def _posting_value(block: dict, field: str, default: float) -> float:
    raw = block.get(field)
    if raw is None:
        return default
    try:
        val = float(raw)
    except (TypeError, ValueError):
        val = float("nan")
    if not (val == val) or val < 0.0:          # NaN-safe
        raise ValueError(
            f"posting.{field}={raw!r} must be a non-negative number"
        )
    return val


def posting_policy_for(block: dict | None, defaults: dict | None = None) -> PostingPolicy:
    """The drift bars and heartbeat an oracle entry posts under.

    Every oracle resolves its policy through here rather than reading the three
    module globals, because the right bar depends on the size of the premium
    being quoted: 5bp is a rounding error against a 270bp premium and half of a
    10bp one. Leverage and tenor sharpen that — the bar is the quote's maximum
    staleness between heartbeats, and on a 1-day market at 8x, 5bp of stale quote
    is 10% of the buyer's collateral by the time the swap settles.

    Precedence, field by field: the entry's `posting` block → the model's default
    block (`defaults`, from models.registry) → the deployment-wide global (and its
    env override, which stays the way an operator retunes production without a
    redeploy). A malformed value raises — entries are reviewed config, not a
    console typo to be papered over.
    """
    if block is not None and not isinstance(block, dict):
        raise ValueError(f"posting must be an object, got {type(block).__name__}")
    merged = {**(defaults or {}), **(block or {})}
    unknown = sorted(set(merged) - {"increase_bps", "decrease_bps", "heartbeat_hours"})
    if unknown:
        raise ValueError(f"posting: unknown field(s) {unknown}")
    return PostingPolicy(
        _posting_value(merged, "increase_bps", POST_INCREASE_THRESHOLD_BPS),
        _posting_value(merged, "decrease_bps", POST_DECREASE_THRESHOLD_BPS),
        _posting_value(merged, "heartbeat_hours", HEARTBEAT_HOURS),
    )

# ============ IRM-Change Alert (inform & inspect) ============

# Per-oracle acknowledged Aave IRM baseline. The lambda alerts when a market's
# live IRM differs from ITS baseline — not a recalibration trigger (pricing
# always uses live IRM), just a heads-up that Aave changed the IRM so we can
# inspect what prompted it and whether it matches our assumptions. After
# inspecting a change, update the entry's `acknowledgedIrm` block to acknowledge it.
#
# Baselines are PER ORACLE ENTRY because different markets have different IRM
# params (Base USDC vs mainnet USDC) — a single global baseline would false-alarm
# the moment a second Aave market activates. All four of u_kink / slope1 /
# slope2 / base_rate (fractions, e.g. 0.92 for a 92% kink) arm the alert; an
# entry with no block stays disarmed rather than borrowing another's baseline.

_IRM_FIELDS = ("u_kink", "slope1", "slope2", "base_rate")


def acknowledged_irm_from(block: Optional[dict]) -> Optional[Dict[str, float]]:
    """An entry's `acknowledgedIrm` block as the 4-param dict the adapter's
    IRM-change alert compares against, or None (alert disarmed) when absent.
    All four fields are required when the block is present — a partial baseline
    would compare some parameters against nothing — and extra fields raise."""
    if block is None:
        return None
    if not isinstance(block, dict):
        raise ValueError(f"acknowledgedIrm must be an object, got {type(block).__name__}")
    unknown = sorted(set(block) - set(_IRM_FIELDS))
    missing = [f for f in _IRM_FIELDS if f not in block]
    if unknown or missing:
        raise ValueError(
            f"acknowledgedIrm needs exactly {list(_IRM_FIELDS)}"
            + (f"; missing {missing}" if missing else "")
            + (f"; unknown {unknown}" if unknown else "")
        )
    out = {}
    for f in _IRM_FIELDS:
        try:
            v = float(block[f])
        except (TypeError, ValueError):
            v = float("nan")
        if not (v == v) or v < 0.0:
            raise ValueError(f"acknowledgedIrm.{f}={block[f]!r} must be a non-negative number")
        out[f] = v
    return out


def _swap_core_for(network: str) -> str:
    """Kairos SwapCore address on `network`, from SWAP_CORE_<NETWORK>. One deployment
    per chain shared by every market on it, so this is keyed by network rather than
    by market key. Empty until the launch deployment exists."""
    return os.environ.get(f"SWAP_CORE_{network.upper()}", "")


_GATE_SIDES = ("fixed", "floating")
_GATE_MODES = frozenset({"enforce", "observe"})


def _settlement_gate(cfg: Optional[dict], key: str, network: str, tenors) -> Optional[dict]:
    """An oracle entry's settlement-surcharge config, or None when it declares none.

    `cfg` is the entry's `settlementGate` block. OPT-IN and OFF by default: no
    block, or `enabled: false`, returns None and the adapter never runs the gate.

    `enabled: true` is a promise that the gate RUNS, so every input it needs is
    validated here and a gap raises at build — the oracle fails to start rather
    than posting a quote that silently skipped its size defence. The Kairos market
    ids are minted at market creation, so they are blank placeholders until launch;
    flipping `enabled` before filling them in is the mistake this catches.

    `mode` then says what running MEANS:

      "enforce" (default) — the charge is added to the posted quote.
      "observe"          — the charge is computed, logged and archived, but NOT
                           added. The quote is byte-identical to an ungated one.

    Observe exists because `enabled: false` short-circuits before any computation,
    so "off" teaches us nothing: there is no way to watch the gate against real
    pools before it starts moving quotes. It needs the SAME validated inputs as
    enforce — it reads the same pools and runs the same model — so it lives here as
    a mode rather than as a second enable flag that could drift from it.
    """
    if not cfg or not cfg.get("enabled", False):
        return None
    if not isinstance(cfg, dict):
        raise ValueError(f"settlementGate must be an object, got {type(cfg).__name__}")

    mode = str(cfg.get("mode", "enforce")).strip().lower()
    if mode not in _GATE_MODES:
        raise ValueError(
            f"oracle '{key}' settlementGate.mode is {mode!r} — "
            f"expected one of {sorted(_GATE_MODES)}"
        )

    swap_core = _swap_core_for(network)
    if not swap_core:
        raise ValueError(
            f"oracle '{key}' enables settlementGate but "
            f"SWAP_CORE_{network.upper()} is unset — refusing to price ungated"
        )
    ids = cfg.get("kairos_markets") or {}
    markets: Dict[str, Dict[int, str]] = {}
    for gate_side in _GATE_SIDES:
        column = ids.get(gate_side) or {}
        resolved = {}
        for d in tenors:
            mid = str(column.get(str(d), "")).strip()
            if not mid:
                raise ValueError(
                    f"oracle '{key}' enables settlementGate but has no "
                    f"kairos_markets.{gate_side} id for tenor {d}d"
                )
            resolved[int(d)] = mid
        markets[gate_side] = resolved

    # The rest of the manipulation group: Kairos markets this row does NOT quote but
    # which the SAME push on the underlying pays off in — the Aave supply markets
    # when pricing Aave borrow. They enter the duration-weighted budget only; their
    # own rows charge them. Tenors are read from each market's on-chain swapTerm, so
    # these are a flat id list.
    #
    # The key must be PRESENT when the gate is on, even as an empty list. An empty
    # list is a deliberate "this manipulation pays off nowhere else"; a missing key
    # would silently price the market as though it were alone, which is the exact
    # error the budget exists to fix.
    if "group_markets" not in cfg:
        raise ValueError(
            f"oracle '{key}' enables settlementGate without "
            "group_markets — declare every OTHER Kairos market the same "
            "manipulation pays off in (an empty list if genuinely none)"
        )
    group_cfg = cfg.get("group_markets") or {}
    group: Dict[str, tuple] = {}
    for gate_side in _GATE_SIDES:
        entries = group_cfg.get(gate_side)
        if entries is None:
            raise ValueError(
                f"oracle '{key}' group_markets is missing the "
                f"'{gate_side}' side (use [] if there are none)"
            )
        cleaned = [str(m).strip() for m in entries]
        if any(not m for m in cleaned):
            raise ValueError(
                f"oracle '{key}' has a blank id in "
                f"group_markets.{gate_side}"
            )
        # Both double-count guards below compare CASE-FOLDED. Kairos market ids are
        # bytes32 hex, so `0xAB…` and `0xab…` are the same market to the chain and
        # two different strings to Python — a hand-authored config that mixes casing
        # would walk straight through an exact-match check. Only the comparison is
        # normalized; the ids themselves are stored as authored, so nothing that
        # consumes them downstream changes.
        norm = [m.lower() for m in cleaned]
        quoted_norm = {v.lower() for v in markets[gate_side].values()}
        overlap = sorted({m for m, n in zip(cleaned, norm) if n in quoted_norm})
        if overlap:
            raise ValueError(
                f"oracle '{key}' lists {overlap} in BOTH "
                f"kairos_markets.{gate_side} and group_markets.{gate_side} — it "
                "would be counted twice in the duration budget"
            )
        # The same double-count, one step subtler: a REPEATED id inside this list.
        # `duration_weighted_collateral` sums per entry, so a duplicate adds its
        # depth to the budget twice, and a bigger budget means a SMALLER surcharge
        # on every tenor. The overlap check above catches the cross-list case and
        # missed this one; both inflate D, both under-charge, neither is visible in
        # any output.
        dupes = sorted({m for m, n in zip(cleaned, norm) if norm.count(n) > 1})
        if dupes:
            raise ValueError(
                f"oracle '{key}' repeats {dupes} in "
                f"group_markets.{gate_side} — each repeat counts again in the "
                "duration budget and shrinks the surcharge"
            )
        group[gate_side] = tuple(cleaned)

    return {
        "swap_core": swap_core,
        "mode": mode,
        "token_decimals": int(cfg.get("token_decimals", 6)),
        "cost_multiplier": float(cfg.get("cost_multiplier", 1.0)),
        "kairos_markets": markets,     # {"fixed"|"floating": {tenor_days: id}}
        "group_markets": group,        # {"fixed"|"floating": (id, …)}
    }


_LEAN_MODES = frozenset({"enforce", "observe"})


def _inventory_lean(cfg: Optional[dict], key: str, network: str, tenors,
                    gate: Optional[dict] = None, engine: str = "util_bucket") -> Optional[dict]:
    """An oracle entry's inventory-lean config, or None when it declares none.

    `cfg` is the entry's `inventoryLean` block. OPT-IN and OFF by default, like
    the gate, and independent of it: the lean names its own Kairos market pair
    per leaned tenor and reads those pools and books itself.

      "tenors"          — which of the entry's tenors are leaned (required, non-empty;
                          each must be one the entry quotes). The 1d bucket is not a
                          lean candidate (a one-day book carries no term to net).
      "kairos_markets"  — {"fixed"|"floating": {tenorDays: id}}, an id for every
                          leaned tenor on both sides. When the entry also has a gate,
                          a leaned tenor's ids must match the gate's.
      "mode"            — "enforce" (default): the lean moves the posted pair.
                          "observe": state and lean are computed and archived,
                          the posted sides are untouched.
      "slopeBpPerPct"   — price impact: bp of lean per 1% of the crowded pool
                          sold, default 10, at most 50. No ceiling on the lean
                          itself: a locked book leans slope × 100 bp.
      "token_decimals"  — the swap token's decimals, default 6.

    The earlier ladder keys (`kink`, `fractionAtKink`, `fractionAtLock`) are
    refused so a stale schedule fails at build rather than leaning by a rule
    that no longer exists. The lean is a term-book inventory control; the signal
    engine quotes the 1d bucket, which has no term to net, so it is refused.
    """
    if not cfg or not cfg.get("enabled", False):
        return None
    if not isinstance(cfg, dict):
        raise ValueError(f"inventoryLean must be an object, got {type(cfg).__name__}")
    if engine == "signal":
        raise ValueError(
            f"oracle '{key}' enables inventoryLean on the signal engine — the lean nets "
            "a term book, and the signal engine quotes the 1d bucket"
        )
    stale = sorted(k for k in ("kink", "fractionAtKink", "fractionAtLock") if k in cfg)
    if stale:
        raise ValueError(
            f"oracle '{key}' inventoryLean has {stale}: the width-fraction ladder was "
            "replaced by slopeBpPerPct (bp per 1% of the crowded pool)"
        )
    mode = str(cfg.get("mode", "enforce")).strip().lower()
    if mode not in _LEAN_MODES:
        raise ValueError(
            f"oracle '{key}' inventoryLean.mode is {mode!r} — expected one of {sorted(_LEAN_MODES)}"
        )
    swap_core = _swap_core_for(network)
    if not swap_core:
        raise ValueError(
            f"oracle '{key}' enables inventoryLean but SWAP_CORE_{network.upper()} is unset"
        )
    raw_tenors = cfg.get("tenors")
    if not isinstance(raw_tenors, list) or not raw_tenors:
        raise ValueError(
            f"oracle '{key}' enables inventoryLean without a non-empty tenors list"
        )
    quoted = {int(d) for d in tenors}
    lean_tenors = []
    for d in raw_tenors:
        if not isinstance(d, int) or isinstance(d, bool) or d not in quoted:
            raise ValueError(
                f"oracle '{key}' inventoryLean.tenors has {d!r}, which this entry "
                f"does not quote (tenors {sorted(quoted)})"
            )
        if d == 1:
            raise ValueError(f"oracle '{key}' inventoryLean.tenors includes 1d, which is not leaned")
        lean_tenors.append(d)
    if len(set(lean_tenors)) != len(lean_tenors):
        raise ValueError(f"oracle '{key}' inventoryLean.tenors repeats a tenor")

    ids = cfg.get("kairos_markets") or {}
    markets: Dict[str, Dict[int, str]] = {}
    for side in _GATE_SIDES:
        column = ids.get(side) or {}
        resolved = {}
        for d in lean_tenors:
            mid = str(column.get(str(d), "")).strip()
            if not mid:
                raise ValueError(
                    f"oracle '{key}' enables inventoryLean but has no "
                    f"kairos_markets.{side} id for tenor {d}d"
                )
            if gate is not None and gate["kairos_markets"][side].get(d, "").lower() != mid.lower():
                raise ValueError(
                    f"oracle '{key}' inventoryLean.kairos_markets.{side}[{d}] is {mid} but "
                    f"settlementGate names {gate['kairos_markets'][side].get(d)!r} for the "
                    "same market — the two must agree"
                )
            resolved[d] = mid
        markets[side] = resolved
    # The same id on both sides is the pair's other half named twice.
    for d in lean_tenors:
        if markets["fixed"][d].lower() == markets["floating"][d].lower():
            raise ValueError(
                f"oracle '{key}' inventoryLean names the same market on both sides of {d}d"
            )

    # Validated through the model's own dataclass so the config and the arithmetic
    # cannot disagree on what a legal slope is.
    from models.inventory_lean import LeanParams
    params = LeanParams(slope_bp_per_pct=float(cfg.get("slopeBpPerPct", 10.0)))
    return {
        "swap_core": swap_core,
        "mode": mode,
        "token_decimals": int(cfg.get("token_decimals", 6)),
        "tenors": tuple(lean_tenors),
        "kairos_markets": markets,     # {"fixed"|"floating": {tenor_days: id}}
        "params": {"slope_bp_per_pct": params.slope_bp_per_pct},
    }


_DISCOUNT_MODES = frozenset({"enforce", "observe"})


def _fee_discount(cfg: Optional[dict], key: str, lean: Optional[dict]) -> Optional[dict]:
    """An oracle entry's utilization-fee discount config, or None when it
    declares none (`cfg` is the entry's `feeDiscount` block). OPT-IN, OFF by
    default, and it rides on the inventory lean: the discount is sized per side
    from the pool the lean already reads, so an entry without an enabled lean
    cannot enable it.

      "mode"          — "observe" (default): the fee and the discount are computed
                        and archived per side, the posted sides are untouched.
                        "enforce": the discount is taken off each side's width.
                        Enforce is refused unless the lean is enforced on the
                        same entry — the discount cancels the contract's size
                        charge on the assumption that the lean prices the tilt.
      "shareOfPool"   — the bite the discount is sized for, the buy rate limit's
                        share of the pool, in (0, 1], default 0.25. Must equal the
                        limit's share once the limit is live.
      "tenors"        — which of the lean's tenors are discounted; default all.
    """
    if not cfg or not cfg.get("enabled", False):
        return None
    if not isinstance(cfg, dict):
        raise ValueError(f"feeDiscount must be an object, got {type(cfg).__name__}")
    if lean is None:
        raise ValueError(
            f"oracle '{key}' enables feeDiscount without an enabled inventoryLean — "
            "the discount is sized from the lean's pair read"
        )
    mode = str(cfg.get("mode", "observe")).strip().lower()
    if mode not in _DISCOUNT_MODES:
        raise ValueError(
            f"oracle '{key}' feeDiscount.mode is {mode!r} — expected one of {sorted(_DISCOUNT_MODES)}"
        )
    if mode == "enforce" and lean["mode"] != "enforce":
        raise ValueError(
            f"oracle '{key}' feeDiscount.mode is enforce but inventoryLean.mode is "
            f"{lean['mode']!r} — the discount is only enforced beside an enforced lean"
        )
    raw_tenors = cfg.get("tenors", list(lean["tenors"]))
    if not isinstance(raw_tenors, list) or not raw_tenors:
        raise ValueError(f"oracle '{key}' feeDiscount.tenors must be a non-empty list")
    tenors = []
    for d in raw_tenors:
        if not isinstance(d, int) or isinstance(d, bool) or d not in lean["tenors"]:
            raise ValueError(
                f"oracle '{key}' feeDiscount.tenors has {d!r}, which the lean does not "
                f"cover (lean tenors {list(lean['tenors'])})"
            )
        tenors.append(d)
    if len(set(tenors)) != len(tenors):
        raise ValueError(f"oracle '{key}' feeDiscount.tenors repeats a tenor")
    from models.utilization_fee import FeeDiscountParams
    params = FeeDiscountParams(share_of_pool=float(cfg.get("shareOfPool", 0.25)))
    return {"mode": mode, "tenors": tuple(tenors), "share_of_pool": params.share_of_pool}


def _validate_gate_groups(rows: List[dict]) -> None:
    """Every Kairos market one manipulation reaches must be in exactly one gate's
    quoted set, and every gate must see all of them.

    The surcharge splits ONE manipulation cost across the markets it pays off in:
    each charges its own share `C·mult/(D·T)`, and those shares sum to 1 only when
    every market in the group applies the rule against the SAME budget `D`. Two ways
    that breaks, both silent and both leaking in the attacker's favour:

      * a market is quoted by one row and listed in another row's `group_markets`,
        but that first row does not itself declare a gate — it opens notional and
        defends none of it, and the attacker keeps exactly the charge it would have
        made (`test_a_market_that_does_not_charge_leaks_exactly_what_it_would_have_charged`).
      * two rows in the same group disagree about who is in it, so they compute
        different `D` and the shares no longer sum to 1.

      * two rows read the same underlying pool but never name each other at all —
        the borrow-referenced and supply-referenced markets on one Aave reserve are
        one group, and shipping them as two halves each budget. Reachability cannot
        see this one: a market nobody listed is a market nobody checks.

    Checked ACROSS entries, which is why it cannot live in `_settlement_gate` —
    that sees one entry at a time. The handler calls it on the resolved entries of
    one event; only gated ones participate.
    """
    # No early return on a single gated row: one row that lists a group id NOBODY
    # quotes is precisely the leak — and it is the most likely shape of the mistake,
    # since it is what a half-finished rollout looks like.
    gated = [r for r in rows if r.get("settlement_gate")]
    quoted_by = {}                  # market id -> the row key that charges it
    for r in gated:
        for side_ids in r["settlement_gate"]["kairos_markets"].values():
            for mid in side_ids.values():
                # EXACTLY one owner. `setdefault` would keep the first and drop the
                # rest silently, which is the failure this function exists to stop:
                # two rows quoting one Kairos market both size a surcharge against a
                # budget that already counts it, so the market is defended twice on
                # paper and once in fact. It also makes the ownership map below a
                # coin flip — a group id could resolve to whichever row happened to
                # be listed first.
                prior = quoted_by.get(mid.lower())
                if prior is not None and prior != r["key"]:
                    raise ValueError(
                        f"Kairos market {mid} is quoted by BOTH "
                        f"'{prior}' and '{r['key']}'. Each market must be charged by "
                        "exactly one gated row — move it into group_markets on "
                        "whichever row does not quote it."
                    )
                quoted_by[mid.lower()] = r["key"]

    for r in gated:
        g = r["settlement_gate"]
        mine = {m.lower() for side in g["kairos_markets"].values() for m in side.values()}
        for gate_side, ids in g["group_markets"].items():
            for mid in ids:
                owner = quoted_by.get(mid.lower())
                if owner is None:
                    raise ValueError(
                        f"config.json: market '{r['key']}' lists {mid} in "
                        f"group_markets.{gate_side}, but no active gated market quotes "
                        "it — it would open attacker notional while defending none of "
                        "it, and the shortfall is silent"
                    )
                # …and the market that DOES quote it must see this row in return.
                theirs = next(x for x in gated if x["key"] == owner)
                theirs_group = {m.lower()
                                for ids2 in theirs["settlement_gate"]["group_markets"].values()
                                for m in ids2}
                theirs_quoted = {m.lower()
                                 for side in theirs["settlement_gate"]["kairos_markets"].values()
                                 for m in side.values()}
                if not mine <= (theirs_group | theirs_quoted):
                    raise ValueError(
                        f"'{r['key']}' counts {owner}'s markets in its "
                        f"budget but '{owner}' does not count all of "
                        f"'{r['key']}'s — the two compute different budgets, so their "
                        "shares of one manipulation no longer sum to 1"
                    )

    # …and rows reading the SAME underlying pool must count each other, whether or
    # not they said so. Everything above can only check ids that were LISTED: a row
    # naming nobody is invisible to it, and an empty `group_markets` is exactly the
    # shape a fresh config row ships in. One push on a reserve's utilization moves
    # its borrow rate and its supply rate together, so every Kairos market quoted off
    # either one is a single group — splitting them halves each budget and hands the
    # attacker one full manipulation cost.
    by_underlying: dict = {}
    for r in gated:
        by_underlying.setdefault(
            (r["market"], r["network"], r["marketId"].lower()), []
        ).append(r)

    for (protocol, network, mid), peers in by_underlying.items():
        if len(peers) < 2:
            continue
        for r in peers:
            g = r["settlement_gate"]
            counted = {m.lower() for ids in g["group_markets"].values() for m in ids}
            counted |= {m.lower() for side in g["kairos_markets"].values()
                        for m in side.values()}
            for other in peers:
                if other is r:
                    continue
                theirs = {m.lower()
                          for side in other["settlement_gate"]["kairos_markets"].values()
                          for m in side.values()}
                if not theirs <= counted:
                    raise ValueError(
                        f"'{r['key']}' and '{other['key']}' both read "
                        f"{protocol} {network} {mid}, so one manipulation pays off in "
                        f"both — but '{r['key']}' does not count "
                        f"{sorted(theirs - counted)} in its budget. Add them to "
                        f"group_markets; leaving them out silently halves the charge"
                    )

