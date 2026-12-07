"""Does the SHIPPED (u,H) scan reproduce the standalone measurement in GATE.md 4a?"""
import pathlib
import sys

_LAM = pathlib.Path(__file__).resolve().parents[1]
_REPO = pathlib.Path(__file__).resolve().parents[4]
sys.path.insert(0, str(_LAM))
import pandas as pd
from adapters.morpho.adapter import MorphoAdapter
from models.settlement_gate import worst_settlement_edge


r = pd.read_parquet(str(_REPO) + "/research/data/morpho/mainnet/"
                    "cbbtc-usdc/derived/panel_1h.parquet").iloc[-1]
YR0 = float(r["rateAtTarget"]) * 31_536_000 / 1e18
S, B = float(r["totalSupplyAssets"]) / 1e6, float(r["totalBorrowAssets"]) / 1e6
AL, fee = S - B, float(r["fee"])
print(f"Morpho cbBTC/USDC  u={B/S:.4f}  tgt_cc={YR0*100:.2f}%  "
      f"supply ${S/1e6:.0f}M  avail ${AL/1e6:.0f}M\n")
print(f"    {'tenor':>5} {'lever':>7} {'u*':>7} {'hold':>7} {'edge':>8} "
      f"{'N* (scan)':>12}   GATE.md 4a said")
SAID = {1: (1.00, 11.8), 30: (0.76, 4.0), 60: (0.39, 1.5),
        90: (0.36, 0.6), 180: (0.10, 0.1), 365: (0.18, 0.03)}
for d in (1, 30, 60, 90, 180, 365):
    m = MorphoAdapter._rate_model(d, YR0, fee)
    # The quote already prices the HONEST persistence drift, which at err0>0 is most
    # of the rate at long tenors. `edge` is what an attacker adds on top of it, so the
    # offer must be built from the same path — otherwise the scan reads the market's
    # own drift as an attack and every hold looks free.
    honest_cc = m.avg_settle(B / S, d / 365.0, B / S)
    offer = m.cc_to_rate(honest_cc) + 0.0120
    out = worst_settlement_edge(S, B, AL, d, offer, -1.0,
                                m.avg_settle, m.avg_borrow, m.avg_supply,
                                m.cc_to_rate)
    w = out["spike"]
    if w is None:
        print(f"    {d:>4}d   (no edge)")
        continue
    h, n = SAID[d]
    print(f"    {d:>4}d {w['lever']:>7} {w['u']:>7.4f} {w['hold_fraction']:>6.0%} "
          f"{w['edge']*1e4:>7.0f}bp {w['breakeven_notional']/1e6:>11.2f}M   "
          f"H/T {h:.0%}, N* ${n}M")
