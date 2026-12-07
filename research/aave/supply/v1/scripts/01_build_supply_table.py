"""Build the SUPPLY μ table: deployed borrow μ cells + supply-space regime wedge.

The μ quantiles (forward utilization deltas per channel) are side-agnostic and
are copied verbatim from the deployed borrow table — G1-ratified architecture.
Only the regime add-on is recomputed, because the wedge lives in rate space:
for supply the governance drift must be measured through the WHOLE supply map

    wedge_h = g_live(U_h) − g_entry(U_h),   g(u) = (r0 + IRM(u)) · u · (1−RF)

including base_rate (R0) and RF on both legs — the generalized form that the
production `compute_regime_premium` (post PR #1058) will grow at port time.
R0 ≡ 0 and RF has one bootstrap-era change, so their calibrated contribution
today is ~0; they are carried so first-ever changes surface (same rationale as
PR #1058 on the borrow side).

Inputs: canonical datakit panel (derived/panel_1h.parquet) + the DEPLOYED
models/mu_table.json. Output: figures/supply_mu_table.json (intermediate — the
locked table ships with the lambda at port time, per research workflow).

Run: conda run -n kairos python research/aave/supply/v1/scripts/01_build_supply_table.py
"""
from __future__ import annotations

import copy
import datetime as dt
import json
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[5]
_LAMBDA = ROOT / "packages/lambdas/pricing_oracle_victory"
if str(_LAMBDA) not in sys.path:
    sys.path.insert(0, str(_LAMBDA))

from models.risk_premium import load_mu_table  # noqa: E402

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from supply_regime import compute_supply_regime, load_panel  # noqa: E402

OUT = Path(__file__).resolve().parents[1] / "figures/supply_mu_table.json"


def main() -> None:
    borrow_table = load_mu_table()
    panel = load_panel()
    tenors = sorted(borrow_table["buckets"].keys(), key=int)
    supply_regime = compute_supply_regime(panel, [int(t) for t in tenors])

    table = copy.deepcopy(borrow_table)
    print("regime add-on, borrow vs supply space (per populated bucket):")
    for t in tenors:
        for label, cell in table["buckets"][t].items():
            if "regime_pos" not in cell:
                continue
            s = supply_regime[str(int(t))][label]
            b_str = f"+{cell['regime_pos']*100:.3f}/-{cell['regime_neg']*100:.3f}%"
            s_str = f"+{s['pos']*100:.3f}/-{s['neg']*100:.3f}%"
            if cell["regime_pos"] or cell["regime_neg"] or s["pos"] or s["neg"]:
                print(f"  {t:>3}d {label:<10} borrow {b_str:<18} supply {s_str}")
            cell["regime_pos"], cell["regime_neg"] = s["pos"], s["neg"]

    table["derived_from"] = {
        "borrow_table_hash": borrow_table.get("content_hash"),
        "regime": "supply whole-map wedge (incl. base_rate, RF)",
        "rf_series": "datakit reserve_factors (event-derived) via panel_1h",
        "built_at": dt.datetime.now(dt.timezone.utc).isoformat(),
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(table, indent=1))
    print(f"\nwrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
