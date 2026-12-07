"""Invariant validation: shared checks + a runner.

Per-dataset checks are declared next to each dataset's schema in the protocol
modules; this module provides the runner and the generic checks. Validation
failures raise — bad data must never be saved (the merge policy is cache-wins,
so a bad row could otherwise never be healed by refetching).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

import pandas as pd


class DataValidationError(ValueError):
    pass


@dataclass(frozen=True)
class Check:
    name: str
    fn: Callable[[pd.DataFrame], list[str]]   # returns violation messages (empty = pass)


def run_checks(df: pd.DataFrame, checks: list[Check], context: str) -> None:
    """Run all checks; raise with every violation listed (not just the first)."""
    violations: list[str] = []
    for check in checks:
        try:
            violations.extend(f"[{check.name}] {msg}" for msg in check.fn(df))
        except Exception as e:  # a broken check is itself a violation
            violations.append(f"[{check.name}] check crashed: {e}")
    if violations:
        detail = "\n  ".join(violations)
        raise DataValidationError(f"{context}: {len(violations)} violation(s):\n  {detail}")


# ── Generic checks ───────────────────────────────────────────────────────────


def no_nulls() -> Check:
    def fn(df: pd.DataFrame) -> list[str]:
        counts = df.isna().sum()
        bad = counts[counts > 0]
        return [f"{col}: {n} nulls" for col, n in bad.items()]
    return Check("no_nulls", fn)


def gapless_grid(interval: int, key: str = "block_number") -> Check:
    def fn(df: pd.DataFrame) -> list[str]:
        if len(df) < 2:
            return []
        steps = df[key].diff().dropna()
        bad = steps[steps != interval]
        if bad.empty:
            return []
        return [f"{len(bad)} grid steps != {interval} (first at index {bad.index[0]})"]
    return Check(f"gapless_grid[{interval}]", fn)


def monotone_uint_column(col: str, minimum: int) -> Check:
    """For cumulative indices stored as decimal strings: ≥ minimum, non-decreasing."""
    def fn(df: pd.DataFrame) -> list[str]:
        if col not in df.columns:
            return [f"column {col} missing"]
        vals = [int(v) for v in df[col]]
        blocks = df["block_number"].tolist()
        out = []
        low = [b for b, v in zip(blocks, vals) if v < minimum]
        if low:
            out.append(f"{col} < {minimum} at blocks {low[:5]}")
        dec = [blocks[i] for i in range(1, len(vals)) if vals[i] < vals[i - 1]]
        if dec:
            out.append(f"{col} decreases at blocks {dec[:5]}")
        return out
    return Check(f"monotone[{col}]", fn)


def bounded_float(col: str, lo: float, hi: float) -> Check:
    """Values of `col` must lie in [lo, hi].

    Locates offenders by whichever block column the dataset keys on — grid
    datasets use `block_number`, timeline datasets (irm_regimes,
    reserve_factors) use `start_block` — falling back to the row index.
    """
    def fn(df: pd.DataFrame) -> list[str]:
        mask = (df[col] < lo) | (df[col] > hi)
        if not mask.any():
            return []
        key = next((c for c in ("block_number", "start_block") if c in df.columns), None)
        where = df.loc[mask, key].tolist() if key else df.index[mask].tolist()
        label = "blocks" if key else "rows"
        return [f"{col} outside [{lo}, {hi}] at {label} {where[:5]}"]
    return Check(f"bounded[{col}]", fn)


def one_way_switch(col: str, before: str, after: str) -> Check:
    """Column may switch value before→after exactly once, never back."""
    def fn(df: pd.DataFrame) -> list[str]:
        flapped = []
        seen_after = False
        for b, s in zip(df["block_number"], df[col]):
            if s == after:
                seen_after = True
            elif seen_after:
                flapped.append(b)
        if flapped:
            return [f"{col} reverts to {before!r} after {after!r} at blocks {flapped[:5]}"]
        return []
    return Check(f"one_way[{col}]", fn)


def contiguous_ranges(start_col: str = "start_block", end_col: str = "end_block") -> Check:
    """Regime tables: ranges non-overlapping and contiguous (next start = prev end + 1)."""
    def fn(df: pd.DataFrame) -> list[str]:
        out = []
        starts = df[start_col].tolist()
        ends = df[end_col].tolist()
        for i in range(1, len(starts)):
            if starts[i] != ends[i - 1] + 1:
                out.append(f"row {i}: start {starts[i]} != prev end {ends[i - 1]} + 1")
        return out[:5]
    return Check("contiguous_ranges", fn)
