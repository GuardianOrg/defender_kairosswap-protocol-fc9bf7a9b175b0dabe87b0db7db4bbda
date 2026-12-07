"""datakit CLI.

Run from the research/ directory (or with research/ on PYTHONPATH):

    python -m datakit fetch aave_mainnet_usdc [--dataset indices_1h] [--lookback-days N]
    python -m datakit derive aave_mainnet_usdc
    python -m datakit validate --all
    python -m datakit export-csv morpho_mainnet_cbbtc_usdc
    python -m datakit status

Markets are addressed by registry key (aave_mainnet_usdc) or data path
(aave/mainnet/usdc) — see research/markets.toml.
"""

from __future__ import annotations

import argparse
import logging
import sys

from . import protocols, store
from .registry import get_market, load_markets


def _markets_from(args) -> list:
    if getattr(args, "all", False):
        return list(load_markets().values())
    if not args.market:
        print("error: give a market key/path or --all", file=sys.stderr)
        raise SystemExit(2)
    return [get_market(args.market)]


def _per_market(args, fn) -> int:
    """Run fn(market) for each selected market; a failure in one market never
    stops the others. Exit code is nonzero if anything failed."""
    exit_code = 0
    for market in _markets_from(args):
        try:
            fn(market)
        except KeyError as e:
            print(f"{market.key}: {e.args[0] if e.args else e} — "
                  f"skipping (dataset names are per-protocol; see status)", file=sys.stderr)
            exit_code = 2
        except Exception as e:
            print(f"{market.key}: FAILED — {e}", file=sys.stderr)
            exit_code = 1
    return exit_code


def cmd_fetch(args) -> int:
    had_errors = []

    def run(market):
        mod = protocols.for_market(market)
        results = mod.fetch(
            market, args.dataset,
            lookback_days=args.lookback_days,
            end_days_ago=args.end_days_ago,
            max_workers=args.max_workers,
        )
        for r in results:
            print(f"{market.key}/{r.dataset}: {r.rows} rows "
                  f"({r.fetched} fetched, {r.errors} errors, {r.skipped_pre_market} pre-market)")
        if any(r.errors for r in results):
            had_errors.append(market.key)

    code = _per_market(args, run)
    return code or (1 if had_errors else 0)


def cmd_derive(args) -> int:
    def run(market):
        mod = protocols.for_market(market)
        for ds in mod.derive(market, args.dataset):
            print(f"{market.key}/{ds}: derived")
    return _per_market(args, run)


def cmd_validate(args) -> int:
    def run(market):
        mod = protocols.for_market(market)
        validated = mod.validate_stored(market)
        for ds in validated:
            print(f"{market.key}/{ds}: OK")
        if not validated:
            print(f"{market.key}: no datasets on disk — nothing validated")
    return _per_market(args, run)


def cmd_export_csv(args) -> int:
    def run(market):
        mod = protocols.for_market(market)
        for path in mod.export_csv(market):
            print(path)
    return _per_market(args, run)


def cmd_status(args) -> int:
    markets = [get_market(args.market)] if args.market else list(load_markets().values())
    for market in markets:
        mod = protocols.for_market(market)
        print(f"{market.key}  ({market.protocol} · {market.network.name} · {market.path})")
        for layer_dir, names, label in (
            (market.raw_dir, mod.RAW_DATASETS, "raw"),
            (market.derived_dir, mod.DERIVED_DATASETS, "derived"),
        ):
            for ds in names:
                m = store.read_manifest(layer_dir, ds)
                if m is None:
                    print(f"  {label}/{ds}: — (not built)")
                    continue
                rng = m.get("block_range") or ["?", "?"]
                extra = f", derivation {m['derivation_version']}" if "derivation_version" in m else ""
                flag = "" if m.get("invariants_passed") else "  ⚠ UNVALIDATED"
                print(f"  {label}/{ds}: {m['rows']} rows, blocks {rng[0]}..{rng[1]}, "
                      f"generated {m['generated_at']} by {m['code_version']}{extra}{flag}")
    return 0


def main() -> int:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")

    p = argparse.ArgumentParser(prog="datakit", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    def add_market_arg(sp):
        sp.add_argument("market", nargs="?", default=None,
                        help="registry key or data path (see markets.toml)")
        sp.add_argument("--all", action="store_true", help="run for every registered market")

    sp = sub.add_parser("fetch", help="fetch raw datasets from RPC (incremental)")
    add_market_arg(sp)
    sp.add_argument("--dataset", help="one dataset only (default: all raw datasets)")
    sp.add_argument("--lookback-days", type=int, default=None,
                    help="limit the fetch window (default: full history since listing_block)")
    sp.add_argument("--end-days-ago", type=int, default=0)
    sp.add_argument("--max-workers", type=int, default=16)
    sp.set_defaults(fn=cmd_fetch)

    sp = sub.add_parser("derive", help="rebuild derived datasets from raw")
    add_market_arg(sp)
    sp.add_argument("--dataset", help="one derived dataset only")
    sp.set_defaults(fn=cmd_derive)

    sp = sub.add_parser("validate", help="re-run invariants on stored datasets")
    add_market_arg(sp)
    sp.set_defaults(fn=cmd_validate)

    sp = sub.add_parser("export-csv", help="write human-readable CSV exports next to the parquet")
    add_market_arg(sp)
    sp.set_defaults(fn=cmd_export_csv)

    sp = sub.add_parser("status", help="datasets, ranges, provenance per market")
    sp.add_argument("market", nargs="?")
    sp.set_defaults(fn=cmd_status)

    args = p.parse_args()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
