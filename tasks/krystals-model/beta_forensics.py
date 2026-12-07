#!/usr/bin/env python3
"""Beta KTK forensics: parse the hand-run bonus mint lists + the deleted Genesis/Chronos
quest snapshots, compute per-list stats, overlaps, and test what the amounts mean.

Usage: python3 -I beta_forensics.py <repo_root> <questData.ts> <out.json>
All amounts are exact integers (18-decimal wei) parsed with int(); stats in whole KTK
are exact Decimals.
"""
import json
import re
import statistics
import sys
from decimal import Decimal, getcontext

getcontext().prec = 60
WEI = Decimal(10) ** 18

repo, quest_path, out_path = sys.argv[1], sys.argv[2], sys.argv[3]
LISTS = {
    "x2krystals": f"{repo}/packages/hardhat/x2krystals.txt",
    "x2chronos": f"{repo}/packages/hardhat/x2chronos-krystals.txt",
    "x-post": f"{repo}/packages/hardhat/x-post.txt",
}
DEPLOYER = "0xfa2aba6edc760d9c42d1642fd164fb21ce53591a"


def parse_list(path):
    txt = open(path).read()
    arrays = re.findall(r"\[([^\]]*)\]", txt, re.S)
    assert len(arrays) == 2, (path, len(arrays))
    addrs = [a.strip().strip('"') for a in arrays[0].split(",") if a.strip()]
    amts = [int(a.strip()) for a in arrays[1].split(",") if a.strip()]
    assert len(addrs) == len(amts), (path, len(addrs), len(amts))
    for a in addrs:
        assert re.fullmatch(r"0x[0-9a-fA-F]{40}", a), a
    return addrs, amts


def parse_quest(path):
    txt = open(path).read()
    out = {}
    for name in ("GENESIS_QUEST", "CHRONOS_QUEST"):
        m = re.search(rf"export const {name} = \[(.*?)\n\];", txt, re.S)
        rows = []
        for blk in re.findall(r"\{(.*?)\}", m.group(1), re.S):
            row = {}
            for k, v in re.findall(r'"?([A-Za-z_%]+)"?\s*:\s*("?[^,\n]+"?)', blk):
                v = v.strip().strip('"')
                try:
                    v = float(v) if "." in v else int(v)
                except ValueError:
                    pass
                row[k] = v
            rows.append(row)
        out[name] = rows
    return out


def ktk(w):
    return Decimal(w) / WEI


def stats(amts):
    k = sorted(ktk(a) for a in amts)
    return {
        "count": len(k),
        "total": str(sum(k)),
        "min": str(k[0]),
        "median": str(statistics.median(k)),
        "max": str(k[-1]),
        "mean": str((sum(k) / len(k)).quantize(Decimal("0.01"))),
    }


res = {"lists": {}, "overlap": {}, "quest": {}}
parsed = {}
for name, path in LISTS.items():
    addrs, amts = parse_list(path)
    parsed[name] = list(zip(addrs, amts))
    lower = [a.lower() for a in addrs]
    dup = sorted({a for a in lower if lower.count(a) > 1})
    top = sorted(parsed[name], key=lambda x: -x[1])[:10]
    res["lists"][name] = {
        **stats(amts),
        "duplicates_within_list": dup,
        "sorted_desc_in_file": amts == sorted(amts, reverse=True),
        "non_checksummed_addresses": [a for a in addrs if a == a.lower()[:2] + a.lower()[2:] and any(c.isalpha() for c in a[2:])],
        "contains_deployer_0xFA2a": DEPLOYER in lower,
        "deployer_amount": str(ktk(dict((a.lower(), v) for a, v in parsed[name])[DEPLOYER])) if DEPLOYER in lower else None,
        "max_le_KTK_maxMintPerTx_100k": max(amts) <= 100_000 * 10**18,
        "le_100_recipients_batchMint": len(amts) <= 100,
        "top10": [{"address": a, "ktk": str(ktk(v))} for a, v in top],
    }

# Overlaps (case-insensitive)
sets = {n: {a.lower(): v for a, v in rows} for n, rows in parsed.items()}
all_addrs = set().union(*[set(s) for s in sets.values()])
multi = []
for a in sorted(all_addrs):
    present = {n: str(ktk(s[a])) for n, s in sets.items() if a in s}
    if len(present) > 1:
        multi.append({"address": a, **present})
res["overlap"]["wallets_in_more_than_one_list"] = multi
res["overlap"]["unique_wallets_across_lists"] = len(all_addrs)
res["overlap"]["grand_total_ktk"] = str(sum(ktk(v) for s in sets.values() for v in s.values()))

# Quest join: does each mint list line up with the deleted quest snapshot?
quest = parse_quest(quest_path)
for qname, lname in (("GENESIS_QUEST", "x2krystals"), ("CHRONOS_QUEST", "x2chronos")):
    rows = quest[qname]
    q_addrs = [r["UserAddress"].lower() for r in rows]
    l_addrs = [a.lower() for a, _ in parsed[lname]]
    same_order_prefix = sum(1 for i in range(min(len(q_addrs), len(l_addrs))) if q_addrs[i] == l_addrs[i])
    joined = []
    lmap = sets[lname]
    for r in rows:
        a = r["UserAddress"].lower()
        if a in lmap:
            k = ktk(lmap[a])
            coll = Decimal(str(r["Collateral_USD"]))
            joined.append({
                "rank": r["Rank"], "address": r["UserAddress"], "swaps": r["Swaps"],
                "notional_usd": r["Notional_USD"], "collateral_usd": r["Collateral_USD"],
                "pl_usd": r["PL_USD"], "pct": r["Percent_%"], "mint_ktk": str(k),
                "ktk_per_collateral_usd": str((k / coll).quantize(Decimal("0.01"))) if coll else None,
            })
    res["quest"][qname] = {
        "rows": len(rows),
        "rows_in_mint_list": len(joined),
        "mint_list_wallets_not_in_quest": [a for a in l_addrs if a not in q_addrs],
        "quest_wallets_not_in_mint_list": [r["UserAddress"] for r in rows if r["UserAddress"].lower() not in lmap],
        "positions_matching_in_same_order": same_order_prefix,
        "sum_swaps": sum(r["Swaps"] for r in rows),
        "sum_notional_usd": sum(r["Notional_USD"] for r in rows),
        "sum_collateral_usd": round(sum(r["Collateral_USD"] for r in rows), 2),
        "sum_pl_usd": round(sum(r["PL_USD"] for r in rows), 2),
        "joined": joined,
    }
    # Is the quest ranked by PL% (descending)? by PL_USD?
    pct = [r["Percent_%"] for r in rows]
    res["quest"][qname]["ranked_by_pct_desc"] = pct == sorted(pct, reverse=True)

# Combined quest stats (for $300M+ cross-check)
both = quest["GENESIS_QUEST"] + quest["CHRONOS_QUEST"]
res["quest"]["combined"] = {
    "rows": len(both),
    "unique_wallets": len({r["UserAddress"].lower() for r in both}),
    "sum_notional_usd": sum(r["Notional_USD"] for r in both),
    "sum_collateral_usd": round(sum(r["Collateral_USD"] for r in both), 2),
    "sum_swaps": sum(r["Swaps"] for r in both),
}
uq = {r["UserAddress"].lower() for r in both}
res["quest"]["combined"]["mint_wallets_not_in_any_quest"] = sorted(all_addrs - uq)
res["quest"]["combined"]["xpost_wallets_in_quest"] = sorted(set(sets["x-post"]) & uq)

json.dump(res, open(out_path, "w"), indent=1)
print(json.dumps(res, indent=1))
