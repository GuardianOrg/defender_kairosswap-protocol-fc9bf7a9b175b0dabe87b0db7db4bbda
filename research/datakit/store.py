"""Parquet storage with manifest provenance.

Layout per market (see registry.MarketConfig):
    data/<path>/raw/<dataset>.parquet      + <dataset>.manifest.json
    data/<path>/derived/<dataset>.parquet  + <dataset>.manifest.json

Type rules (consumers depend on these — see plan/handbook):
    uint256-ish columns → string (1e27 overflows uint64; consumers .astype(float64) as needed)
    block columns       → int64 (np.searchsorted downstream)
    floats              → float64
    timestamps          → timestamp[ns, UTC]

The manifest records exactly what produced the file: code version, when, block
range, row count, content hash, validation status, derivation version. That is
what makes a snapshot pinnable behind a published calibration artifact.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from .registry import RESEARCH_DIR

logger = logging.getLogger(__name__)


# ── Provenance helpers ───────────────────────────────────────────────────────


def code_version() -> str:
    """Short git sha of the repo, with +dirty if datakit/ or markets.toml changed."""
    try:
        sha = subprocess.run(
            ["git", "-C", str(RESEARCH_DIR), "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        dirty = subprocess.run(
            ["git", "-C", str(RESEARCH_DIR), "status", "--porcelain",
             "--", "datakit", "markets.toml"],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        return f"{sha}+dirty" if dirty else sha
    except Exception:
        return "unknown"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ── Parquet IO ───────────────────────────────────────────────────────────────


def dataset_path(base_dir: Path, dataset: str) -> Path:
    return base_dir / f"{dataset}.parquet"


def manifest_path(base_dir: Path, dataset: str) -> Path:
    return base_dir / f"{dataset}.manifest.json"


def read_dataset(base_dir: Path, dataset: str) -> pd.DataFrame:
    """Read a dataset; empty DataFrame if absent."""
    path = dataset_path(base_dir, dataset)
    if not path.exists():
        return pd.DataFrame()
    df = pq.read_table(path).to_pandas()
    logger.info(f"  Loaded {path.relative_to(RESEARCH_DIR)} ({len(df)} rows)")
    return df


def write_dataset(
    df: pd.DataFrame,
    base_dir: Path,
    dataset: str,
    schema: pa.Schema,
    market_key: str,
    *,
    head_block: int | None = None,
    derivation_version: str | None = None,
    invariants_passed: bool | None = None,
    notes: str | None = None,
) -> Path:
    """Write parquet (schema-enforced) + manifest sidecar."""
    base_dir.mkdir(parents=True, exist_ok=True)
    path = dataset_path(base_dir, dataset)

    df = df[[f.name for f in schema]]           # enforce schema column set/order
    table = pa.Table.from_pandas(df, schema=schema, preserve_index=False)
    # Atomic write: this same path is the mid-run checkpoint, so a kill during
    # write must never truncate the cache it exists to protect.
    tmp = path.with_suffix(".parquet.tmp")
    pq.write_table(table, tmp)
    os.replace(tmp, path)

    blocks = df["block_number"] if "block_number" in df.columns else df.get("start_block")
    manifest = {
        "dataset": dataset,
        "market": market_key,
        "layer": base_dir.name,                       # "raw" | "derived"
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "code_version": code_version(),
        "rows": len(df),
        "block_range": [int(blocks.min()), int(blocks.max())] if blocks is not None and len(df) else None,
        "head_block": head_block,
        "sha256": _sha256(path),
        "invariants_passed": invariants_passed,
    }
    if derivation_version is not None:
        manifest["derivation_version"] = derivation_version
    if notes:
        manifest["notes"] = notes
    mpath = manifest_path(base_dir, dataset)
    mtmp = mpath.with_suffix(".json.tmp")
    with open(mtmp, "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    os.replace(mtmp, mpath)

    logger.info(f"  Wrote {path.relative_to(RESEARCH_DIR)} ({len(df)} rows) + manifest")
    return path


def read_manifest(base_dir: Path, dataset: str) -> dict | None:
    path = manifest_path(base_dir, dataset)
    if not path.exists():
        return None
    with open(path) as f:
        return json.load(f)


# ── Merge policy ─────────────────────────────────────────────────────────────


def merge_cache_wins(
    cached: pd.DataFrame, new: pd.DataFrame, key: str = "block_number"
) -> pd.DataFrame:
    """Union on key; existing rows win on conflict (immutable historical facts)."""
    if cached.empty:
        combined = new
    elif new.empty:
        combined = cached
    else:
        combined = pd.concat([cached, new], ignore_index=True).drop_duplicates(
            subset=[key], keep="first"
        )
    if combined.empty:
        # Both empty (fresh market + every fetch failed/skipped): an empty
        # frame has no columns, so sort_values(key) would raise a bare KeyError.
        return combined
    return combined.sort_values(key).reset_index(drop=True)


# ── CSV export (human-readable sharing) ──────────────────────────────────────


def export_csv(df: pd.DataFrame, out_path: Path) -> Path:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(out_path, index=False)
    logger.info(f"  Exported {out_path} ({len(df)} rows)")
    return out_path
