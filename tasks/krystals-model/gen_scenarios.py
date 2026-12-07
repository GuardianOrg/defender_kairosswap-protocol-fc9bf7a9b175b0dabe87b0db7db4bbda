"""Shared 52-week growth scenarios for Krystals emission-curve simulations.

Deterministic (no randomness). Writes scenarios.json next to this file.
All USD figures are ESTIMATES built from the founder's targets, not observed data.

Repo facts used (verified 2026-10-16):
- Buyer collateral = notional * (|base| + utilFee + premium) * term / (365 * leverage)
  (packages/hardhat/contracts/lib/SwapFormulas.sol calculateBuyerCollateral).
  LP backing = notional * |base| * term / (365 * leverage) (calculateLPCollateral), so
  buyer collateral ~= utilization * LP TVL * (rate+fees)/rate.
- Leverage 8 / 2 / 2 / 1.75 for 1d / 30d / 60d / 90d (packages/hardhat/tasks/prodMarkets.config.ts).
- Points = 10 per $1 buyer collateral per day held (packages/nextjs/utils/leaderboard.ts).
- Beta Klaim v1 = collateral_raw * floor(term/3600) * 1e12 * BONUS_MULTIPLIER, excluding
  liquidated / underPayment / early-exit swaps (deployments/base/KlaimKrystals.json metadata)
  => 24 KTK per $1 collateral-day for kUSD (6-decimal) swaps held to term.
- Beta quests (Genesis 28 rows, Chronos 23 rows; 41 unique wallets) recovered from git
  (packages/nextjs/app/leaderboard/questData.ts at 9a52790): $290k beta collateral, all 1d at 3.5x.
- Bonus batch mints: x2krystals.txt (26 wallets, 274,980.5), x2chronos-krystals.txt (23, 230,276.5,
  incl. deployer 0xFA2a 2,500), x-post.txt (10, 10,000) -> 51 unique wallets, 515,257 KTK.
"""

import json
import math
import os
import re
from datetime import date, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
WEEKS = 52
T0 = date(2026, 10, 28)  # placeholder Wednesday; Phase 1 cutoff not yet picked

TENORS = ["1d", "30d", "60d", "90d"]
TERM_DAYS = {"1d": 1, "30d": 30, "60d": 60, "90d": 90}
LEVERAGE = {"1d": 8.0, "30d": 2.0, "60d": 2.0, "90d": 1.75}
R_EFF = 0.06  # assumed collateral rate: Aave USDC/USDT borrow ~5.2% + fees/premium
FEE_UPLIFT = 1.15  # buyer collateral / LP backing for the same notional (rate+fees)/rate
NOTIONAL_PER_COLL = {t: LEVERAGE[t] * 365 / (R_EFF * TERM_DAYS[t]) for t in TENORS}
PTS = 10  # Points per $1 collateral-day today
BUYER_TENOR_MULT = {"1d": 1, "30d": 2, "60d": 3, "90d": 4}
LP_TENOR_MULT = {"1d": 1, "30d": 2, "60d": 2.5, "90d": 3}
PHASE3_START_WEEK = 5  # assumption: Phase 3 levers live ~4 weeks after T0
TILT_WEEKS = 12  # tenor mix moves toward its late mix over this many weeks after Phase 3


def logistic(x, mid, k):
    return 1 / (1 + math.exp(-k * (x - mid)))


def s_norm(w, mid, k, lo=0, hi=WEEKS):
    """Logistic rescaled to 0 at w=lo and 1 at w=hi."""
    a, b = logistic(lo, mid, k), logistic(hi, mid, k)
    return (logistic(w, mid, k) - a) / (b - a)


def lerp(a, b, t):
    t = max(0.0, min(1.0, t))
    return a + (b - a) * t


def mix_lerp(m0, m1, t):
    m = {k: lerp(m0[k], m1[k], t) for k in m0}
    s = sum(m.values())
    return {k: round(v / s, 4) for k, v in m.items()}


EARLY_MIX = {"1d": 0.002, "30d": 0.45, "60d": 0.20, "90d": 0.348}
TREASURY_LP_MIX = {"1d": 0.04, "30d": 0.32, "60d": 0.32, "90d": 0.32}  # $500/1d side, ~$4k/term side
COMMUNITY_LP_MIX_EARLY = {"1d": 0.03, "30d": 0.33, "60d": 0.32, "90d": 0.32}
COMMUNITY_LP_MIX_LATE = {"1d": 0.02, "30d": 0.26, "60d": 0.32, "90d": 0.40}


# ─── scenario definitions ────────────────────────────────────────────────────────────────


def slow(w):
    cum = 3 + round(57 * (w / WEEKS) ** 1.1)
    ret = 0.95 - 0.35 * (w / WEEKS)
    active = max(3, round(cum * ret))
    s0 = 1500 + 1500 * (w / WEEKS)
    n_beta = min(4, math.ceil(w / 3))  # ~5% of ~75 beta wallets show up on mainnet
    beta = 400 * n_beta
    whale = 8000 if w >= 18 else 0
    new = 36000 * (w / WEEKS) ** 1.4 + whale
    comm_lp = 80000 * (w / WEEKS) ** 1.25 + (20000 if w >= 30 else 0)
    treasury = 50000
    late = {"1d": 0.0015, "30d": 0.30, "60d": 0.26, "90d": 0.4385}
    mix = mix_lerp(EARLY_MIX, late, (w - PHASE3_START_WEEK) / TILT_WEEKS)
    hedged = lerp(0.2, 0.5, (w - PHASE3_START_WEEK) / 8)
    ev = []
    if w == 1:
        ev.append("T0: Season 0 snapshot minted 1:1; ~3 mainnet users + treasury $50k LP")
    if w == PHASE3_START_WEEK:
        ev.append("Phase 3 levers assumed live")
    if w == 18:
        ev.append("one whale adds $8k buyer collateral (stress test for pro-rata budgets)")
    if w == 30:
        ev.append("one $20k community LP arrives")
    return dict(cum=cum, active=active, s0=s0, beta=beta, n_beta=n_beta, new=new,
                comm_lp=comm_lp, treasury=treasury, mix=mix, hedged=hedged, events=ev)


def base(w, prev_comm_lp=None, state={}):
    cum = 3 + round(650 * s_norm(w, 24, 0.14))
    ret = 0.9 - 0.35 * (w / WEEKS)
    active = max(3, round(cum * ret))
    s0 = 1500 + 3500 * (w / WEEKS)
    n_beta = min(11, math.ceil(w / 1.5))  # ~15% of beta wallets
    beta = 800 * n_beta
    new = 385000 * s_norm(w, 28, 0.12)
    comm_lp = 1_500_000 * s_norm(w, 26, 0.13)
    # treasury hands over: holds $50k until community LP >= $500k, then -$10k/week
    if comm_lp >= 500_000:
        state["handover_start"] = state.get("handover_start", w)
        treasury = max(0, 50000 - 10000 * (w - state["handover_start"] + 1))
    else:
        treasury = 50000
    late = {"1d": 0.001, "30d": 0.27, "60d": 0.27, "90d": 0.459}
    mix = mix_lerp(EARLY_MIX, late, (w - PHASE3_START_WEEK) / TILT_WEEKS)
    hedged = lerp(0.2, 0.4, (w - PHASE3_START_WEEK) / 8)
    ev = []
    if w == 1:
        ev.append("T0: Season 0 snapshot minted 1:1; ~3 mainnet users + treasury $50k LP")
    if w == PHASE3_START_WEEK:
        ev.append("Phase 3 levers assumed live")
    if state.get("handover_start") == w:
        ev.append("community LP passes $500k: treasury starts withdrawing $10k/week")
    return dict(cum=cum, active=active, s0=s0, beta=beta, n_beta=n_beta, new=new,
                comm_lp=comm_lp, treasury=treasury, mix=mix, hedged=hedged, events=ev)


def breakout(w):
    if w <= 9:
        cum = 3 + round(147 * (w / 9) ** 1.3)
        ret = 0.85
    elif w <= 20:
        cum = 150 + round(4350 * s_norm(w, 15, 0.7, lo=9, hi=20))
        ret = 0.80
    else:
        cum = 4500 + round(4000 * ((w - 20) / 32) ** 0.9)
        ret = lerp(0.78, 0.45, (w - 20) / 10) if w <= 30 else lerp(0.45, 0.36, (w - 30) / 22)
    active = max(3, round(cum * ret))
    s0 = 1500 + 8500 * (w / WEEKS)
    n_beta = min(19, math.ceil(w / 1.0))  # ~25% of beta wallets
    beta = 1500 * n_beta
    if w <= 9:
        total = 1500 + 58500 * (w / 9) ** 1.5
        comm_lp = 400_000 * (w / 9) ** 1.5
    elif w <= 21:
        total = 60_000 + 4_540_000 * s_norm(w, 15.5, 0.65, lo=9, hi=21)
        comm_lp = 400_000 + 15_600_000 * s_norm(w, 15.5, 0.6, lo=9, hi=21)
    elif w <= 30:
        total = lerp(4_600_000, 3_600_000, (w - 21) / 9)
        comm_lp = lerp(16_000_000, 14_000_000, (w - 21) / 9)
    else:
        total = lerp(3_600_000, 5_000_000, ((w - 30) / 22) ** 0.9)
        comm_lp = lerp(14_000_000, 22_000_000, ((w - 30) / 22) ** 0.9)
    new = max(0.0, total - s0 - beta)
    treasury = 50000 if w <= 11 else max(0, 50000 - 12500 * (w - 11))
    late = {"1d": 0.0006, "30d": 0.27, "60d": 0.26, "90d": 0.4694}
    surge = {"1d": 0.001, "30d": 0.36, "60d": 0.22, "90d": 0.419}
    if 10 <= w <= 22:
        mix = mix_lerp(late, surge, 1.0 if w <= 20 else (22 - w) / 2)
    else:
        mix = mix_lerp(EARLY_MIX, late, (w - PHASE3_START_WEEK) / TILT_WEEKS)
    hedged = lerp(0.2, 0.35, (w - PHASE3_START_WEEK) / 8) if not (10 <= w <= 22) else 0.28
    ev = []
    if w == 1:
        ev.append("T0: Season 0 snapshot minted 1:1; ~3 mainnet users + treasury $50k LP")
    if w == PHASE3_START_WEEK:
        ev.append("Phase 3 levers assumed live")
    if w == 10:
        ev.append("sharp inflow begins (viral moment / listing / Geode-style drop)")
    if w == 21:
        ev.append("inflow peaks; mercenary exits follow")
    if w == 30:
        ev.append("post-hype trough; steady growth resumes")
    return dict(cum=cum, active=active, s0=s0, beta=beta, n_beta=n_beta, new=new,
                comm_lp=comm_lp, treasury=treasury, mix=mix, hedged=hedged, events=ev)


# ─── cohorts (repo-derived where possible) ─────────────────────────────────────────────


def parse_list(fn):
    txt = open(os.path.join(REPO, "packages/hardhat", fn)).read()
    arrs = re.findall(r"\[[^\]]*\]", txt)
    addrs = [a.lower() for a in json.loads(arrs[0])]
    amts = [int(x) / 1e18 for x in re.findall(r"\d+", arrs[1])]
    return dict(zip(addrs, amts))


def parse_quests(path):
    src = open(path).read()
    out = {}
    for name in ("GENESIS_QUEST", "CHRONOS_QUEST"):
        i = src.find("export const " + name)
        j = src.find("];", i)
        for r in re.findall(r"\{(.*?)\}", src[i:j], re.S):
            g = lambda k: re.search(k + r'\s*:\s*"?([-0-9.xA-Fa-f]+)"?', r).group(1)
            a = g("UserAddress").lower()
            d = out.setdefault(a, {"swaps": 0, "notional": 0.0, "collateral": 0.0})
            d["swaps"] += int(g("Swaps"))
            d["notional"] += float(g("Notional_USD"))
            d["collateral"] += float(g("Collateral_USD"))
    return out


def dist(vals):
    v = sorted([x for x in vals if x > 0])
    n = len(v)
    if n == 0:
        return {"count": 0}
    tot = sum(v)
    pct = lambda p: v[min(n - 1, math.ceil(p * n) - 1)]
    gini = sum((2 * (i + 1) - n - 1) * x for i, x in enumerate(v)) / (n * tot)
    return {"count": n, "total": round(tot), "median": round(pct(0.5)), "p90": round(pct(0.9)),
            "max": round(v[-1]), "top3_share": round(sum(v[-3:]) / tot, 3),
            "top10_share": round(sum(v[-10:]) / tot, 3), "gini": round(gini, 2)}


def build_cohorts():
    insiders = {"0xfa2aba6edc760d9c42d1642fd164fb21ce53591a"}  # deployer EOA (plan Phase 0)
    lists = {fn: parse_list(fn) for fn in ("x2krystals.txt", "x2chronos-krystals.txt", "x-post.txt")}
    bonus = {}
    for m in lists.values():
        for a, v in m.items():
            bonus[a] = bonus.get(a, 0) + v
    quests = parse_quests(os.path.join(HERE, "questData.ts"))
    wallets = sorted(set(bonus) | set(quests))
    rows = []
    for a in wallets:
        q = quests.get(a, {"swaps": 0, "notional": 0.0, "collateral": 0.0})
        klaim_full = 24 * q["collateral"]  # 24 KTK per $1 collateral-day, 1d markets, all claimed
        rows.append({
            "address": a,
            "insider": a in insiders,
            "bonus_mint_ktk": round(bonus.get(a, 0), 2),
            "quest_swaps": q["swaps"],
            "quest_collateral_usd": round(q["collateral"], 2),
            "klaim_if_all_claimed_ktk": round(klaim_full),
            "est_low_ktk": round(bonus.get(a, 0)),
            "est_central_ktk": round(bonus.get(a, 0) + 0.5 * klaim_full),
            "est_high_ktk": round(bonus.get(a, 0) + klaim_full),
        })
    rows.sort(key=lambda r: -r["est_central_ktk"])
    keep = [r for r in rows if not r["insider"]]
    beta = {
        "definition": "Wallets holding KTK on Base from the retired beta (Klaim v1 'Swap completion reward' "
                      "mints + hand-run batch mints). Mock/free tokens. Excludes insiders (deployer 0xFA2a...591A).",
        "repo_facts": {
            "bonus_lists": {fn: {"wallets": len(m), "ktk": round(sum(m.values()), 1)} for fn, m in lists.items()},
            "bonus_unique_wallets": len(bonus),
            "bonus_total_ktk": round(sum(bonus.values()), 1),
            "quest_unique_wallets": len(quests),
            "quest_wallets_all_in_bonus_lists": all(a in bonus for a in quests),
            "quest_collateral_usd": round(sum(q["collateral"] for q in quests.values())),
            "quest_notional_usd": round(sum(q["notional"] for q in quests.values())),
            "klaim_rate": "24 KTK per $1 collateral-day (1 KTK per $1 per hour of term) x BONUS_MULTIPLIER (default 1)",
            "klaim_eligibility": "settled && !underPayment && !liquidated && earlyExitTimestamp == 0 (deployed v1)",
        },
        "estimates": {
            "low": {**dist([r["est_low_ktk"] for r in keep]),
                    "assumption": "bonus mints only, nobody used Klaim v1"},
            "central": {**dist([r["est_central_ktk"] for r in keep]),
                        "assumption": "bonus + half of the quest collateral claimed through Klaim at 24/$-day"},
            "high": {**dist([r["est_high_ktk"] for r in keep]),
                     "assumption": "bonus + every quest swap claimed (all settled, none liquidated)"},
            "unlisted_klaim_only_wallets": "unknown; assume 5-50 small holders (<5k KTK each). "
                                          "Total holders likely ~55-100.",
            "kETH_decimals_risk": "Klaim v1 multiplies raw collateral by 1e12 whatever the token decimals. "
                                  "A claimed kETH (18-dec) swap would mint ~1e12x too much; KTK.mint has no "
                                  "per-tx cap (only batchMint does). Check krystal_holder for absurd balances.",
        },
        "use_in_sims": {"wallets": 55, "total_ktk": 4_000_000, "per_wallet": "est_central_ktk of the 50 non-insider "
                        "wallets[] (sorted desc, sums to ~3.98M) plus 5 Klaim-only wallets x 2,500 KTK", "mainnet_conversion": {
                            "SLOW": "4 wallets (~5%), $400 collateral each",
                            "BASE": "11 wallets (~15%), $800 each",
                            "BREAKOUT": "19 wallets (~25%), $1,500 each"}},
        "wallets": rows,
    }
    s0 = {
        "definition": "Mainnet wallets with Points at T0 (leaderboard Score, 10 pts per $1 collateral-day, "
                      "originalBuyer, allowlisted + retired USDC/USDT markets), excluding team/treasury. Minted 1:1 in Phase 1.",
        "repo_facts": {"retired_1d_pair": "18 swaps / ~$22.4M notional => only ~$310-560 collateral => ~3-6k Points",
                       "mainnet_live_since": "2026-09-08 (1d), 30d 2026-09-09, 60d/90d 2026-09-16"},
        "estimates": {"wallets": "3-20 (central 6)",
                      "total_points_at_T0": {"low": 4_000, "central": 500_000, "high": 1_500_000},
                      "basis": "points ~= 10 x term-market collateral x days held; ~$2k of 30-90d collateral for "
                               "~25 days => ~0.5M. One $20k whale would add ~6M. Run scripts/krystals/betaReport.ts."},
        "use_in_sims": {"wallets": 6, "total_points": 500_000,
                        "split": [0.55, 0.2, 0.12, 0.07, 0.04, 0.02],
                        "mainnet_collateral": "$1.5k at T0, rising to $3k (SLOW) / $5k (BASE) / $10k (BREAKOUT)"},
    }
    new = {"definition": "Every wallet that is neither BETA nor S0 and whose first Points-earning action (buy or "
                         "LP) is after T0. Beta wallets that trade mainnet after T0 keep the BETA tag; their mainnet "
                         "collateral is buyer_collateral_by_cohort_usd.beta. Treat BETA and S0 as disjoint in sims "
                         "(overlap unknown offline; betaReport.ts reports it).",
           "notes": "Scenario rows split buyer collateral into s0 / beta / new so shares can be computed per cohort."}
    return {"BETA": beta, "S0_PIONEERS": s0, "NEW": new}


# ─── build rows ───────────────────────────────────────────────────────────────────────


def tenor_avg(mix, mult):
    return sum(mix[t] * mult[t] for t in TENORS)


def build(name, fn, beta_total, s0_total):
    rows = []
    prev = None
    cum_ref10 = 0.0
    cum_ref10_lp = 0.0
    cum_p3 = 0.0
    for w in range(1, WEEKS + 1):
        d = fn(w)
        coll = d["s0"] + d["beta"] + d["new"]
        lp = d["comm_lp"] + d["treasury"]
        comm_tvl = d["comm_lp"] + coll
        util = coll / (FEE_UPLIFT * lp) if lp else 0
        lp_mix = {}
        for t in TENORS:
            lm = lerp(COMMUNITY_LP_MIX_EARLY[t], COMMUNITY_LP_MIX_LATE[t], (w - PHASE3_START_WEEK) / TILT_WEEKS)
            lp_mix[t] = (d["comm_lp"] * lm + d["treasury"] * TREASURY_LP_MIX[t]) / lp if lp else 0
        s = sum(lp_mix.values())
        lp_mix = {t: round(v / s, 4) for t, v in lp_mix.items()}
        notional = {t: coll * d["mix"][t] * NOTIONAL_PER_COLL[t] for t in TENORS}
        weekly_vol = sum(notional[t] * 7 / TERM_DAYS[t] for t in TENORS)
        p_coll = prev["buyer_collateral_usd"] if prev else 1500.0
        p_comm = prev["community_lp_usd"] if prev else 0.0
        coll_days = 7 * (p_coll + coll) / 2
        lp_days = 7 * (p_comm + d["comm_lp"]) / 2
        ref10 = PTS * coll_days
        ref10_lp = PTS * lp_days
        fe = 2.0 if comm_tvl < 250_000 else (1.5 if comm_tvl < 1_000_000 else 1.0)
        sync_b = 1.5 if util < 0.30 else 1.0
        hot_lp = 2.0 if util >= 0.70 else 1.0
        m_b = tenor_avg(d["mix"], BUYER_TENOR_MULT) * 1.15 * 1.25 * sync_b * fe * 1.03 if w >= PHASE3_START_WEEK else 1.0
        m_lp = tenor_avg(lp_mix, LP_TENOR_MULT) * hot_lp * fe * 1.03 if w >= PHASE3_START_WEEK else 0.0
        p3 = ref10 * m_b + ref10_lp * m_lp
        cum_ref10 += ref10
        cum_ref10_lp += ref10_lp
        cum_p3 += p3
        new_wallets = d["cum"] - (prev["cumulative_wallets"] if prev else 3)
        row = {
            "week": w,
            "week_start_utc": (T0 + timedelta(days=7 * (w - 1))).isoformat(),
            "active_wallets": d["active"],
            "new_wallets": max(0, new_wallets),
            "cumulative_wallets": d["cum"],
            "active_lp_wallets": max(1, round(0.2 * d["active"])),
            "beta_wallets_active": d["n_beta"],
            "buyer_collateral_usd": round(coll),
            "buyer_collateral_by_cohort_usd": {"s0": round(d["s0"]), "beta": round(d["beta"]), "new": round(d["new"])},
            "lp_tvl_usd": round(lp),
            "community_lp_usd": round(d["comm_lp"]),
            "treasury_lp_usd": round(d["treasury"]),
            "community_tvl_usd": round(comm_tvl),
            "implied_utilization": round(util, 3),
            "tenor_mix_collateral": d["mix"],
            "tenor_mix_lp": lp_mix,
            "hedged_pair_share": round(d["hedged"], 3),
            "implied_notional_outstanding_usd": round(sum(notional.values())),
            "implied_weekly_volume_usd": round(weekly_vol),
            "buyer_collateral_usd_days": round(coll_days),
            "community_lp_usd_days": round(lp_days),
            "ref_points_buyers_at_10": round(ref10),
            "ref_points_lp_at_10": round(ref10_lp),
            "founding_era_mult": fe,
            "ref_phase3_mult_buyer": round(m_b, 2),
            "ref_phase3_mult_lp": round(m_lp, 2),
            "ref_points_phase3_stack_at_10": round(p3),
            "ref_beta_share_if_10_buyers_only": round(beta_total / (beta_total + s0_total + cum_ref10), 4),
            "ref_beta_share_if_phase3_stack": round(beta_total / (beta_total + s0_total + cum_p3), 4),
            "events": d["events"],
        }
        rows.append(row)
        prev = row
    return rows


def summary(rows):
    def first(pred):
        for r in rows:
            if pred(r):
                return r["week"]
        return None
    last = rows[-1]
    return {
        "w52_active_wallets": last["active_wallets"],
        "w52_cumulative_wallets": last["cumulative_wallets"],
        "w52_buyer_collateral_usd": last["buyer_collateral_usd"],
        "w52_lp_tvl_usd": last["lp_tvl_usd"],
        "peak_active_wallets": max(r["active_wallets"] for r in rows),
        "peak_buyer_collateral_usd": max(r["buyer_collateral_usd"] for r in rows),
        "avg_buyer_collateral_usd": round(sum(r["buyer_collateral_usd"] for r in rows) / len(rows)),
        "avg_lp_tvl_usd": round(sum(r["lp_tvl_usd"] for r in rows) / len(rows)),
        "sum_buyer_collateral_usd_days": sum(r["buyer_collateral_usd_days"] for r in rows),
        "sum_community_lp_usd_days": sum(r["community_lp_usd_days"] for r in rows),
        "ref_52w_points_buyers_at_10": sum(r["ref_points_buyers_at_10"] for r in rows),
        "ref_52w_points_lp_at_10": sum(r["ref_points_lp_at_10"] for r in rows),
        "ref_52w_points_phase3_stack": sum(r["ref_points_phase3_stack_at_10"] for r in rows),
        "week_community_tvl_ge_250k": first(lambda r: r["community_tvl_usd"] >= 250_000),
        "week_community_tvl_ge_1m": first(lambda r: r["community_tvl_usd"] >= 1_000_000),
        "w52_implied_utilization": last["implied_utilization"],
        "w52_implied_weekly_volume_usd": last["implied_weekly_volume_usd"],
        "week_new_cum_points_exceed_beta_central_at_10": None,  # filled below
        "w52_beta_share_if_10_buyers_only": last["ref_beta_share_if_10_buyers_only"],
        "w52_beta_share_if_phase3_stack": last["ref_beta_share_if_phase3_stack"],
    }


def main():
    cohorts = build_cohorts()
    beta_total = cohorts["BETA"]["use_in_sims"]["total_ktk"]
    s0_total = cohorts["S0_PIONEERS"]["use_in_sims"]["total_points"]
    out = {
        "version": "krystals-curve-scenarios-v1",
        "generated": "2026-10-16",
        "generator": "gen_scenarios.py (deterministic)",
        "status": "ESTIMATES. No chain, indexer or API access from this container; every USD and wallet "
                  "series is modelled from the founder's targets, not observed.",
        "conventions": {
            "week": "week 1 starts at T0 (placeholder 2026-10-28, a Wednesday to match the Phase 2 job). "
                    "Values are end-of-week stocks; *_usd_days are the week's integral (trapezoid).",
            "buyer_collateral_usd": "outstanding buyer collateral of community wallets (USD), both sides, all tenors",
            "lp_tvl_usd": "community_lp_usd + treasury_lp_usd. Treasury earns 0 points (lever 8).",
            "community_tvl_usd": "community LP + buyer collateral: the Founding Era basis (lever 6)",
            "tenor_mix_collateral": "share of buyer collateral USD by tenor. 1d is tiny in collateral terms because "
                                    "8x leverage at a 1-day term needs ~$20 collateral per $1M notional",
            "implied_utilization": "buyer_collateral / (1.15 x lp_tvl): aggregate, per-pool varies",
            "implied_notional": f"collateral x leverage x 365 / ({R_EFF} x term_days) by tenor",
            "phase3_start_week": PHASE3_START_WEEK,
            "ref_fields": "ref_* are reference mints under TODAY's uncapped rule (10 pts per $1-day) so a curve can "
                          "be compared with 'do nothing'. ref_phase3_mult_* is a heuristic stack: tenor-weighted "
                          "multiplier x 1.15 (hold-to-maturity, ~60% held) x 1.25 (loss boost) x sync 1.5 if "
                          "util<30% x Founding Era x 1.03 (referrals, 30% referred). LP: tenor x hot 2 if util>=70% "
                          "x Founding Era x 1.03. Not a spec.",
            "notional_per_$1_collateral": {t: round(v, 1) for t, v in NOTIONAL_PER_COLL.items()},
        },
        "cohorts": cohorts,
        "scenarios": {},
    }
    for name, fn, desc in (
        ("SLOW", slow, "Stays small: a few dozen wallets; ~$49k buyer collateral and ~$150k LP by week 52. "
                       "One $8k whale at w18 and one $20k LP at w30 show how lumpy a tiny book is."),
        ("BASE", base, "A few hundred wallets (~650 cumulative, ~360 active); ~$400k collateral and ~$1.5M LP by "
                       "week 52; S-curve centred around weeks 24-28; treasury hands over once community LP > $500k."),
        ("BREAKOUT", breakout, "Thousands of wallets (~8.5k cumulative); sharp inflow weeks 10-20 to a $4.6M "
                               "collateral / $16M LP peak at w21, mercenary trough to $3.6M / $14M at w30, "
                               "then $5M / $22M by week 52."),
    ):
        rows = build(name, fn, beta_total, s0_total)
        summ = summary(rows)
        cum = s0_total
        for r in rows:
            cum += r["ref_points_buyers_at_10"]
            if cum - s0_total > beta_total:
                summ["week_new_cum_points_exceed_beta_central_at_10"] = r["week"]
                break
        cum = 0
        for r in rows:
            cum += r["ref_points_phase3_stack_at_10"]
            if cum > beta_total:
                summ["week_new_cum_points_exceed_beta_central_phase3"] = r["week"]
                break
        cb = sum(r["ref_points_buyers_at_10"] for r in rows) / PTS
        cl = sum(r["ref_points_lp_at_10"] for r in rows) / PTS
        summ["w52_beta_share_if_1_buyers_only"] = round(beta_total / (beta_total + s0_total + cb), 4)
        summ["w52_beta_share_if_1_buyers_and_lp"] = round(beta_total / (beta_total + s0_total + cb + cl), 4)
        summ["w52_weekly_ref_points_buyers_at_10"] = rows[-1]["ref_points_buyers_at_10"]
        summ["w52_weekly_ref_points_lp_at_10"] = rows[-1]["ref_points_lp_at_10"]
        summ["rate_per_usd_day_if_fixed_1M_per_week_buyers_only"] = {
            f"w{w}": round(1_000_000 / rows[w - 1]["buyer_collateral_usd_days"], 3) for w in (1, 4, 13, 26, 52)}
        summ["rate_per_usd_day_if_fixed_1M_per_week_buyers_plus_lp"] = {
            f"w{w}": round(1_000_000 / (rows[w - 1]["buyer_collateral_usd_days"] + rows[w - 1]["community_lp_usd_days"]), 3)
            for w in (1, 4, 13, 26, 52)}
        out["scenarios"][name] = {"description": desc, "summary": summ, "weeks": rows}
    with open(os.path.join(HERE, "scenarios.json"), "w") as f:
        json.dump(out, f, indent=1)
    for name, s in out["scenarios"].items():
        print(name, json.dumps(s["summary"]))
    print("BETA", json.dumps(cohorts["BETA"]["estimates"]["low"]))
    print("BETA", json.dumps(cohorts["BETA"]["estimates"]["central"]))
    print("BETA", json.dumps(cohorts["BETA"]["estimates"]["high"]))


if __name__ == "__main__":
    main()
