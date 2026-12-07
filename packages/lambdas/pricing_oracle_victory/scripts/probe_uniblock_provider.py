#!/usr/bin/env python3
"""
Verify a Uniblock upstream pin before deploying it.

Uniblock is an aggregator: `?provider=` pins which upstream serves a request.
A pin is only real if Uniblock honours the parameter, and only useful if the
pinned upstream serves everything a pricing tick reads. This script checks
both, against the QuikNode primary as the reference:

  1. SENTINEL  a request pinned to a nonexistent upstream must be REJECTED.
               If it succeeds, `provider=` is being ignored and no pin is real.
  2. HEAD      eth_blockNumber on the pinned route.
  3. HEADER    eth_getBlockByNumber at the anchor (2nd-highest head −
               confirmations); hash must match QuikNode.
  4. CALL      eth_call at the anchor (USDC totalSupply); bytes must match.
  5. DEPTH     eth_call at the far end of the 24h window the tick reads —
               a non-archive upstream fails here, and so would the tick.

Usage:
    python scripts/probe_uniblock_provider.py --network mainnet             # configured pin
    python scripts/probe_uniblock_provider.py --network base --provider Dwellir

Exits non-zero on any BLOCK. Needs a real UNIBLOCK_API_KEY (env or Secrets
Manager) and ETH_NODE_URL_<NET> for the QuikNode reference.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import requests

LAMBDA_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(LAMBDA_DIR))

import config as cfg  # noqa: E402
from data.aave_live import AAVE_DEPLOYMENTS  # noqa: E402
from rpc import _redact  # noqa: E402

_TIMEOUT = 20
_SEL_TOTAL_SUPPLY = "0x18160ddd"
_SENTINEL = "NoSuchUpstreamKairosProbe"
_DEPTH_HOURS = 24


class Rpc:
    def __init__(self, url: str, headers: dict | None = None):
        self.url = url
        self.headers = {"Content-Type": "application/json", **(headers or {})}

    def call(self, method: str, params: list):
        """Return (result, error): `error` is a string for HTTP or JSON-RPC
        failures, None on success."""
        result, err, _kind, _status = self.call_ex(method, params)
        return result, err

    def call_ex(self, method: str, params: list):
        """Like call, plus the failure shape: (result, error, kind, http_status)
        with kind in {None, "transport", "http", "body", "rpc"}. The sentinel
        needs the shape — only a deliberate rejection proves the pin is
        honoured; a timeout or a 429 proves nothing."""
        try:
            r = requests.post(self.url, json={"jsonrpc": "2.0", "id": 1,
                                              "method": method, "params": params},
                              headers=self.headers, timeout=_TIMEOUT)
        except requests.RequestException as e:
            return None, f"transport: {e.__class__.__name__}", "transport", None
        if r.status_code != 200:
            return None, f"HTTP {r.status_code}: {r.text[:160]}", "http", r.status_code
        try:
            body = r.json()
        except ValueError:
            return None, f"non-JSON body: {r.text[:160]}", "body", 200
        if "error" in body:
            return None, f"JSON-RPC error: {body['error']}", "rpc", 200
        return body.get("result"), None, None, 200


# HTTP statuses that mean "your request is malformed" — Uniblock answers an
# unknown `provider=` with a 400. Auth (401/403), rate-limit (429) and server
# (5xx) failures say nothing about the pin and are treated as inconclusive.
_REJECT_STATUSES = (400, 404, 422)


def sentinel_verdict(err, kind, status) -> tuple:
    """(ok, detail) for the sentinel request. ok only on an explicit rejection
    of the nonexistent upstream: a 4xx request error, or a JSON-RPC error whose
    message names the provider. Success, or any other failure, is not ok."""
    if kind is None:
        return False, f"provider={_SENTINEL} SUCCEEDED — provider= is being ignored"
    if kind == "http" and status in _REJECT_STATUSES:
        return True, f"provider={_SENTINEL} rejected ({err})"
    if kind == "rpc" and "provider" in err.lower():
        return True, f"provider={_SENTINEL} rejected ({err})"
    return False, (f"INCONCLUSIVE — {err}; this says nothing about the pin, "
                   "rerun when the endpoint is healthy")


def _report(tag: str, ok: bool, detail: str) -> bool:
    print(f"{'OK   ' if ok else 'BLOCK'} {tag:<8} {detail}")
    return ok


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--network", required=True, choices=sorted(cfg.NETWORKS))
    ap.add_argument("--provider", default=None,
                    help="upstream to pin (default: the configured pin for --network)")
    args = ap.parse_args()
    net = args.network

    key = cfg._uniblock_key()
    if not key:
        print("BLOCK key      UNIBLOCK_API_KEY is not set (env or Secrets Manager)")
        return 2
    headers = {"X-API-KEY": key}

    pin = args.provider if args.provider is not None else cfg.uniblock_provider_for(net)
    why = cfg.uniblock_pin_refusal(pin)
    if why:
        print(f"BLOCK pin      {pin!r}: {why}")
        return 2
    if not pin:
        print("BLOCK pin      no pin configured — auto-routing is not independent of "
              "our other providers; pass --provider or set config.json uniblock_provider")
        return 2

    chain_id = cfg.NETWORKS[net]["chain_id"]
    base = f"https://api.uniblock.dev/uni/v1/json-rpc?chainId={chain_id}"
    pinned = Rpc(f"{base}&provider={pin}", headers)
    sentinel = Rpc(f"{base}&provider={_SENTINEL}", headers)
    ref = Rpc(cfg.get_rpc_url(net))
    print(f"network {net} (chainId {chain_id})  pin {pin}  reference {_redact(ref.url)}")

    ok = True

    # 1. sentinel — the pin parameter must be honoured. Only an explicit
    #    rejection counts; a timeout/429/5xx is inconclusive and blocks.
    _res, err, kind, status = sentinel.call_ex("eth_blockNumber", [])
    good, detail = sentinel_verdict(err, kind, status)
    _report("sentinel", good, detail)
    if not good:
        return 1

    # 2. heads
    res, err = pinned.call("eth_blockNumber", [])
    if err:
        _report("head", False, f"pinned route: {err}")
        return 1
    head_pin = int(res, 16)
    res, err = ref.call("eth_blockNumber", [])
    if err:
        _report("head", False, f"reference: {err}")
        return 1
    head_ref = int(res, 16)
    _report("head", True, f"pinned {head_pin}, reference {head_ref}")

    # 3. anchor header
    confirmations = cfg.confirmations_for(net)
    anchor = min(head_pin, head_ref) - confirmations
    hdr_pin, err_p = pinned.call("eth_getBlockByNumber", [hex(anchor), False])
    hdr_ref, err_r = ref.call("eth_getBlockByNumber", [hex(anchor), False])
    if err_p or err_r or not hdr_pin or not hdr_ref:
        ok &= _report("header", False, f"anchor {anchor}: pinned {err_p or 'ok'}, reference {err_r or 'ok'}")
    else:
        same = hdr_pin["hash"] == hdr_ref["hash"] and hdr_pin["timestamp"] == hdr_ref["timestamp"]
        ok &= _report("header", same,
                      f"anchor {anchor} hash {hdr_pin['hash'][:12]}… "
                      + ("matches reference" if same else f"≠ reference {hdr_ref['hash'][:12]}…"))

    # 4/5. eth_call at the anchor and at the far end of the 24h window
    usdc = cfg.NETWORKS[net].get("assets", {}).get("usdc", "")
    if not (usdc.startswith("0x") and len(usdc) == 42):
        ok &= _report("call", False, f"no USDC address for {net} in config.json assets")
    else:
        bph = AAVE_DEPLOYMENTS.get(net, {}).get("blocks_per_hour", 300)
        for tag, block in (("call", anchor), ("depth", anchor - _DEPTH_HOURS * bph)):
            tx = {"to": usdc, "data": _SEL_TOTAL_SUPPLY}
            r_pin, e_pin = pinned.call("eth_call", [tx, hex(block)])
            r_ref, e_ref = ref.call("eth_call", [tx, hex(block)])
            if e_pin or e_ref:
                ok &= _report(tag, False, f"block {block}: pinned {e_pin or 'ok'}, reference {e_ref or 'ok'}")
            else:
                ok &= _report(tag, r_pin == r_ref,
                              f"block {block} USDC totalSupply "
                              + ("byte-identical" if r_pin == r_ref else f"MISMATCH {r_pin} vs {r_ref}"))

    print("PASS — pin is real and serves every read the tick needs" if ok
          else "FAIL — do not deploy this pin")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
