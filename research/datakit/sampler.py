"""Grid sampling orchestration: cache-aware concurrent per-block fetch.

The loop every raw grid dataset shares: compute block range → diff against the
cached parquet → fetch missing blocks concurrently → merge (cache wins) →
validate → write with manifest. Per-block logic and invariants come from the
protocol modules.
"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from typing import Callable

import pandas as pd
import pyarrow as pa

from . import grid, store, validate
from .chain import Rpc
from .registry import MarketConfig

logger = logging.getLogger(__name__)

# Sentinel: block predates the market — an expected skip, not an RPC failure.
PRE_MARKET = object()


@dataclass
class FetchResult:
    dataset: str
    rows: int
    fetched: int
    errors: int
    skipped_pre_market: int
    total_blocks: int

    @property
    def failure_rate(self) -> float:
        return self.errors / self.total_blocks if self.total_blocks else 0.0


def sample_grid(
    rpc: Rpc,
    market: MarketConfig,
    dataset: str,
    fetch_block: Callable[[int], dict | object | None],
    schema: pa.Schema,
    checks: list[validate.Check],
    *,
    lookback_days: int | None = None,
    end_days_ago: int = 0,
    max_workers: int = 16,
    floor_block: int | None = None,
    progress_every: int = 200,
    checkpoint_every: int = 2000,
) -> FetchResult:
    """fetch_block(block) → record dict, PRE_MARKET, or None (RPC failure)."""
    head = rpc.head_block()
    start, end = grid.block_range(
        head_block=head,
        lookback_days=lookback_days if lookback_days is not None else market.lookback_days,
        end_days_ago=end_days_ago,
        blocks_per_day=market.network.blocks_per_day,
        interval=market.grid_interval_blocks,
        floor_block=floor_block,
    )

    cached = store.read_dataset(market.raw_dir, dataset)
    cached_blocks: set[int] = set(cached["block_number"].values) if not cached.empty else set()
    blocks = grid.grid_blocks(start, end, market.grid_interval_blocks)
    needed = [b for b in blocks if b not in cached_blocks]

    logger.info(
        f"{market.key}/{dataset}: {len(blocks)} grid blocks, {len(needed)} to fetch, "
        f"{len(cached_blocks)} cached (blocks {start}..{end}, end-exclusive)"
    )

    records: list[dict] = []
    errors = 0
    skipped = 0
    if needed:
        with ThreadPoolExecutor(max_workers=max_workers) as ex:
            futures = {ex.submit(fetch_block, b): b for b in needed}
            for i, fut in enumerate(as_completed(futures), start=1):
                rec = fut.result()
                if rec is None:
                    errors += 1
                elif rec is PRE_MARKET:
                    skipped += 1
                else:
                    records.append(rec)
                if progress_every and i % progress_every == 0:
                    logger.info(
                        f"  {i}/{len(needed)} ({i / len(needed) * 100:.1f}%) — "
                        f"{errors} errors, {skipped} pre-market skips"
                    )
                # Checkpoint: persist progress so a killed run resumes instead
                # of restarting. Unvalidated on purpose — partial data has grid
                # holes; the final write below validates the complete set.
                if checkpoint_every and i % checkpoint_every == 0 and records:
                    store.write_dataset(
                        store.merge_cache_wins(cached, pd.DataFrame(records)),
                        market.raw_dir, dataset, schema, market.key,
                        head_block=head, invariants_passed=False,
                        notes="checkpoint (partial, unvalidated)",
                    )
        if errors or skipped:
            logger.info(f"  {errors} failed (RPC), {skipped} skipped (pre-market)")

    new_df = pd.DataFrame(records)
    combined = store.merge_cache_wins(cached, new_df)
    if combined.empty:
        logger.warning(
            f"{market.key}/{dataset}: nothing to save "
            f"({errors} RPC failures, {skipped} pre-market skips of {len(needed)} needed) — "
            "if all calls failed, check the RPC endpoint (archive access?)"
        )
        return FetchResult(dataset, 0, 0, errors, skipped, len(blocks))

    if errors:
        # Residual RPC failures leave grid holes, so the gapless invariant
        # cannot pass. Persist the work anyway (unvalidated) — a re-run only
        # fetches the missing blocks and then validates the complete set.
        store.write_dataset(
            combined, market.raw_dir, dataset, schema, market.key,
            head_block=head, invariants_passed=False,
            notes=f"partial: {errors} blocks failed — re-run fetch to fill, then validate",
        )
        logger.warning(
            f"{market.key}/{dataset}: saved UNVALIDATED with {errors} missing blocks — "
            "re-run fetch to fill the holes"
        )
        return FetchResult(dataset, len(combined), len(records), errors, skipped, len(blocks))

    validate.run_checks(combined, checks, context=f"{market.key}/{dataset}")
    store.write_dataset(
        combined, market.raw_dir, dataset, schema, market.key,
        head_block=head, invariants_passed=True,
    )
    return FetchResult(dataset, len(combined), len(records), errors, skipped, len(blocks))
