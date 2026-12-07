"""Tests for `output.archive.archive_run` — the best-effort S3 run archive.

Three invariants: disabled-by-default (no bucket env → no-op), never raises
(an S3 failure logs and returns None), and the payload survives serialization
including uint256-sized ints and non-JSON-native objects.
"""

import json

import pytest

import output.archive as archive_mod
from output.archive import archive_run


class _FakeS3:
    def __init__(self, fail=False):
        self.fail = fail
        self.puts = []

    def put_object(self, *, Bucket, Key, Body, ContentType):
        if self.fail:
            raise ConnectionError("s3 unreachable")
        self.puts.append({"Bucket": Bucket, "Key": Key, "Body": Body, "ContentType": ContentType})


@pytest.fixture(autouse=True)
def _reset_module_state(monkeypatch):
    """Each test gets a clean client cache / disabled-log latch and no bucket."""
    monkeypatch.setattr(archive_mod, "_s3_client", None)
    monkeypatch.setattr(archive_mod, "_disabled_logged", False)
    monkeypatch.delenv("RUN_ARCHIVE_BUCKET", raising=False)
    monkeypatch.delenv("ENVIRONMENT", raising=False)


def _enable(monkeypatch, fake):
    monkeypatch.setenv("RUN_ARCHIVE_BUCKET", "kairos-victory-runs")
    monkeypatch.setattr(archive_mod, "_s3_client", fake)


def test_disabled_without_bucket_env():
    assert archive_run("base-aaveUsdcBorrow", {"anchor_block": 100}) is None


def test_writes_one_object_with_env_market_date_anchor_key(monkeypatch):
    fake = _FakeS3()
    _enable(monkeypatch, fake)
    monkeypatch.setenv("ENVIRONMENT", "dev")
    key = archive_run("base-aaveUsdcBorrow", {"anchor_block": 12345, "u_incept": 0.9})
    assert key is not None
    assert len(fake.puts) == 1
    put = fake.puts[0]
    assert put["Bucket"] == "kairos-victory-runs"
    assert put["Key"] == key
    assert key.startswith("victory_runs/dev/base-aaveUsdcBorrow/")
    assert key.endswith("_12345.json")
    assert put["ContentType"] == "application/json"
    body = json.loads(put["Body"].decode())
    assert body["anchor_block"] == 12345
    assert body["u_incept"] == 0.9


def test_uint256_samples_and_odd_objects_serialize(monkeypatch):
    fake = _FakeS3()
    _enable(monkeypatch, fake)
    payload = {
        "anchor_block": 1,
        "samples": [[22_000_000, 2**200, 10**30]],   # uint256-scale ints
        "irm": object(),                             # non-JSON-native → default=str
    }
    key = archive_run("m", payload)
    assert key is not None
    body = json.loads(fake.puts[0]["Body"].decode())
    assert body["samples"][0][1] == 2**200


def test_s3_failure_never_raises(monkeypatch):
    _enable(monkeypatch, _FakeS3(fail=True))
    assert archive_run("m", {"anchor_block": 1}) is None


def test_missing_anchor_block_defaults_to_zero(monkeypatch):
    fake = _FakeS3()
    _enable(monkeypatch, fake)
    key = archive_run("m", {"note": "skip tick, no quorum provenance"})
    assert key.endswith("_0.json")


def test_environments_write_to_distinct_prefixes(monkeypatch):
    """dev and prod share one bucket — their records must never interleave."""
    fake = _FakeS3()
    _enable(monkeypatch, fake)
    monkeypatch.setenv("ENVIRONMENT", "prod")
    prod_key = archive_run("m", {"anchor_block": 1})
    monkeypatch.setenv("ENVIRONMENT", "dev")
    dev_key = archive_run("m", {"anchor_block": 1})
    assert prod_key.startswith("victory_runs/prod/")
    assert dev_key.startswith("victory_runs/dev/")
    monkeypatch.delenv("ENVIRONMENT")
    assert archive_run("m", {"anchor_block": 1}).startswith("victory_runs/local/")
