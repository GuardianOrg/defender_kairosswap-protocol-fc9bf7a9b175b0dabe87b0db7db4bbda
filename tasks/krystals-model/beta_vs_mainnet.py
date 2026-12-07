#!/usr/bin/env python3
"""Per-wallet beta KTK table (list mints, x2-implied holdings) and mainnet Points comparisons.

Usage: python3 -I beta_vs_mainnet.py <beta_forensics.json> <out.json>
Rates below are ESTIMATES (no RPC access): base 5.40% from
marketCreationRiskParams/aave_launch_markets.md, premium per tenor from the same doc, util fee ~0.5%.
"""
import json
import os
import sys
from decimal import Decimal as D

src, out = sys.argv[1], sys.argv[2]
r = json.load(open(src))

# ---- per-wallet table ---------------------------------------------------------------
INSIDER_HINTS = {
    "0xfa2aba6edc760d9c42d1642fd164fb21ce53591a": "deployer EOA (holds every admin role)",
    "0x616074f143306b4cefe272e546f73044e85c6d6d": "excluded from beta stats in tools/old/{key-metrics,swap}; referral-id test vector",
    "0x2a41e78396aa7766f0f04637783e3b90a07f64f6": "excluded from beta stats in tools/old/{key-metrics,swap}",
}
wallets = {}
for name, d in (("G", "x2krystals"), ("C", "x2chronos"), ("X", "x-post")):
    pass

lists = {}
import re
for lname, key in (("x2krystals", "G"), ("x2chronos", "C"), ("x-post", "X")):
    lists[key] = lname

# rebuild from the raw files to keep exact values
repo = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "hardhat")
files = {"G": "x2krystals.txt", "C": "x2chronos-krystals.txt", "X": "x-post.txt"}
for key, fn in files.items():
    txt = open(f"{repo}/{fn}").read()
    arr = re.findall(r"\[([^\]]*)\]", txt, re.S)
    addrs = [a.strip().strip('"').lower() for a in arr[0].split(",") if a.strip()]
    amts = [D(int(a.strip())) / D(10) ** 18 for a in arr[1].split(",") if a.strip()]
    for a, v in zip(addrs, amts):
        wallets.setdefault(a, {"G": D(0), "C": D(0), "X": D(0)})[key] = v

rows = []
for a, w in wallets.items():
    lst = w["G"] + w["C"] + w["X"]
    # x2 reading: each G/C mint matched an equal amount already held (doubling), X is a flat gift
    x2 = 2 * (w["G"] + w["C"]) + w["X"]
    rows.append({
        "address": a, "genesis_mint": str(w["G"]), "chronos_mint": str(w["C"]), "xpost_mint": str(w["X"]),
        "list_total": str(lst), "x2_implied_min_holdings": str(x2),
        "genesis_pre_balance_if_x2": str(w["G"]), "genesis_post_balance_if_x2": str(2 * w["G"]),
        "insider_hint": INSIDER_HINTS.get(a),
    })
rows.sort(key=lambda x: -D(x["list_total"]))

def dist(vals):
    vals = sorted(vals)
    n = len(vals)
    pct = lambda p: vals[min(n - 1, int(p * (n - 1) + D("0.5")))]
    return {"n": n, "sum": str(sum(vals)), "min": str(vals[0]), "p25": str(pct(D("0.25"))),
            "median": str(pct(D("0.5"))), "p75": str(pct(D("0.75"))), "max": str(vals[-1])}

all_list = [D(x["list_total"]) for x in rows]
non_insider = [D(x["list_total"]) for x in rows if not x["insider_hint"]]
traders = [D(x["list_total"]) for x in rows if D(x["genesis_mint"]) + D(x["chronos_mint"]) > 0]
x2_all = [D(x["x2_implied_min_holdings"]) for x in rows]
cohort = {
    "all_51_list_totals": dist(all_list),
    "non_insider_list_totals": dist(non_insider),
    "quest_traders_41_list_totals": dist(traders),
    "x2_implied_holdings_51": dist(x2_all),
    "insider_hint_total": str(sum(D(x["list_total"]) for x in rows if x["insider_hint"])),
}

# ---- mainnet comparisons --------------------------------------------------------------
TENORS = {  # days, leverage, est. collateral rate (base + premium + util fee) -- ESTIMATE
    "1d": (1, D(8), D("0.0560")),
    "30d": (30, D(2), D("0.0656")),
    "60d": (60, D(2), D("0.0684")),
    "90d": (90, D("1.75"), D("0.0705")),
}
def collateral_per_notional(days, lev, rate):
    return rate * D(days) / D(365) / lev

mainnet = []
for t, (days, lev, rate) in TENORS.items():
    cpn = collateral_per_notional(days, lev, rate)
    for coll in (D(100), D(1000), D(10000)):
        notional = coll / cpn
        pts10 = 10 * coll * days
        pts1 = coll * days
        mainnet.append({
            "tenor": t, "collateral_usd": str(coll), "approx_notional_usd": str(notional.quantize(D(1))),
            "points_full_term_at_10": str(pts10), "points_full_term_at_1": str(pts1),
            "beta_lists_total_multiple_at_10": str((pts10 / D("515257")).quantize(D("0.001"))),
        })
    mainnet.append({"tenor": t, "collateral_per_1M_notional_usd": str((cpn * 10**6).quantize(D("0.01"))),
                    "points_per_1M_notional_full_term_at_10": str((cpn * 10**6 * 10 * days).quantize(D(1)))})

# Klaim v1 (beta): 1 KTK per $1 collateral per HOUR of term (min 1h), x BONUS_MULTIPLIER
beta_klaim = {f"{h}h": {"ktk_per_$1_collateral": h, "per_$1_collateral_day_equiv": str(D(h) / (D(h) / 24) if h >= 1 else 0)}
              for h in (1, 12, 24, 168)}

# How much mainnet collateral-days does it take to equal beta holdings?
def coll_days_to_match(ktk, rate_pts):
    return ktk / rate_pts
match = {}
for label, amt in (("median_trader_list_total", D(cohort["quest_traders_41_list_totals"]["median"])),
                   ("top_wallet_list_total", D(rows[0]["list_total"])),
                   ("all_lists_total", D(cohort["all_51_list_totals"]["sum"])),
                   ("all_x2_implied_total", D(cohort["x2_implied_holdings_51"]["sum"]))):
    match[label] = {"ktk": str(amt),
                    "collateral_days_needed_at_10": str((amt / 10).quantize(D("0.1"))),
                    "collateral_days_needed_at_1": str(amt.quantize(D("0.1"))),
                    "e.g. 30d full-term collateral at 10 (USD)": str((amt / 10 / 30).quantize(D("0.01"))),
                    "e.g. 90d full-term collateral at 10 (USD)": str((amt / 10 / 90).quantize(D("0.01"))),
                    "e.g. 90d full-term collateral at 1 (USD)": str((amt / 90).quantize(D("0.01")))}

res = {"wallet_table": rows, "cohort": cohort, "mainnet_examples": mainnet, "beta_klaim_rate": beta_klaim,
       "mainnet_needed_to_match_beta": match}
json.dump(res, open(out, "w"), indent=1)
print(json.dumps({k: v for k, v in res.items() if k != "wallet_table"}, indent=1))
print("\nPER-WALLET (sorted by list total)")
print(f"{'address':44} {'genesis':>10} {'chronos':>10} {'xpost':>6} {'list_tot':>10} {'x2_impl':>10}  hint")
for x in rows:
    print(f"{x['address']:44} {x['genesis_mint']:>10} {x['chronos_mint']:>10} {x['xpost_mint']:>6} {x['list_total']:>10} {x['x2_implied_min_holdings']:>10}  {x['insider_hint'] or ''}")
