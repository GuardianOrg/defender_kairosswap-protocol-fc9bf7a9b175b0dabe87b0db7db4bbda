"""Shared RPC layer: retry semantics, chunked/bisecting getLogs, error classifiers.

  - 429 / rate-limit → exponential backoff retry
  - "execution reverted" → immediate raise (deterministic; retrying is useless)
  - other errors → immediate raise by default; retry_all=True retries them too
    (used by the regime builder, which prefers robustness over fail-fast)
  - eth_getLogs over too-wide ranges (QuickNode HTTP 413 etc.) → auto-bisect
"""

from __future__ import annotations

import logging
import time

from web3 import Web3

logger = logging.getLogger(__name__)

LOG_CHUNK_BLOCKS = 10_000   # QuickNode caps getLogs range ~10k; wider auto-bisects


# ── Error classifiers ────────────────────────────────────────────────────────


def is_rate_limit(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "429" in msg or "too many requests" in msg or "rate limit" in msg


def is_revert(exc: Exception) -> bool:
    return "execution reverted" in str(exc).lower()


def is_not_deployed(exc: Exception) -> bool:
    """Empty return data — the contract has no code at this block yet."""
    m = str(exc).lower()
    return "could not decode" in m or "return data: b''" in m


def is_range_too_large(exc: Exception) -> bool:
    m = str(exc).lower()
    return (
        "413" in m
        or "too large" in m
        or ("range" in m and ("exceed" in m or "limit" in m or "wide" in m))
        or "response size" in m
        or "query returned more than" in m
    )


# ── Retry ────────────────────────────────────────────────────────────────────


def call_with_retry(fn, retries: int = 6, base_delay: float = 0.5, retry_all: bool = False):
    last: Exception | None = None
    for i in range(retries):
        try:
            return fn()
        except Exception as e:
            last = e
            if is_revert(e):
                raise                       # deterministic — never retry
            if is_rate_limit(e):
                time.sleep(base_delay * (2 ** i))
                continue
            if retry_all:
                time.sleep(base_delay * (2 ** i))
                continue
            raise
    assert last is not None
    raise last


# ── RPC session ──────────────────────────────────────────────────────────────


class Rpc:
    """One Web3/requests.Session shared across ThreadPoolExecutor workers.

    requests.Session is not documented thread-safe, but urllib3's underlying
    connection pool is. If flaky-run debugging ever points here, split to a
    session per thread before suspecting the chain.
    """

    def __init__(self, url: str):
        self.w3 = Web3(Web3.HTTPProvider(url))

    def head_block(self) -> int:
        return call_with_retry(lambda: self.w3.eth.block_number)

    def block_timestamp(self, block: int, retry_all: bool = False) -> int:
        return call_with_retry(
            lambda: self.w3.eth.get_block(block)["timestamp"], retry_all=retry_all
        )

    def contract(self, address: str, abi: list):
        return self.w3.eth.contract(address=Web3.to_checksum_address(address), abi=abi)

    def get_logs_chunked(
        self,
        address: str,
        topics: list,
        from_block: int,
        to_block: int,
        chunk: int = LOG_CHUNK_BLOCKS,
        min_chunk: int = 256,
    ) -> list:
        """Fetch logs across [from_block, to_block], auto-bisecting on range errors."""
        out = []
        addr_cs = Web3.to_checksum_address(address)
        stack: list[tuple[int, int]] = []
        start = from_block
        while start <= to_block:
            end = min(start + chunk - 1, to_block)
            stack.append((start, end))
            start = end + 1

        while stack:
            s, e = stack.pop()
            try:
                logs = call_with_retry(
                    lambda s=s, e=e: self.w3.eth.get_logs(
                        {"address": addr_cs, "topics": topics, "fromBlock": s, "toBlock": e}
                    ),
                    retry_all=True,
                )
            except Exception as exc:
                if is_range_too_large(exc) and (e - s) >= min_chunk:
                    mid = (s + e) // 2
                    stack.append((mid + 1, e))
                    stack.append((s, mid))
                    continue
                raise
            out.extend(logs)
        out.sort(key=lambda log: (log["blockNumber"], log["logIndex"]))
        return out


def pad_addr_topic(addr: str) -> str:
    """Left-pad an address to a 32-byte log topic."""
    return "0x" + Web3.to_checksum_address(addr).lower()[2:].rjust(64, "0")
