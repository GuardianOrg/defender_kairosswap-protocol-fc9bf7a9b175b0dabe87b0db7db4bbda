"""A table must record what data it was calibrated from.

Without this a table states WHAT the numbers are but not WHERE they came from,
so two tables that disagree give no way to tell whether the data moved or the
code did — and that is not hypothetical: the currently-shipped Aave table was
calibrated on 2026-06-19 from a panel that has since been refetched twice, and
its origin is now unrecoverable. That is the gap these pin closed.

The manifest is deliberately kept OUT of `content_hash`. That hash answers "are
these the same numbers"; a refetch that moves no number must not change the
answer. Two questions, two fields.
"""

import json

import pytest

pytest.importorskip("pandas", reason="calibration is offline-only; pandas is not a runtime dep")

from models.calibrate_aave import read_panel_manifest  # noqa: E402


def _panel_with_manifest(tmp_path, manifest: dict | None):
    panel = tmp_path / "panel_1h.parquet"
    panel.write_bytes(b"")                      # only the sidecar is read here
    if manifest is not None:
        (tmp_path / "panel_1h.manifest.json").write_text(json.dumps(manifest))
    return panel


FULL = {
    "dataset": "panel_1h", "market": "aave_mainnet_usdc", "layer": "derived",
    "generated_at": "2026-08-12T19:27:48+00:00", "code_version": "2334697b",
    "rows": 30813, "block_range": [16497000, 25740600], "head_block": None,
    "sha256": "946d7fd031ede16a10d2f4995f384a7dbfdb4c181374b241ca18c7bd3e8d4d39",
    "invariants_passed": True, "derivation_version": "aave-panel-v2",
}


def test_the_fields_that_identify_the_data_are_kept(tmp_path):
    """sha256 answers 'same bytes?', derivation_version 'same replay?', and
    code_version 'same fetcher?'. Losing any one of them leaves a way for the
    inputs to change invisibly."""
    got = read_panel_manifest(_panel_with_manifest(tmp_path, FULL))
    for key in ("sha256", "code_version", "derivation_version", "rows", "block_range"):
        assert key in got, f"{key} is load-bearing provenance"
    assert got["sha256"] == FULL["sha256"]
    assert got["rows"] == 30813


def test_a_missing_manifest_is_recorded_as_absent_not_invented(tmp_path):
    """A non-datakit input (e.g. a hand-fetched CSV) has no receipt. The table
    must say so with an empty block rather than carry a plausible-looking one —
    silence is the signal that the source is not yet a versioned artifact."""
    assert read_panel_manifest(_panel_with_manifest(tmp_path, None)) == {}


def test_unknown_manifest_keys_do_not_leak_into_the_table(tmp_path):
    """The sidecar is datakit's to evolve. Copying it wholesale would let a new
    field silently change what a table says about itself."""
    got = read_panel_manifest(_panel_with_manifest(tmp_path, {**FULL, "surprise": "x"}))
    assert "surprise" not in got


def test_provenance_is_not_part_of_the_content_hash():
    """`content_hash` answers 'are these the same numbers'. If the manifest were
    inside it, a refetch that moved nothing would still change the table's
    identity — and every quote tagged with the old hash would look stale."""
    import inspect

    from models import calibrate_aave

    src = inspect.getsource(calibrate_aave._hash_table)
    assert "source" not in src and "manifest" not in src, (
        "the hashed payload must stay numbers-only")


def test_a_holdout_table_reports_the_rows_it_actually_saw(tmp_path):
    """Under a cutoff, `panel` must describe the truncated data calibration
    consumed — not the file on disk.

    Block D compares folds, and an Aave fold is only interpretable alongside how
    many IRM regimes it contained. Reporting the full panel's row count, span and
    regime count on every fold would make each one claim inputs it never saw, and
    the regime count — the figure that makes two Aave folds hard to compare — is
    exactly the one that would silently read as the full panel's.
    """
    pd = pytest.importorskip("pandas")
    from models.calibrate_aave import calibrate

    hours = 24 * 200
    ts = pd.date_range("2025-01-01", periods=hours, freq="h")
    panel = pd.DataFrame({
        "timestamp": ts, "block_number": range(hours),
        "utilization": 0.93, "u_kink": 0.92, "base_rate": 0.0,
        "slope1": 0.04, "slope2": 0.10, "reserve_factor": 0.10,
        "regime_idx": (ts >= ts[hours // 2]).astype(int),   # 2nd regime post-cutoff
    })
    src = tmp_path / "panel_1h.parquet"
    panel.to_parquet(src)

    cutoff = ts[hours // 2].strftime("%Y-%m-%d")
    held = calibrate(panel_path=src, cutoff=cutoff, tenors_days=[30])["panel"]
    full = calibrate(panel_path=src, tenors_days=[30])["panel"]

    assert held["rows"] < full["rows"], "a holdout must not claim the full row count"
    assert pd.Timestamp(held["panel_end"]) < pd.Timestamp(full["panel_end"])
    assert held["n_irm_regimes"] == 1, "the post-cutoff regime was never seen"
    assert full["n_irm_regimes"] == 2
    assert held["cutoff"] is not None and full["cutoff"] is None
