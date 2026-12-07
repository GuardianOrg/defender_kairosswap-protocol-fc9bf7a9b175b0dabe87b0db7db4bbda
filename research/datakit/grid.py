"""Sampling-grid math: lookback → block range, grid snapping, floor clamp.

All grid blocks are absolute multiples of the interval, so every run produces
the same block numbers and incremental caches always line up.
"""

from __future__ import annotations


def snap_floor_up(floor_block: int, interval: int) -> int:
    """Round a floor block UP to the next grid block."""
    return floor_block + (-floor_block % interval)


def block_range(
    head_block: int,
    lookback_days: int | None,
    end_days_ago: int,
    blocks_per_day: int,
    interval: int,
    floor_block: int | None = None,
) -> tuple[int, int]:
    """Return (start_block, end_block), both snapped to the grid.

    lookback_days=None means full history: start at floor_block (the market's
    listing block). With both set, the start is the later of the two —
    over-long lookbacks are deliberately free.
    """
    raw_end = head_block - (end_days_ago * blocks_per_day)
    end_block = raw_end - (raw_end % interval)
    if lookback_days is None:
        if floor_block is None:
            raise ValueError("need lookback_days or floor_block (listing_block) to bound the scan")
        return snap_floor_up(floor_block, interval), end_block
    raw_start = raw_end - (lookback_days * blocks_per_day)
    start_block = raw_start - (raw_start % interval)
    if floor_block is not None:
        floor = snap_floor_up(floor_block, interval)
        if start_block < floor:
            start_block = floor
    return start_block, end_block


def grid_blocks(start_block: int, end_block: int, interval: int) -> list[int]:
    """Grid samples in [start_block, end_block) — end exclusive ON PURPOSE.

    The raw store is append-only (cache wins on conflict), so a row sampled
    from a block that later reorgs would never heal. Excluding the newest
    grid block keeps every sampled block at least one full interval behind
    head — far past mainnet finality — at the cost of the tip being one
    interval (~1h) stale. The next run's window advances past it, so nothing
    is ever skipped, only deferred.
    """
    return list(range(start_block, end_block, interval))
