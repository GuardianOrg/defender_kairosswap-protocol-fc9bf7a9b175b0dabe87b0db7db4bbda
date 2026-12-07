#!/usr/bin/env python3
"""Krystals Season 1 model: "Step-Down + Genesis Share" on SLOW / BASE / BREAKOUT (config version 3).

The rule this model scores is the CONFIG dict below; tasks/plan-krystals-phased.md (Phase 3) is its written spec.
This docstring grew over three review rounds: where the round-2 text below differs from the ROUND 3 section at its
end (LP on locked collateral, Founding Era off, netted loss bonus, one 2026-10-15 cutoff, T0 21 Oct), ROUND 3 and
CONFIG win. See README.md in this folder for how to rebuild the inputs.

Usage:  python3 -I season1_model.py [--json out.json]

Reads scenarios.json and beta_vs_mainnet.json next to this file (both built earlier, deterministic). No network.
EVERY USD FIGURE IS A MODELLED ESTIMATE. Beta balances: the three bonus lists are verified from the repo
(512,757 KTK / 50 wallets excluding the deployer); Klaim v1 claims are unknown offline, so four beta cases run:
verified lists, the x2 reading (1.02M), central (~4.0M) and high (~7.5M). S0 is an estimate (500k / 6 wallets).

WHAT CHANGED VS final.py (verifier findings A-G)
  A  Protection moves onto the closed Genesis set: each week a fixed share PHI of everything credited goes to Genesis
     wallets by sqrt(min(B, 250k)) (B = beta KTK + S0 at the pin). It comes out of the weekly cap: newcomers are
     scaled to fit. The cap is demand-sized in slow weeks: C_w = min(TABLE_w, max(FLOOR_w, 2 x max U of the last 4 weeks)).
  B  TABLE_w and FLOOR_w are fixed absolute numbers in config v2 (no G_T0 term anywhere).
  C  T0 is the cutover deploy (a Wednesday 00:00 UTC), announced at T0, never backdated. S0 wallets get Genesis
     status only with >= 10,000 S0 Krystals AND a first mainnet position before a past cutoff, funding clusters
     merged; S0 gets no grant (it already earned at 10x).
  D  Launch stack trimmed: Founding Era x1.5 / x1.25 (was x2 / x1.5), quiet-pool x1.5 and busy-pool x2 ship at x1
     (no time-weighted utilization in the indexer yet), no per-$ Genesis x1.5 (replaced by the Genesis share).
  E  Reports medians and P25s per wallet, and the passive beta wallet outcome.
  F  Public curve leads with the cap schedule, shows the effective rate (table x last week's scale), states a supply
     bound; no 'guarantee' / 'will hold' copy.
  G  90-day terms (not 91); close bonuses escrowed weekly at s_v and released at maturity (forfeited on early exit
     or liquidation; loss bonus only at maturity); referral credit <= 1/4 of the referrer's own raw; Founding Era
     from a 7-day time-weighted TVL with a two-reading confirmation; legs opened before T0 use step 0; new wallets
     get a forfeiting ramp x1/4, x1/2, x3/4 in the 3 weeks from their first $500 collateral-day.

THE RULE (config v2 below; its sha256 goes in every weekly manifest)
  Week w starts at T0 + 7(w-1) days (Wednesday 00:00 UTC); step(w) = max(0, floor((w-1)/4)).
  Buyer leg, per UTC day d (pro rata by seconds, from max(entry, T0) to min(close, maturity), to originalBuyer):
      raw_d = collateral$ x W(step of entry) x TENOR (1/2/3/4 for 1d/30d/60d/90d) x FE(tier at entry)
      W = 250, 200, 160, 125, 100, 80, 62.5, 50, 40, 31.25, 25, 20, 15.625 per $1,000-day (steps 0-12; step 12 after w52)
      escrow_d = 3/4 x raw_d (close bonus), credited at the same weekly scale and held; at maturity 1/3 of it is
      released (+25%), or all of it if the leg matured at a rate loss excluding fees (+75%); early exit or
      liquidation forfeits it.
  LP, per UTC day after 24h (treasury, team, insiders 0): raw_d = LP$ x W(current step) x 1/2 x LP_TENOR (1/2/2.5/3) x FE(current)
  Founding Era: x1.5 to the earlier of week 12 or two weekly 7-day TWA community-TVL readings >= $250k; then x1.25 to
      the earlier of week 24 or two readings >= $1M; then x1. Never steps back up.
  New wallets (non-Genesis): raw x 1/4, 1/2, 3/4 in the week the wallet first reaches $500 collateral-days and the two
      weeks after (forfeited, not deferred); x1 afterwards. Until the $500-day mark: x1/4.
  Referral: the referrer gets 1/10 of the referee's raw, capped at 1/4 of the referrer's own raw that week.
  Weekly cap: TABLE_w = 400,000 x 2^-floor((w-1)/12); FLOOR_w = 100,000 x 2^-floor((w-1)/12);
      C_w = min(TABLE_w, max(FLOOR_w, 2 x the largest uncapped week U among w-4..w-1)), fixed before week w starts.
  Week close: U_w = all activity raw + escrow (+ LP, referrals). s_w = min(1, 0.8 x C_w / U_w), frozen in the manifest.
      Activity credit = floor(s_w x raw). Genesis share S_w = 0.25 x s_w x U_w (= 20% of the week's total credit),
      split over Genesis wallets by sqrt(min(B_i, 250,000)). Credited_w = s_w U_w + S_w <= C_w. Unused cap is not carried.
  Genesis (closed set): beta KTK >= 1,000 at a past Base pin block, OR S0 >= 10,000 with a first mainnet position
      before 2026-10-14 00:00 UTC; funding clusters merged first; insiders excluded. Beta Genesis wallets get a one-time
      grant min(50,000, 100 x sqrt(B)); S0 gets no grant. No per-$ Genesis multiplier.
  Leaf: S0 + grant + sum of visible credits (activity + released escrow + Genesis share). Never decreases.
      Beta KTK is already minted on Base and is NEVER in a leaf (the scorer asserts it); the model's per-wallet
      'visible balance' adds beta KTK back only to compare wallets.

ROUND 3 (verifier fixes applied in this file; config version 3)
  - LP raw is paid only on LP that backs open swaps: each pool's locked LP collateral, pro rata by LP shares
    (modelled as community LP x min(1, buyer collateral / (1.15 x LP TVL))). Idle deposits earn 0.
  - Founding Era ships OFF (x1 throughout); kept as a dial whose reading would use buyer collateral + utilized LP.
    A week-1 90d leg earns exactly the pre-10x rate, 1 per $1-day, before the weekly scale.
  - Loss release is netted per (funding cluster, market, maturities within 7 days): it applies only to the net
    losing collateral, so a hedged pair gets the +25% maturity part only. Cohorts: hedged_pair_share from scenarios.
  - One past cutoff, 2026-10-15 00:00 UTC, for both the beta pin and the S0 measure. Genesis = beta KTK >= 1,000 or any
    S0 earned by the cutoff; the Genesis weight uses S0 at the cutoff (window farming changes nothing); the S0 leaf
    is still S0 at T0.
  - T0 placeholder moves to Wed 21 Oct 2026 (earliest Wednesday the UI cutover can ship; the scorer can follow).
  - Gates in config: PROTOCOL_FEE_RATE > 0 and allowlisted markets / whitelisted tokens only; referral exclusions.
  - Reporting: beta-only shares and ranks next to every Genesis figure, means with medians, sigma range for the NEW
    median, Q1 cut with and without grants, LP whales, feasibility flags, S0 sensitivity, provisional-scale check.
"""

import datetime as dt
import hashlib
import json
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SCEN_PATH = os.path.join(HERE, "scenarios.json")
BVM_PATH = os.path.join(HERE, "beta_vs_mainnet.json")
TENORS = ["1d", "30d", "60d", "90d"]
TERM_DAYS = {"1d": 1, "30d": 30, "60d": 60, "90d": 90}
SCENARIOS = ["SLOW", "BASE", "BREAKOUT"]
SNAP = [4, 12, 26, 52]
BETA_CASES = ["verified", "x2", "central", "high"]
CASE_LABEL = {"verified": "verified lists", "x2": "x2 reading (1.02M incl. 0x6160/0x2A41)", "central": "central",
              "high": "high"}
HEADLINE_CASE = "verified"  # the only beta figure verified from the repo; smallest Genesis stock = conservative
NOTIONAL_PER_COLL_90D = 118.3  # scenarios.json conventions
TODAY = 10.0  # POINTS_PER_COLLATERAL_DAY (Season 0 only)
POSSIBLE_TEAM = ("0x616074f143306b4cefe272e546f73044e85c6d6d", "0x2a41e78396aa7766f0f04637783e3b90a07f64f6")
WHALE_SIZES = [2_000, 5_000, 10_000, 20_000, 100_000]

# ─── published config v3 ──────────────────────────────────────────────────────────────────────
CONFIG = {
    "name": "krystals-s1-step-down-genesis-share",
    "version": 3,
    "t0": "2026-10-21T00:00:00Z",  # PLACEHOLDER. T0 = the UI cutover deploy itself (Wed 00:00 UTC), announced at T0, never backdated
    "gates": {"protocolFeeRateGt0": True,
              "markets": "allowlisted or retired markets in packages/nextjs/market_whitelist.ts, swap token in "
                         "token_whitelist.json; the allowlist hash is pinned in every manifest next to the config sha256",
              "note": "buyer legs, LP, escrow and any TVL reading count only on these markets; T0 waits for both gates"},
    "provisional": "s_prov = min(s_{w-1}, 0.8 x C_w / U_{w-1}); shown as a separate 'pending (estimate)' line, never "
                   "added to a balance or used for rank",
    "weekBoundary": "Wednesday 00:00 UTC",
    "stepWeeks": 4,
    "seasonWeeks": 52,
    # weights: Krystals per $1,000 of collateral per day before levers and before the weekly scale
    "ratePer1kDay": [250, 200, 160, 125, 100, 80, 62.5, 50, 40, 31.25, 25, 20, 15.625],
    "legStep": "max(0, floor((entryWeek - 1) / 4)); FE tier of max(1, entryWeek); legs opened before T0 use step 0",
    "buyerTenor": {"1d": 1, "30d": 2, "60d": 3, "90d": 4},
    "termDays": TERM_DAYS,
    "closeBonus": {"maturity": 0.25, "lossAtMaturity": 0.50, "lossNetting": True,
                   "escrow": "0.75 x raw_d x s_v set aside weekly; released at maturity: 1/3 of it, plus the other 2/3 "
                             "on the net losing collateral (rate P&L excluding fees < 0) of the wallet's funding "
                             "cluster's legs on the same market maturing within 7 days of each other; early exit / "
                             "liquidation forfeit it all; forfeited escrow is never minted"},
    "sync": {"coldBuyerMult": 1.0, "hotLpMult": 1.0, "note": "ship at x1 until time-weighted utilization exists"},
    "lpFactor": 0.5,
    "lpBasis": "utilized",  # LP raw only on the pro-rata share of each pool's locked LP collateral (backing open swaps)
    "lpTenor": {"1d": 1, "30d": 2, "60d": 2.5, "90d": 3},
    "lpMinHoldHours": 24,
    "lpSelfMatch": "no LP raw on locked collateral that backs legs of the LP's own funding cluster",
    "foundingEra": [{"mult": 1.0}],  # OFF at launch (dial: x1.5 / x1.25 with the utilized reading below)
    "foundingEraBasis": "utilized",
    "foundingEraReading": "if switched on: 7-day time-weighted buyer collateral + utilized LP held >= 24h (treasury, "
                          "insiders and flagged clusters excluded); a tier ends at the next week start after two "
                          "consecutive weekly readings at or above its threshold, or after lastWeek; never steps back up",
    "genesis": {"betaMinKtk": 1000, "cutoff": "2026-10-15T00:00:00Z",
                "betaPin": "last Base block before the cutoff",
                "s0MinAtCutoff": 1, "s0Measure": "S0-to-date at the cutoff (same scorer, cutoff = 2026-10-15 00:00 UTC)",
                "s0Grant": False, "s0WeightFactor": 1.0,
                "grantK": 100, "grantCap": 50_000, "mult": 1.0, "allowanceUsd": 10_000,
                "clusters": "merge common-funding clusters before any threshold, grant or sqrt; known exchange, bridge "
                            "and faucet funders never link a cluster; clusters and the receiving address of each are "
                            "published in genesis.json with an appeal window before root 1"},
    "genesisShare": {"share": 0.20, "mode": "stream", "weightClip": 250_000, "activation": False,
                     "rule": "each week Genesis wallets receive share/(1-share) x the week's activity credit, i.e. 20% of "
                             "everything credited that week, split by sqrt(min(B, 250k)); it counts inside the weekly cap",
                     "activationOption": "if switched on: one Season 1 mainnet buyer leg >= $25 collateral or >= $250 "
                                         "LP held >= 7 days; un-activated share is held, released at activation, "
                                         "not minted if never activated in Season 1"},
    "cap": {"table0": 400_000, "floor0": 100_000, "halveEveryWeeks": 12, "demandMult": 2.0, "trailingWeeks": 4,
            "rule": "C_w = min(TABLE_w, max(FLOOR_w, 2 x max(U_{w-4..w-1}))); TABLE/FLOOR halve every 12 weeks; "
                    "after w52 the w49-52 values hold until a Season 2 config"},
    "ramp": {"mults": [0.25, 0.5, 0.75], "startCollateralDays": 500, "mode": "forfeit", "appliesTo": "non-Genesis",
             "counting": "collateral-days from T0 only"},
    "referral": {"bonus": 0.10, "capOfReferrerOwnRaw": 0.25,
                 "exclusions": "no credit inside a funding cluster; no reciprocal or cyclic bindings; the referee's "
                               "leg must pay a non-zero protocol fee"},
    "excluded": "insiders.json: team, treasury, deployer 0xFA2a...591A, and 0x6160..., 0x2A41... unless cleared",
    "arithmetic": "BigInt micro-Krystals, rational levers, floor once per (position, day); USDC/USDT = $1",
}

ASSUME = {  # behaviour, not config
    "heldToMaturityShare": {"1d": 1.0, "30d": 0.8, "60d": 0.8, "90d": 0.8},
    "losingShare": 0.5,  # half of legs close at a rate loss (one leg of every hedged pair)
    "poolUtilSpread": 2.0,  # per-pool utilization ~ uniform on [0, 2u] (only used if sync levers are switched on)
    "referredShare": 0.30,
    "referrerRawShare": 0.30,  # referrers' own raw as a share of all raw (for the 1/4 cap)
    "walletSizeSigma": 1.3,
    "s0ActiveWallets": 3,  # the 3 largest S0 wallets keep trading after T0 (they activate in week 1)
    "communityLp": "all attributed to NEW (conservative for the protection claim)",
    "betaActivation": "running max of beta_wallets_active; which wallets: van der Corput order over the size rank",
    "whale": "one NEW wallet, a 90d hedged pair (half the collateral each side) opened at T0 and rolled every 90 days",
}

S0_TOTAL = 500_000
S0_SPLIT = [0.55, 0.20, 0.12, 0.07, 0.04, 0.02]


def chash(cfg):
    return hashlib.sha256(json.dumps(cfg, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


# ─── curve primitives ─────────────────────────────────────────────────────────────────────────
def step_of(w):
    return max(0, (w - 1) // CONFIG["stepWeeks"])


def rate(step):  # Krystals per $1-day
    t = CONFIG["ratePer1kDay"]
    return t[min(max(0, step), len(t) - 1)] / 1000.0


def table_cap(w):
    c = CONFIG["cap"]
    return c["table0"] * 0.5 ** ((w - 1) // c["halveEveryWeeks"])


def floor_cap(w):
    c = CONFIG["cap"]
    return min(table_cap(w), c["floor0"] * 0.5 ** ((w - 1) // c["halveEveryWeeks"]))


def cap_for_week(w, u_hist):
    c = CONFIG["cap"]
    prev = [u_hist[v] for v in range(max(1, w - c["trailingWeeks"]), w)]
    dem = c["demandMult"] * max(prev) if prev else 0.0  # 2 x the largest uncapped week of the previous 4
    return min(table_cap(w), max(floor_cap(w), dem))


def alive_weeks(t):  # a leg opened in week v accrues in weeks v .. v + L - 1 and matures in week v + L - 1
    return math.ceil(TERM_DAYS[t] / 7)


def grant(b):
    g = CONFIG["genesis"]
    return 0.0 if b < g["betaMinKtk"] else min(g["grantCap"], g["grantK"] * math.sqrt(b))


def ramp_mult(k):  # k = weeks since the ramp started (0 = the week of the first $500 collateral-day)
    m = CONFIG["ramp"]["mults"]
    return m[k] if 0 <= k < len(m) else 1.0


def norm_cdf(x):
    return 0.5 * (1 + math.erf(x / math.sqrt(2)))


def frac_within(mean, cap, sigma):
    """E[min(X, cap)] / E[X] for lognormal X with this mean."""
    if mean <= 0:
        return 1.0
    mu = math.log(mean) - sigma * sigma / 2
    lc = math.log(cap)
    e = mean * norm_cdf((lc - mu - sigma * sigma) / sigma) + cap * (1 - norm_cdf((lc - mu) / sigma))
    return min(1.0, e / mean)


def p_cold(u):
    hi = ASSUME["poolUtilSpread"] * u
    return 1.0 if hi <= 0.30 else 0.30 / hi


def p_hot(u):
    hi = ASSUME["poolUtilSpread"] * u
    return 0.0 if hi <= 0.70 else 1 - 0.70 / hi


def release_frac(t, hedged=0.0):
    """Expected share of a leg's escrow ((maturity + loss) x raw x s) released at maturity. With loss netting, the
    hedged-pair share of collateral nets to zero losing collateral and gets the maturity part only."""
    cb = CONFIG["closeBonus"]
    esc = cb["maturity"] + cb["lossAtMaturity"]
    if esc <= 0:
        return 0.0
    lose = ASSUME["losingShare"] * ((1 - hedged) if cb.get("lossNetting") else 1.0)
    return ASSUME["heldToMaturityShare"][t] * (cb["maturity"] + cb["lossAtMaturity"] * lose) / esc


def whale_release(kind):
    """Share of the whale's escrow released at maturity, per its legs: a hedged pair nets to zero losing collateral."""
    cb = CONFIG["closeBonus"]
    esc = cb["maturity"] + cb["lossAtMaturity"]
    if esc <= 0 or kind == "lp":
        return 0.0
    loss = {"win": 0.0, "lose": 1.0, "pair": 0.0 if cb.get("lossNetting") else 0.5}[kind]
    return (cb["maturity"] + cb["lossAtMaturity"] * loss) / esc


def share_for_week(w):
    GS = CONFIG["genesisShare"]
    b = GS.get("byBlock")
    return b[min(len(b) - 1, (w - 1) // 12)] if b else GS["share"]


def envelope():
    """Most-boosted raw Krystals per $1 collateral-day on any post-T0 position (incl. its full close bonus)."""
    fe = max(t["mult"] for t in CONFIG["foundingEra"])
    cb = CONFIG["closeBonus"]
    buyer = rate(0) * 4 * fe * CONFIG["sync"]["coldBuyerMult"] * CONFIG["genesis"]["mult"] * (1 + cb["maturity"] + cb["lossAtMaturity"])
    lp = rate(0) * CONFIG["lpFactor"] * 3 * fe * CONFIG["sync"]["hotLpMult"] * CONFIG["genesis"]["mult"]
    return max(buyer, lp)


def vdc(n, base=2):  # van der Corput: a nested, evenly spread order over ranks
    v, den = 0.0, 1.0
    while n:
        n, r = divmod(n, base)
        den *= base
        v += r / den
    return v


# ─── data ─────────────────────────────────────────────────────────────────────────────────────
def load():
    with open(SCEN_PATH) as f:
        d = json.load(f)
    for s in SCENARIOS:
        assert len(d["scenarios"][s]["weeks"]) == 52, s
    with open(BVM_PATH) as f:
        bvm = json.load(f)
    d["_x2"] = {r["address"].lower(): float(r["x2_implied_min_holdings"]) for r in bvm["wallet_table"]}
    return d


def beta_wallets(d, case, include_team=False):
    out = []
    for w in d["cohorts"]["BETA"]["wallets"]:
        a = w["address"].lower()
        if w.get("insider") or (a in POSSIBLE_TEAM and not include_team):
            continue
        b = {"verified": w["est_low_ktk"], "x2": d["_x2"][a], "central": w["est_central_ktk"],
             "high": w["est_high_ktk"]}[case]
        out.append((a, float(b)))
    if case in ("central", "high"):
        out += [(f"klaim-only-{k}", 2500.0) for k in range(5)]  # scenarios.json use_in_sims
    return sorted(out, key=lambda x: -x[1])


def s0_balances():
    return [S0_TOTAL * x for x in S0_SPLIT]


S0_MERGED = False  # sensitivity: the S0 wallets are the first-activated beta wallets (one person, two cohorts)


def genesis_set(d, case, include_team=False):
    """Closed set at the 2026-10-15 cutoff. B = beta KTK + S0 at the cutoff (S0 at the cutoff ~ the S0 estimate)."""
    G = CONFIG["genesis"]
    clip = CONFIG["genesisShare"]["weightClip"]
    f0 = G.get("s0WeightFactor", 1.0)
    out = []
    for a, b in beta_wallets(d, case, include_team):
        if b >= G["betaMinKtk"]:
            out.append({"id": a, "cohort": "BETA", "B": b, "beta": b, "s0": 0.0, "grant": grant(b)})
    s0 = s0_balances()
    if S0_MERGED:
        order = sorted(range(len(out)), key=lambda i: vdc(i + 1))
        for k, b in enumerate(s0):
            g = out[order[k]]
            g["s0"] += b
            g["B"] += b
    else:
        for k, b in enumerate(s0):
            if b >= G["s0MinAtCutoff"]:
                out.append({"id": f"s0-{k}", "cohort": "S0", "B": b, "beta": 0.0, "s0": b,
                            "grant": grant(b) if G["s0Grant"] else 0.0})
    for g in out:
        g["weight"] = math.sqrt(min(g["beta"] + f0 * g["s0"], clip))
    return out


# ─── vintage book: buyer collateral by (cohort, tenor, entry week), with the close-bonus escrow ────
class Book:
    def __init__(self):
        self.pos = {}  # (cohort, tenor) -> list of [entry_week, amount, escrow_held, raw_this_week]

    def update(self, c, t, w, target):
        """Set end-of-week-w stock to target: survivors first, then new entries (or early exits). Returns forfeited escrow."""
        L = alive_weeks(t)
        lst = self.pos.setdefault((c, t), [])
        if w == 1 and not lst and t != "1d" and target > 0:  # stock open at T0 was opened before T0: step 0
            lst.extend([[1 - k, target / L, 0.0, 0.0] for k in range(L)])
            return 0.0
        if t == "1d":
            lst[:] = [[w, target, 0.0, 0.0]] if target > 0 else []
            return 0.0
        lst[:] = [p for p in lst if w - p[0] <= L - 1]
        alive = sum(p[1] for p in lst)
        forfeited = 0.0
        if alive > target and alive > 0:  # early exits: their escrow is forfeited
            f = target / alive
            for p in lst:
                forfeited += p[2] * (1 - f)
                p[1] *= f
                p[2] *= f
        elif target > alive:
            lst.append([w, target - alive, 0.0, 0.0])
        return forfeited

    def mature(self, w, hedged=0.0):
        """Pop legs whose last accrual week is w; return {cohort: (released, forfeited)}."""
        out = {}
        for (c, t), lst in self.pos.items():
            L = alive_weeks(t)
            keep = []
            rf = release_frac(t, hedged)
            for p in lst:
                if w - p[0] >= L - 1:
                    r, f = out.get(c, (0.0, 0.0))
                    out[c] = (r + rf * p[2], f + (1 - rf) * p[2])
                else:
                    keep.append(p)
            lst[:] = keep
        return out


# ─── season simulation ───────────────────────────────────────────────────────────────────────
def simulate(d, scen, case=HEADLINE_CASE, whale=None, use_cap=True, overrides=None, include_team=False):
    backup = json.loads(json.dumps(CONFIG))
    if overrides:
        for k, v in overrides.items():
            CONFIG[k] = v
    try:
        return _simulate(d, scen, case, whale, use_cap, include_team)
    finally:
        CONFIG.clear()
        CONFIG.update(backup)


def lp_util(r, extra_lp=0.0, extra_coll=0.0):
    """Share of LP that backs open swaps: locked LP ~ buyer collateral / 1.15 (scenarios.json convention), pro rata."""
    if CONFIG.get("lpBasis") != "utilized":
        return 1.0
    tot = r["lp_tvl_usd"] + extra_lp
    return min(1.0, (r["buyer_collateral_usd"] + extra_coll) / 1.15 / max(1.0, tot))


def _fe_schedule(rows):
    """FE tier per week: 7-day TWA reading = mean of the end-of-week stocks around it; two readings to step down."""
    tiers = CONFIG["foundingEra"]
    reading = {}

    def tvl(r):  # buyer collateral + utilized community LP (idle deposits cannot trip a tier)
        if CONFIG.get("foundingEraBasis") == "utilized":
            return r["buyer_collateral_usd"] + r["community_lp_usd"] * lp_util(r)
        return r["community_tvl_usd"]
    prev = tvl(rows[0])
    for r in rows:
        reading[r["week"]] = (prev + tvl(r)) / 2
        prev = tvl(r)
    k, fe = 0, {}
    for r in rows:
        w = r["week"]
        while "untilCommunityTvlUsd" in tiers[k]:
            t = tiers[k]
            two = w >= 3 and reading[w - 1] >= t["untilCommunityTvlUsd"] and reading[w - 2] >= t["untilCommunityTvlUsd"]
            if w > t["lastWeek"] or two:
                k += 1
            else:
                break
        fe[w] = tiers[k]["mult"]
    return fe


def _simulate(d, scen, case, whale, use_cap, include_team):
    rows = d["scenarios"][scen]["weeks"]
    GS = CONFIG["genesisShare"]
    phi, mode = GS["share"], GS["mode"]
    G = CONFIG["genesis"]
    sig = ASSUME["walletSizeSigma"]
    cb_cfg = CONFIG["closeBonus"]
    esc_rate = cb_cfg["maturity"] + cb_cfg["lossAtMaturity"]

    gen = genesis_set(d, case, include_team)
    for g in gen:
        g.update(vis=g["B"] + g["grant"], held_stream=0.0, held_esc=0.0, act=None, stream=0.0, activity=0.0, series=[])
    beta_g = sorted([g for g in gen if g["cohort"] == "BETA"], key=lambda g: -g["beta"])
    s0_g = sorted([g for g in gen if g["s0"] > 0], key=lambda g: -g["s0"])  # carries the S0 cohort's activity
    act_order = [beta_g[i] for i in sorted(range(len(beta_g)), key=lambda i: vdc(i + 1))]
    Wsum = sum(g["weight"] for g in gen) or 1.0
    s0_outside = 0.0 if S0_MERGED else sum(b for b in s0_balances() if b < G["s0MinAtCutoff"])  # S0 outside Genesis
    grants = sum(g["grant"] for g in gen)

    fe_at = _fe_schedule(rows)
    fe_entry = lambda v: fe_at[max(1, v)]  # noqa: E731
    book = Book()
    u_hist = {}
    joiners = []  # [week, count]
    prev_beta_active = 0
    n_act_beta = 0
    vis = {"G": sum(g["vis"] for g in gen), "S0X": s0_outside, "NEW": 0.0, "WHALE": 0.0}
    held_esc = {"S0": 0.0, "BETA": 0.0, "NEW": 0.0, "WHALE": 0.0}
    tot_forfeit_esc = 0.0
    new_vis_week = {}
    ramp_agg = {}
    ncum = {}
    out = []
    credited_cum = 0.0
    # whale state (daily)
    wh = None
    if whale:
        wh = {"X": whale["collateral"], "from": whale.get("from_week", 1), "until": whale.get("until_week", 10 ** 6),
              "kind": whale.get("kind", "pair"), "legs": {}, "vis": 0.0, "acc_cum": 0.0}

    for r in rows:
        w = r["week"]
        e = step_of(w)
        live_fe = fe_at[w]
        phi = share_for_week(w)
        wh_on = bool(wh and wh["from"] <= w <= wh["until"])
        util = lp_util(r, extra_lp=wh["X"] if (wh_on and wh["kind"] == "lp") else 0.0,
                       extra_coll=wh["X"] if (wh_on and wh["kind"] != "lp") else 0.0)

        # joiners (new wallets that are not returning beta wallets); the ramp starts in the join week
        d_beta = max(0, r["beta_wallets_active"] - prev_beta_active)
        prev_beta_active = r["beta_wallets_active"]
        n_new = max(0, r["new_wallets"] - d_beta)
        if n_new:
            joiners.append([w, n_new])
        n_cum = sum(j[1] for j in joiners)
        ncum[w] = n_cum
        R = (sum(j[1] * ramp_mult(w - j[0]) for j in joiners) / n_cum) if n_cum else 1.0
        ramp_agg[w] = R

        coll = r["buyer_collateral_usd"] or 1.0
        cb = r["buyer_collateral_by_cohort_usd"]
        share = {"S0": cb["s0"] / coll, "BETA": cb["beta"] / coll, "NEW": cb["new"] / coll}
        mix = r["tenor_mix_collateral"]
        forf = 0.0
        for c in share:
            for t in TENORS:
                forf += book.update(c, t, w, cb[c.lower()] * mix[t])

        u = r["implied_utilization"]
        sync = 1 + (CONFIG["sync"]["coldBuyerMult"] - 1) * p_cold(u)
        hot = 1 + (CONFIG["sync"]["hotLpMult"] - 1) * p_hot(u)
        active = {"BETA": max(1, r["beta_wallets_active"]), "S0": ASSUME["s0ActiveWallets"]}
        gen_eff = {"NEW": 1.0}
        for c in ("BETA", "S0"):
            mean_pos = cb[c.lower()] / active[c]
            fin = frac_within(mean_pos, G["allowanceUsd"], sig) if mean_pos > 0 else 1.0
            gen_eff[c] = fin * G["mult"] + (1 - fin)

        # accrual raw per vintage (rate and FE locked at entry), then cohort totals
        acc = {}
        loose_forfeit = {"S0": 0.0, "BETA": 0.0, "NEW": 0.0}  # raw with no surviving vintage: escrow forfeits
        for c in ("S0", "BETA", "NEW"):
            days_c = r["buyer_collateral_usd_days"] * share[c]
            a = 0.0
            mult = gen_eff[c] * (R if c == "NEW" else 1.0) * sync
            for t in TENORS:
                lst = book.pos.get((c, t), [])
                tot = sum(p[1] for p in lst)
                base = days_c * mix[t] * CONFIG["buyerTenor"][t] * mult
                if base <= 0:
                    for p in lst:
                        p[3] = 0.0
                    continue
                if tot <= 0:
                    k = base * rate(e) * live_fe
                    a += k
                    loose_forfeit[c] += k
                    continue
                for p in lst:
                    k = base * (p[1] / tot) * rate(step_of(p[0])) * fe_entry(p[0])
                    p[3] = k
                    a += k
            acc[c] = a
        lp_mix = r["tenor_mix_lp"]
        lp_ten = sum(lp_mix[t] * CONFIG["lpTenor"][t] for t in TENORS)
        lp_raw = util * r["community_lp_usd_days"] * rate(e) * CONFIG["lpFactor"] * lp_ten * hot * live_fe * R
        base_all = sum(acc.values()) + lp_raw

        # whale: daily legs (90d buyer legs rolled every 90 days from its first day, or a parked 90d LP position)
        wh_acc = 0.0
        wh_leg_raw = {}
        if wh_on:
            d0 = 7 * (wh["from"] - 1)
            rm = ramp_mult(w - wh["from"])
            for day in range(7 * (w - 1), 7 * w):
                k = (day - d0) // 90
                ew = (d0 + 90 * k) // 7 + 1
                if wh["kind"] == "lp":
                    x = util * wh["X"] * rate(e) * CONFIG["lpFactor"] * 3 * live_fe * hot * rm
                else:
                    x = wh["X"] * rate(step_of(ew)) * 4 * fe_entry(ew) * sync * rm
                wh_leg_raw[k] = wh_leg_raw.get(k, 0.0) + x
                wh_acc += x
        base_all += wh_acc
        wh_esc = 0.0 if not wh or wh["kind"] == "lp" else esc_rate
        rcap = CONFIG["referral"]["capOfReferrerOwnRaw"] * ASSUME["referrerRawShare"] * base_all
        ref = min(CONFIG["referral"]["bonus"] * ASSUME["referredShare"] * base_all, rcap)

        s0_in_g = bool(s0_g)  # S0 activity counts as Genesis only if S0 Genesis wallets exist
        A_G = (acc["BETA"] + (acc["S0"] if s0_in_g else 0.0)) * (1 + esc_rate)
        A_N = (acc["NEW"] + (0.0 if s0_in_g else acc["S0"])) * (1 + esc_rate) + lp_raw + ref + wh_acc * (1 + wh_esc)
        U = A_G + A_N
        u_hist[w] = U
        C = cap_for_week(w, u_hist) if use_cap else float("inf")
        if mode == "stream":
            s = min(1.0, (1 - phi) * C / U) if U > 0 else 1.0
            S = phi / (1 - phi) * s * U
        elif mode == "floor":
            s = min(1.0, C / U) if U > 0 else 1.0
            S = 0.0
            if s * A_G < phi * s * U:
                s = min(1.0, (1 - phi) * C / A_N)
                S = max(0.0, phi * s * A_N / (1 - phi) - s * A_G)
        elif mode == "capStream":
            S = phi * C if use_cap else phi / (1 - phi) * U
            s = min(1.0, (1 - phi) * C / U) if (U > 0 and use_cap) else 1.0
        else:  # "none"
            s = min(1.0, C / U) if U > 0 else 1.0
            S = 0.0
        credited = s * U + S
        credited_cum += credited
        gen_credited = s * A_G + S

        # credit activity: visible accrual, escrow held per vintage
        for (c, t), lst in book.pos.items():
            for p in lst:
                p[2] += esc_rate * p[3] * s
                p[3] = 0.0
        # escrow forfeits: early exits (book.update), raw with no surviving vintage, and the non-released part at maturity
        tot_forfeit_esc += forf + sum(esc_rate * loose_forfeit[c] * s for c in loose_forfeit)
        vis_inc = {"S0": s * acc["S0"], "BETA": s * acc["BETA"], "NEW": s * (acc["NEW"] + lp_raw + ref)}
        matured = book.mature(w, r.get("hedged_pair_share", 0.0))
        for c in ("S0", "BETA", "NEW"):
            rel, ff = matured.get(c, (0.0, 0.0))
            vis_inc[c] += rel
            tot_forfeit_esc += ff
            held_esc[c] = sum(p[2] for (cc, t), lst in book.pos.items() if cc == c for p in lst)

        # whale credit (exact): visible accrual, escrow per leg, release at maturity per whale_release (a netted pair
        # gets the maturity part only)
        if wh:
            if wh_on:
                for k, x in wh_leg_raw.items():
                    wh["legs"][k] = wh["legs"].get(k, 0.0) + wh_esc * x * s
                wh["vis"] += s * wh_acc
                wh["acc_cum"] += wh_acc
            last_day = 7 * w - 1
            d0 = 7 * (wh["from"] - 1)
            rf_w = whale_release(wh["kind"])
            for k in sorted(list(wh["legs"])):
                if d0 + 90 * k + 89 <= last_day:
                    rel = wh["legs"].pop(k)
                    wh["vis"] += rel * rf_w
                    tot_forfeit_esc += rel * (1 - rf_w)
            held_esc["WHALE"] = sum(wh["legs"].values())
            vis["WHALE"] = wh["vis"]

        # Genesis activation (paid mainnet action) and per-wallet credit
        n_act_beta = max(n_act_beta, r["beta_wallets_active"], 1 if cb["beta"] > 0 else 0)
        for g in act_order[:n_act_beta]:
            if g["act"] is None:
                g["act"] = w
        if cb["s0"] > 0:
            for g in s0_g[:ASSUME["s0ActiveWallets"]]:
                if g["act"] is None:
                    g["act"] = w
        act_beta = [g for g in beta_g if g["act"] is not None]
        act_s0 = [g for g in s0_g if g["act"] is not None]
        for grp, c in ((act_beta, "BETA"), (act_s0, "S0")):
            if grp and (c == "BETA" or s0_in_g):
                for g in grp:
                    g["vis"] += vis_inc[c] / len(grp)
                    g["activity"] += vis_inc[c] / len(grp)
                    g["held_esc"] = held_esc[c] / len(grp)
            else:  # activity with no Genesis wallet to carry it (S0 below threshold): non-Genesis
                vis["S0X"] += vis_inc[c]
        s_vis = 0.0
        for g in gen:
            part = S * g["weight"] / Wsum
            g["stream"] += part
            if not (GS["activation"] and g["act"] is None):
                s_vis += part
            if GS["activation"] and g["act"] is None:
                g["held_stream"] += part
            else:
                g["vis"] += part + g["held_stream"]
                g["held_stream"] = 0.0
            g["series"].append(g["vis"])
        vis["G"] = sum(g["vis"] for g in gen)
        vis["NEW"] += vis_inc["NEW"]
        new_vis_week[w] = vis_inc["NEW"]
        held_G = sum(g["held_stream"] for g in gen) + held_esc["S0"] + held_esc["BETA"]
        held_all = held_G + held_esc["NEW"] + held_esc["WHALE"]
        tot = sum(vis.values())
        beta_vis = sum(g["vis"] for g in beta_g)
        out.append({
            "phi": phi, "util": util, "buyer_cdays": r["buyer_collateral_usd_days"], "lp_raw": lp_raw,
            "beta_share": beta_vis / tot, "beta_vis": beta_vis, "grants_beta": sum(g["grant"] for g in beta_g),
            "week": w, "step": e, "rate": rate(e), "fe": live_fe, "R": R, "uncapped": U, "A_G": A_G, "A_N": A_N,
            "cap": C, "table": table_cap(w), "floor": floor_cap(w), "scale": s, "stream": S,
            "credited": credited, "gen_credited": gen_credited, "credited_cum": credited_cum,
            "gen_credited_live": s * A_G + s_vis,
            "lp_credit": s * lp_raw, "vis": dict(vis), "leaf_total": tot, "held_all": held_all, "held_G": held_G,
            "genesis_share": vis["G"] / tot, "genesis_share_incl_held": (vis["G"] + held_G) / (tot + held_all),
            "genesis_stock_only": (sum(g["B"] + g["grant"] for g in gen)) / tot,
            "whale_share": vis["WHALE"] / tot, "whale_vis": vis["WHALE"],
            "new_wallets_cum": n_cum, "today_ref": r["ref_points_buyers_at_10"],
            "s0_cdays": r["buyer_collateral_usd_days"] * share["S0"],
            "s0_credit": s * acc["S0"] * (1 + esc_rate * release_frac("90d", r.get("hedged_pair_share", 0.0)))
                         + sum(S * g["weight"] / Wsum for g in s0_g),
            "eff90_per1k": rate(e) * 4 * live_fe * 1000,  # this week's table weight for a new 90d leg
        })
    # season end: un-activated Genesis share is not minted
    forfeit_stream = sum(g["held_stream"] for g in gen) if GS["activation"] else 0.0
    meta = {"gen": gen, "grants": grants, "n_genesis": len(gen), "n_beta_genesis": len(beta_g), "n_s0_genesis": len(s0_g),
            "forfeit_stream": forfeit_stream, "forfeit_escrow": tot_forfeit_esc, "new_vis_week": new_vis_week,
            "ramp_agg": ramp_agg, "ncum": ncum, "joiners": [list(j) for j in joiners],
            "season_table_sum": sum(table_cap(w) for w in range(1, 53)), "fe_at": fe_at}
    return out, meta


# ─── per-wallet distributions ─────────────────────────────────────────────────────────────────
def quantile(vals, q):
    v = sorted(vals)
    if not v:
        return 0.0
    x = q * (len(v) - 1)
    lo = int(math.floor(x))
    hi = min(len(v) - 1, lo + 1)
    return v[lo] + (v[hi] - v[lo]) * (x - lo)


def _new_wallet_mix(meta, at=52):
    """NEW wallets by join week: expected balance (equal share of each week's NEW credit among joined wallets,
    ramp-weighted). Each join-week group is then spread by a lognormal size factor (mean 1)."""
    K = []
    for j, n in meta["joiners"]:
        if j > at:
            continue
        k = 0.0
        for w in range(j, at + 1):
            nc, R = meta["ncum"][w], meta["ramp_agg"][w]
            if nc and R > 0:
                k += meta["new_vis_week"][w] * ramp_mult(w - j) / (nc * R)
        K.append((n, max(k, 1e-9)))
    return K


def new_wallet_cdf(meta, x, at=52, sigma=None, K=None):
    sig = sigma or ASSUME["walletSizeSigma"]
    K = K if K is not None else _new_wallet_mix(meta, at)
    N = sum(n for n, _ in K)
    if not N:
        return 1.0
    return sum(n * norm_cdf((math.log(x / k) + sig * sig / 2) / sig) for n, k in K) / N


def new_wallet_quantiles(sim, meta, qs=(0.25, 0.5, 0.75), at=52, sigma=None):
    K = _new_wallet_mix(meta, at)
    if not sum(n for n, _ in K):
        return {q: 0.0 for q in qs}
    res = {}
    for q in qs:
        lo, hi = 1e-6, 1e12
        for _ in range(120):
            mid = math.sqrt(lo * hi)
            if new_wallet_cdf(meta, mid, at, sigma, K) < q:
                lo = mid
            else:
                hi = mid
        res[q] = hi
    return res


def new_wallet_mean(sim, at=52):
    o = sim[at - 1]
    return o["vis"]["NEW"] / o["new_wallets_cum"] if o["new_wallets_cum"] else 0.0


def genesis_quantiles(meta, week=52, incl_held=False, cohort=None):
    vals = []
    for g in meta["gen"]:
        if cohort and g["cohort"] != cohort:
            continue
        v = g["series"][week - 1]
        if incl_held and week == 52:
            v += g["held_stream"] + g["held_esc"]
        vals.append(v)
    return vals


def mean(v):
    return sum(v) / len(v) if v else 0.0


# ─── formatting ─────────────────────────────────────────────────────────────────────────────
def fk(x):
    a = abs(x)
    if a >= 1e9:
        return f"{x / 1e9:.2f}B"
    if a >= 1e6:
        return f"{x / 1e6:.2f}M"
    if a >= 1e3:
        return f"{x / 1e3:.1f}k"
    return f"{x:.0f}" if a >= 10 else f"{x:.2f}"


def fusd(x):
    if x == float("inf"):
        return "n/a"
    return "$" + fk(x) if x >= 1000 else f"${x:,.0f}"


def pct(x):
    return f"{100 * x:.1f}%" if x >= 0.001 else f"{100 * x:.2f}%"


def table(head, rows):
    out = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    return "\n".join(out)


def t0_date():
    return dt.date.fromisoformat(CONFIG["t0"][:10])


def date_of_week(w):  # week w starts T0 + 7(w-1) days
    return (t0_date() + dt.timedelta(days=7 * (w - 1))).strftime("%a %d %b %Y")


def passes(meta, whale_vis, week, cohort=None):
    return sum(1 for g in meta["gen"] if (cohort is None or g["cohort"] == cohort) and g["series"][week - 1] < whale_vis)


def v1_whale_compare(d):
    """Run the v1 simulator (final.py, same folder) with its own whale model on its 'low' (verified lists) case."""
    path = os.path.join(HERE, "final.py")
    if not os.path.exists(path):
        return None
    import importlib.util
    spec = importlib.util.spec_from_file_location("krystals_v1", path)
    v1 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(v1)
    d1 = v1.load()
    out = []
    for sc in SCENARIOS:
        for X in (2_000, 10_000, 100_000):
            sim, _ = v1.simulate(d1, sc, "low", whale={"collateral": X, "from_week": 1})
            out.append((sc, X, sim[51]["share"]["WHALE"], sim[12]["genesis_share"], sim[51]["genesis_share"]))
    return out


def size_to_pass(d, scen, week, q, case=HEADLINE_CASE, kind="pair", cohort=None, until=None):
    """Smallest T0 whale (90d collateral, or parked LP) whose visible balance exceeds the q-quantile wallet at `week`."""
    def ok(x):
        wh = {"collateral": x, "from_week": 1, "kind": kind}
        if until:
            wh["until_week"] = until
        sim, meta = simulate(d, scen, case, whale=wh)
        tgt = quantile([g["series"][week - 1] for g in meta["gen"] if cohort is None or g["cohort"] == cohort], q)
        return sim[week - 1]["whale_vis"] > tgt
    lo, hi = 1.0, 1e8
    if not ok(hi):
        return float("inf")
    for _ in range(30):
        mid = math.sqrt(lo * hi)
        if ok(mid):
            hi = mid
        else:
            lo = mid
    return hi


def t0_util(d, scen, X, kind):
    r = d["scenarios"][scen]["weeks"][0]
    if kind == "lp":
        return r["buyer_collateral_usd"] / (1.15 * (r["lp_tvl_usd"] + X))
    return (r["buyer_collateral_usd"] + X) / (1.15 * r["lp_tvl_usd"])


# ─── report ─────────────────────────────────────────────────────────────────────────────────
def main(argv):
    global S0_TOTAL, S0_MERGED
    d = load()
    P = print
    P(f"# Krystals Season 1, round 3: Step-Down + Genesis Share  (config {CONFIG['name']} v{CONFIG['version']}, "
      f"sha256 {chash(CONFIG)[:16]})")
    P("Scenarios: scenarios.json (modelled). ALL USD, S0 AND BETA FIGURES ARE ESTIMATES; no chain or indexer access. "
      f"Headline beta case: {CASE_LABEL[HEADLINE_CASE]} (the only verified one); possible team wallets 0x6160/0x2A41 "
      f"excluded. S0 is an estimate ({fk(S0_TOTAL)} across {len(S0_SPLIT)} wallets, range 4k-1.5M); every Genesis "
      f"figure below has a beta-only figure next to it.\n")

    gen0 = genesis_set(d, HEADLINE_CASE)
    beta0 = [g for g in gen0 if g["cohort"] == "BETA"]
    grants0 = sum(g["grant"] for g in gen0)
    tsum = sum(table_cap(w) for w in range(1, 53))

    # 1. public curve: cap schedule first, then weights
    P(f"## 1. Public curve (T0 placeholder {date_of_week(1)}, the UI cutover deploy; all times 00:00 UTC)\n")
    P("### 1a. Weekly cap schedule (the supply curve)\n")
    rows = []
    for e in range(13):
        w0 = 1 + 4 * e
        rows.append([e, f"w{w0}-{w0 + 3}", date_of_week(w0), f"{table_cap(w0):,.0f}", f"{floor_cap(w0):,.0f}",
                     f"{4 * table_cap(w0):,.0f}"])
    P(table(["Step", "Weeks", "Starts", "Weekly cap (max)", "Slow-week floor", "Max for the 4 weeks"], rows))
    P(f"\nThis week's cap = min(weekly cap, max(slow-week floor, {CONFIG['cap']['demandMult']:g} x the largest uncapped "
      f"week of the previous {CONFIG['cap']['trailingWeeks']})), set before the week starts; the weekly cap halves "
      f"every 12 weeks; after week 52 the step-12 values hold until a Season 2 config. Season 1 adds at most "
      f"{tsum:,.0f} Krystals through weekly caps, plus one-time grants to {len(beta0)} beta Genesis wallets totalling "
      f"{grants0:,.0f} on the verified lists (exact figure from genesis.json). Each week 20% of credited Krystals goes "
      f"to Genesis wallets, inside the cap.")
    P("\n### 1b. Weights (Krystals per $1,000 of collateral per day, before the weekly scale)\n")
    rows = []
    for e in range(13):
        w0 = 1 + 4 * e
        r = rate(e) * 1000
        rows.append([e, date_of_week(w0), f"{r:g}", f"{2 * r:g}", f"{3 * r:g}", f"{4 * r:g}",
                     f"{r * CONFIG['lpFactor']:g}"])
    P(table(["Step", "Starts", "1d (x1)", "30d (x2)", "60d (x3)", "90d (x4)",
             "LP on locked collateral (x1/2, then LP tenor 1 / 2 / 2.5 / 3)"], rows))
    P(f"\nA buyer leg keeps the step of the week it opened for its 1/30/60/90-day term; LP earns at the current step, "
      f"only on its share of the pool's locked collateral. Close bonus: up to 75% more is set aside at each week's "
      f"scale; 25% is added at maturity, the other 50% only on net losing collateral at maturity; early exit or "
      f"liquidation forfeits it. Founding Era: off (x1). Season 0 (to T0): 10,000 per $1k-day flat, frozen. "
      f"Most-boosted post-T0 position: {envelope():.3f} per $1-day (<= 10), "
      f"{envelope() * (1 + CONFIG['referral']['capOfReferrerOwnRaw']):.3f} per own $1-day with the referral cap.")

    sims = {s: simulate(d, s) for s in SCENARIOS}

    # 2. headline per scenario
    P("\n## 2. Headline (verified-lists Genesis set, no whale)\n")
    P("### 2a. Krystals minted: Season 1 vs today's rule (10 per $1-day, buyers only, no levers)\n")
    rows = []
    for s in SCENARIOS:
        sim, meta = sims[s]
        q1 = sum(o["credited"] for o in sim[:13])
        yr = sum(o["credited"] for o in sim)
        t1 = sum(o["today_ref"] for o in sim[:13])
        ty = sum(o["today_ref"] for o in sim)
        cd1 = sum(o["buyer_cdays"] for o in sim[:13])
        bind_s = [o["week"] for o in sim if o["scale"] < 0.999]
        held52 = sim[51]["held_all"] - sum(g["held_stream"] for g in meta["gen"])
        rows.append([s, fk(q1), fk(t1), f"{t1 / q1:.1f}x", f"{t1 / (q1 + meta['grants']):.1f}x",
                     f"{q1 / cd1:.2f} / {(q1 + meta['grants']) / cd1:.2f}", fk(yr), fk(ty), f"{ty / yr:.0f}x",
                     fk(sum(o["cap"] for o in sim)), fk(sum(o["lp_credit"] for o in sim)), fk(meta["forfeit_escrow"]),
                     fk(held52), fk(yr - meta["forfeit_stream"] - meta["forfeit_escrow"] - held52), fk(meta["grants"]),
                     f"{len(bind_s)} ({'w' + str(bind_s[0]) + '-' if bind_s else ''}{'w' + str(bind_s[-1]) if bind_s else ''})",
                     f"{min(o['scale'] for o in sim):.2f}"])
    P(table(["Scenario", "Q1 credited", "Q1 today's rule", "Q1 cut", "Q1 cut incl. grants",
             "Q1 Krystals per buyer $1-day (excl. / incl. grants; pre-10x rule = 1)", "Year credited",
             "Year today's rule", "Year cut", "Sum of this season's caps (table 9.1M)", "LP credited (year)",
             "Close-bonus escrow forfeited (never minted)", "Escrow still held at w52", "In leaves by w52",
             "One-time grants",
             "Weeks scaled (s<1)", "Min scale"], rows))
    P(f"\nPer real early user: a 90d leg opened in week 1 earns {rate(0) * 4:.2f} per $1-day before the weekly scale "
      f"(the pre-10x rate), +25% at maturity, or +75% on net losing collateral at maturity: {10 / (rate(0) * 4 * 1.75):.1f}-"
      f"{10 / (rate(0) * 4):.0f}x less than 10 today. The all-in column adds LP, referrals, the Genesis share, "
      f"escrow and (right) grants, divided by buyer $-days only.")
    rows = []
    for s in SCENARIOS:
        sim, _ = sims[s]
        k = sum(o["s0_credit"] for o in sim[:13])
        cd = sum(o["s0_cdays"] for o in sim[:13])
        rows.append([s, fk(cd), fk(k), f"{k / cd:.2f}", f"{TODAY / (k / cd):.1f}x"])
    P(table(["Scenario", "S0 cohort Q1 collateral-days", "S0 Q1 Krystals (activity + expected close bonus + Genesis share)",
             "per $1-day", "cut vs 10"], rows))

    P("\n### 2b. Weekly path\n")
    for s in SCENARIOS:
        sim, meta = sims[s]
        rows = []
        for w in (1, 2, 4, 8, 12, 13, 20, 26, 39, 52):
            o = sim[w - 1]
            prev_s = sim[w - 2]["scale"] if w > 1 else 1.0
            s_prov = min(prev_s, min(1.0, 0.8 * o["cap"] / sim[w - 2]["uncapped"])) if w > 1 else 1.0
            rows.append([w, o["step"], fk(o["uncapped"]), fk(o["table"]), fk(o["cap"]), f"{o['scale']:.2f}",
                         f"{s_prov:.2f}", f"{o['util']:.1%}", fk(o["stream"]), fk(o["credited"]),
                         pct(o["gen_credited"] / o["credited"]), f"{o['eff90_per1k'] * prev_s:.0f}",
                         fk(o["credited_cum"] + meta["grants"])])
        P(f"**{s}**: {d['scenarios'][s]['description']}\n")
        P(table(["Week", "Step", "Uncapped U", "Table cap", "This week's cap", "Scale s_w", "Pending estimate s_prov",
                 "LP utilization", "Genesis share paid", "Credited", "Genesis % of week",
                 "Effective new-90d per $1k-day (weight x last s)", "Since T0 incl. grants"], rows))
        P("")

    P("### 2c. Share of all Krystals held by Genesis wallets and by beta wallets only (visible; beta-only excludes the "
      "estimated S0 wallets)\n")
    rows = []
    for s in SCENARIOS:
        sim, _ = sims[s]
        rows.append([s] + [f"{pct(sim[w - 1]['genesis_share'])} / {pct(sim[w - 1]['beta_share'])}" for w in SNAP]
                    + [pct(sim[51]["genesis_share_incl_held"]), pct(sim[51]["genesis_stock_only"])])
    P(table(["Scenario"] + [f"w{w} Genesis / beta-only" for w in SNAP] + ["w52 Genesis incl. held escrow",
                                                                         "w52 Genesis stock + grant only"], rows))

    P("\n### 2d. Per wallet at w52, visible: Genesis and beta vs NEW wallets (medians, P25s and means)\n")
    rows = []
    for s in SCENARIOS:
        sim, meta = sims[s]
        gv = genesis_quantiles(meta)
        bv = genesis_quantiles(meta, cohort="BETA")
        nq = new_wallet_quantiles(sim, meta)
        nm = nq[0.5]
        lo_s = new_wallet_quantiles(sim, meta, qs=(0.5,), sigma=0.6)[0.5]
        hi_s = new_wallet_quantiles(sim, meta, qs=(0.5,), sigma=1.8)[0.5]
        above = 1 - new_wallet_cdf(meta, quantile(bv, 0.5))
        rows.append([s, f"{len(gv)}", f"{fk(quantile(gv, .5))} / {fk(quantile(gv, .25))} / {fk(mean(gv))}",
                     f"{len(bv)}", f"{fk(quantile(bv, .5))} / {fk(quantile(bv, .25))} / {fk(mean(bv))}",
                     f"{sim[51]['new_wallets_cum']}",
                     f"{fk(nm)} / {fk(nq[0.25])} / {fk(nq[0.75])} / {fk(new_wallet_mean(sim))}",
                     f"{fk(lo_s)} - {fk(hi_s)}", pct(above),
                     f"{quantile(bv, .5) / nm:.1f}x ({quantile(bv, .5) / lo_s:.1f}x - {quantile(bv, .5) / hi_s:.1f}x)",
                     f"{mean(bv) / new_wallet_mean(sim):.1f}x"])
    P(table(["Scenario", "Genesis n", "Genesis median / P25 / mean", "Beta n", "Beta median / P25 / mean", "NEW n",
             "NEW median / P25 / P75 / mean", "NEW median if sigma 0.6 - 1.8 (1.3 assumed)",
             "NEW wallets above the beta median", "Beta median / NEW median (sigma range)", "Beta mean / NEW mean"], rows))
    for sc in SCENARIOS:
        sim, meta = sims[sc]
        bser = [g["series"] for g in meta["gen"] if g["cohort"] == "BETA"]
        path = []
        for w in (13, 20, 26, 39, 52):
            o = sim[w - 1]
            if o["new_wallets_cum"] >= 10:
                path.append(f"w{w} {fk(o['vis']['NEW'] / o['new_wallets_cum'])} vs {fk(mean([x[w - 1] for x in bser]))}")
        P(f"\n{sc}: mean NEW wallet vs mean beta wallet (all community LP and referral credit is attributed to NEW; only "
          f"weeks with 10+ NEW wallets): " + "; ".join(path) + ".")

    # 3. passive beta wallet
    P("\n## 3. Passive beta wallet (never trades on mainnet): what it ends Season 1 with\n")
    rows = []
    for case in BETA_CASES:
        for s in SCENARIOS:
            _, meta_a = simulate(d, s, case, overrides={"genesisShare": dict(CONFIG["genesisShare"], activation=True)})
            simn, meta_n = simulate(d, s, case)
            beta_a = [g for g in meta_a["gen"] if g["cohort"] == "BETA"]
            beta_n = {g["id"]: g for g in meta_n["gen"] if g["cohort"] == "BETA"}
            stock = [g["B"] + g["grant"] for g in beta_a]
            with_stream = [g["B"] + g["grant"] + beta_n[g["id"]]["stream"] for g in beta_a]
            rows.append([CASE_LABEL[case], s, f"{len(stock)}", f"{fk(quantile([g['B'] for g in beta_a], .5))}",
                         f"{fk(quantile(stock, .5))} / {fk(quantile(stock, .25))} / {fk(max(stock))}",
                         f"{fk(quantile(with_stream, .5))} / {fk(quantile(with_stream, .25))} / {fk(max(with_stream))}",
                         fk(new_wallet_quantiles(simn, meta_n, qs=(0.5,))[0.5])])
    P(table(["Beta case", "Scenario", "Beta Genesis wallets", "Median held at pin",
             "If activation were required: median / P25 / top = stock + grant only",
             "This config (no activation): stock + grant + Genesis share, median / P25 / top", "NEW median w52"], rows))

    # 4. whale probe
    P("\n## 4. One new wallet from T0 (buyer: 90d hedged pair, rolled; LP: parked 90d LP); verified-lists Genesis set "
      f"({len(gen0)} wallets: {len(beta0)} beta + {len(gen0) - len(beta0)} S0)\n")
    rows = []
    whale_runs = {}
    probes = [(s, X, "pair", None, 1) for s in SCENARIOS for X in WHALE_SIZES]
    probes += [("SLOW", X, "lp", None, 1) for X in (20_000, 25_000, 100_000)] + [("SLOW", 50_000, "lp", 4, 1),
                                                                                 ("SLOW", 20_000, "lp", None, 30)]
    probes += [("BASE", 100_000, "lp", None, 1), ("SLOW", 500, "win", None, 2), ("SLOW", 8_000, "pair", None, 18)]
    for s, X, kind, until, fw in probes:
        sim0, meta0 = sims[s]
        wh = {"collateral": X, "from_week": fw, "kind": kind}
        if until:
            wh["until_week"] = until
        simw, metaw = simulate(d, s, whale=wh)
        whale_runs[(s, X, kind, until, fw)] = (simw, metaw)
        n, nb = metaw["n_genesis"], metaw["n_beta_genesis"]
        pas = [passes(metaw, simw[w - 1]["whale_vis"], w) for w in (5, 13, 52)]
        pasb = [passes(metaw, simw[w - 1]["whale_vis"], w, "BETA") for w in (5, 13)]
        u0 = t0_util(d, s, X, kind)
        label = {"pair": "90d pair", "lp": "parked LP", "win": "90d single leg (wins)"}[kind]
        when = f"w{fw}" + (f"-w{until}" if until else "")
        feas = "needs own LP" if (kind != "lp" and fw == 1 and u0 > 0.85) else ""
        rows.append([s, f"{label} {when}", fusd(X), (f"{u0:.0%}" if fw == 1 else "-") + (f" ({feas})" if feas else ""),
                     fk(simw[4]["whale_vis"]), f"{pas[0]}/{n}; beta {pasb[0]}/{nb}", f"{pas[1]}/{n}; beta {pasb[1]}/{nb}",
                     f"{pas[2]}/{n}", pct(simw[51]["whale_share"]),
                     f"{pct(simw[51]['genesis_share'])} / {pct(simw[51]['beta_share'])}",
                     f"{pct(sim0[51]['genesis_share'])} / {pct(sim0[51]['beta_share'])}",
                     fk(simw[51]["credited_cum"]), f"{min(o['scale'] for o in simw):.2f}"])
    P(table(["Scenario", "Whale", "Size", "T0 pool utilization", "Whale visible w5", "Passed by w5", "Passed by w13",
             "Passed by w52", "Whale share w52", "Genesis / beta-only w52", "Same, no whale", "Year credited",
             "Min scale"], rows))
    P("\n'needs own LP': the pair alone would push T0 utilization past the 85% kink of a pool that holds only the "
      "treasury's $50k; the wallet would have to supply LP, and LP earns nothing on locked collateral backing its own "
      "cluster's legs. Treat those rows as infeasible at a slow start.")
    P("\nSmallest T0 whale whose visible balance passes a given wallet by a given week (bisection on the same simulator):\n")
    rows = []
    for s in SCENARIOS:
        sim0, meta0 = sims[s]
        med5 = quantile(genesis_quantiles(meta0, week=5), 0.5)
        cells = [s, fusd(size_to_pass(d, s, 5, 0.5)), fusd(size_to_pass(d, s, 5, 0.5, cohort="BETA")),
                 fusd(size_to_pass(d, s, 13, 0.5)), fusd(size_to_pass(d, s, 13, 0.75)),
                 fusd(size_to_pass(d, s, 52, 0.5)), fusd(size_to_pass(d, s, 52, 1.0)),
                 fusd(size_to_pass(d, s, 5, 0.5, kind="lp")), f"${med5 / (TODAY * 35):,.0f}"]
        rows.append(cells)
    P(table(["Scenario", "pair: Genesis median by w5", "pair: beta median by w5", "pair: Genesis median by w13",
             "pair: Genesis P75 by w13", "pair: Genesis median by w52", "pair: top by w52",
             "parked LP: Genesis median by w5", "today's rule: Genesis median by w5 (35 days at 10)"], rows))
    v1 = v1_whale_compare(d)
    if v1:
        P("\nSame probe under the v1 Step-Down (final.py, its own single winning leg, 'low' beta case; note v1 counts "
          "0x6160/0x2A41 as Genesis, this config does not, which moves Genesis share by under 0.5 points):\n")
        P(table(["Scenario", "90d collateral", "v1 whale share w52", "v1 Genesis share w13 / w52", "this whale share w52",
                 "this Genesis / beta-only w52"],
                [[sc, fusd(X), pct(a), f"{pct(b)} / {pct(c)}",
                  pct(whale_runs[(sc, X, "pair", None, 1)][0][51]["whale_share"]),
                  f"{pct(whale_runs[(sc, X, 'pair', None, 1)][0][51]['genesis_share'])} / "
                  f"{pct(whale_runs[(sc, X, 'pair', None, 1)][0][51]['beta_share'])}"]
                 for sc, X, a, b, c in v1]))

    # 4b. Season 0 window
    P("\n## 4b. Season 0 window (estimates): S0 keeps accruing at 10 per $1-day, uncapped, until T0\n")
    sim, meta = sims["SLOW"]
    G52, B52, T52 = sim[51]["vis"]["G"], sim[51]["beta_vis"], sim[51]["leaf_total"]
    gtop = max(g["series"][51] for g in meta["gen"])
    rows = []
    for days, lab in ((5, "T0 Wed 21 Oct (5 days from 16 Oct)"), (12, "T0 Wed 28 Oct (12 days)")):
        for X in (10_000, 100_000):
            Fm = TODAY * X * days
            rows.append([lab, fusd(X), fk(Fm), f"{pct(G52 / T52)} / {pct(B52 / T52)} -> "
                         f"{pct(G52 / (T52 + Fm))} / {pct(B52 / (T52 + Fm))}", f"{Fm / gtop:.1f}x",
                         "none: first position after the 15 Oct cutoff"])
    P(table(["T0", "New wallet's collateral in the window", "S0 minted at 10/$-day", "SLOW Genesis / beta-only w52",
             "vs top Genesis wallet w52", "Genesis status, grant, weight"], rows))
    P("\nAn existing Genesis wallet that adds collateral in the window gets more S0 leaf but no extra weight: the weight "
      "and the threshold use S0 at the 15 Oct cutoff. 1,000 dust wallets opened in the window get S0 leaves only (no "
      "Genesis status, grant or weight) and the Season 1 cap is a fixed table. The window can only be shortened.")

    # 4c. provisional scale
    P("\n## 4c. Provisional display: worst overstatement of the final weekly scale\n")
    rows = []
    for s in SCENARIOS:
        sim, _ = sims[s]
        a = max((sim[i - 1]["scale"] / sim[i]["scale"], sim[i]["week"]) for i in range(1, 52))
        b = max((min(sim[i - 1]["scale"], min(1.0, 0.8 * sim[i]["cap"] / sim[i - 1]["uncapped"])) / sim[i]["scale"],
                 sim[i]["week"]) for i in range(1, 52))
        n = sum(1 for i in range(1, 52) if sim[i]["scale"] < sim[i - 1]["scale"] - 1e-9)
        rows.append([s, f"{n}/51", f"x{a[0]:.2f} (w{a[1]})", f"x{b[0]:.2f} (w{b[1]})"])
    P(table(["Scenario", "Weeks where s falls", "last week's s", "s_prov = min(s_prev, 0.8 C_w / U_prev)"], rows))

    # 5. beta cases and S0 sensitivity
    P("\n## 5. Beta cases and S0 sensitivity (no whale). Cells: Genesis / beta-only share at w52; median Genesis vs "
      "median NEW wallet at w52. Year credited is the same in every case (the cap does not depend on beta or S0).\n")
    rows = []
    cases = [(c, S0_TOTAL, False) for c in BETA_CASES] + [("verified", 4_000, False), ("verified", 100_000, False),
                                                           ("verified", 1_500_000, False), ("verified", S0_TOTAL, True)]
    base_s0 = S0_TOTAL
    for case, s0t, merged in cases:
        S0_TOTAL, S0_MERGED = s0t, merged
        gs = genesis_set(d, case)
        bsum = sum(g["beta"] for g in gs if g["cohort"] == "BETA")
        lab = (f"{CASE_LABEL[case]} beta ({fk(bsum)}), S0 {fk(s0t)}"
               + (" merged into 6 beta wallets" if merged else f" ({sum(1 for g in gs if g['cohort'] == 'S0')} S0 wallets)"))
        cells = [lab]
        for s in SCENARIOS:
            sim, meta = simulate(d, s, case)
            gv = genesis_quantiles(meta)
            nm = new_wallet_quantiles(sim, meta, qs=(0.5,))[0.5]
            cells.append(f"{pct(sim[51]['genesis_share'])} / {pct(sim[51]['beta_share'])}; med {fk(quantile(gv, .5))} "
                         f"vs NEW {fk(nm)}; year {fk(sim[51]['credited_cum'])}")
        simw, metaw = simulate(d, "SLOW", case, whale={"collateral": 10_000, "from_week": 1})
        cells.append(f"{passes(metaw, simw[12]['whale_vis'], 13)}/{metaw['n_genesis']}; "
                     f"{pct(simw[51]['genesis_share'])} / {pct(simw[51]['beta_share'])}")
        cells.append(fk(meta["grants"]))
        rows.append(cells)
    S0_TOTAL, S0_MERGED = base_s0, False
    P(table(["Case", "SLOW", "BASE", "BREAKOUT", "SLOW + $10k pair: passed w13; Genesis / beta-only w52", "Grants"],
            rows))

    # 6. dials
    P("\n## 6. Dials (verified lists). Cells: Q1 / year credited; Genesis w13 / w52 (beta-only w52); median Genesis / "
      "median NEW wallet at w52\n")
    GSc, CAPc, CBc, Gc = CONFIG["genesisShare"], CONFIG["cap"], CONFIG["closeBonus"], CONFIG["genesis"]
    fe_r2 = [{"mult": 1.5, "untilCommunityTvlUsd": 250_000, "lastWeek": 12},
             {"mult": 1.25, "untilCommunityTvlUsd": 1_000_000, "lastWeek": 24}, {"mult": 1.0}]
    variants = [
        ("this config", {}),
        ("round-2 config (FE x1.5/x1.25 on total TVL, LP on deposits, loss bonus per leg)",
         {"foundingEra": fe_r2, "foundingEraBasis": "community", "lpBasis": "deposits",
          "closeBonus": dict(CBc, lossNetting=False)}),
        ("LP on deposits (round-2 LP rule)", {"lpBasis": "deposits"}),
        ("Founding Era x1.5 / x1.25 (utilized reading)", {"foundingEra": fe_r2}),
        ("launch weight halved (W0 125 per $1k-day)", {"ratePer1kDay": [x / 2 for x in CONFIG["ratePer1kDay"]]}),
        ("loss bonus per leg (no netting)", {"closeBonus": dict(CBc, lossNetting=False)}),
        ("no loss bonus (maturity +25% only)", {"closeBonus": dict(CBc, lossAtMaturity=0.0)}),
        ("LP factor x1 on locked collateral (vs x1/2)", {"lpFactor": 1.0}),
        ("Genesis share 15%", {"genesisShare": dict(GSc, share=0.15)}),
        ("Genesis share 25%", {"genesisShare": dict(GSc, share=0.25)}),
        ("Genesis share tapers 20/15/10/5% by 12-week block", {"genesisShare": dict(GSc, byBlock=[0.20, 0.15, 0.10, 0.05])}),
        ("activation required (held until first paid action)", {"genesisShare": dict(GSc, activation=True)}),
        ("no Genesis share", {"genesisShare": dict(GSc, mode="none")}),
        ("S0 Genesis weight x1/10", {"genesis": dict(Gc, s0WeightFactor=0.1)}),
        ("grant 200 x sqrt (cap 50k)", {"genesis": dict(Gc, grantK=200)}),
        ("no new-wallet ramp", {"ramp": dict(CONFIG["ramp"], mults=[])}),
        ("table 600k", {"cap": dict(CAPc, table0=600_000)}),
        ("table 250k", {"cap": dict(CAPc, table0=250_000)}),
        ("cap halves every 24 wks, same 9.1M season", {"cap": dict(CAPc, table0=9_100_000 / 37, floor0=9_100_000 / 37 / 4,
                                                                  halveEveryWeeks=24)}),
        ("no demand sizing (table only)", {"cap": dict(CAPc, floor0=CAPc["table0"])}),
        ("include 0x6160 / 0x2A41 in Genesis", "TEAM"),
    ]
    rows = []
    dial_runs = []
    for name, ov in variants:
        cells = [name]
        team = ov == "TEAM"
        ovr = None if team else ov
        for s in SCENARIOS:
            sim, meta = simulate(d, s, overrides=ovr, include_team=team)
            dial_runs.append((sim, meta))
            gv = genesis_quantiles(meta)
            nm = new_wallet_quantiles(sim, meta, qs=(0.5,))[0.5]
            q1 = sum(o["credited"] for o in sim[:13])
            cells.append(f"{fk(q1)} / {fk(sim[51]['credited_cum'])}; {pct(sim[12]['genesis_share'])} / "
                         f"{pct(sim[51]['genesis_share'])} ({pct(sim[51]['beta_share'])}); {fk(quantile(gv, .5))} / {fk(nm)}")
        for wh in ({"collateral": 10_000, "from_week": 1}, {"collateral": 25_000, "from_week": 1, "kind": "lp"}):
            simw, metaw = simulate(d, "SLOW", whale=wh, overrides=ovr, include_team=team)
            dial_runs.append((simw, metaw))
            cells.append(f"{passes(metaw, simw[4]['whale_vis'], 5)}/{metaw['n_genesis']}; {pct(simw[51]['whale_share'])}; "
                         f"beta-only {pct(simw[51]['beta_share'])}")
        cells.append(f"{envelope_for(ovr):.2f}")
        rows.append(cells)
    P(table(["Variant", "SLOW", "BASE", "BREAKOUT", "SLOW + $10k pair: passed w5; whale w52; beta-only w52",
             "SLOW + $25k parked LP: passed w5; whale w52; beta-only w52", "Envelope per $1-day"], rows))

    # 7. invariants
    P("\n## 7. Invariant checks (all scenarios x beta cases, plus every whale run and dial)\n")
    checks = {"cap": True, "table": True, "leaf": True, "share": True, "cum": True, "nobeta": True}
    worst_share = 1.0
    runs = []
    for case in BETA_CASES:
        for s in SCENARIOS:
            runs.append(simulate(d, s, case))
    runs += list(whale_runs.values()) + dial_runs
    for sim, meta in runs:
        prev = {}
        cum_cap = cum_cr = 0.0
        for o in sim:
            cum_cap += o["cap"]
            cum_cr += o["credited"]
            checks["cap"] &= o["credited"] <= o["cap"] * (1 + 1e-9) and o["cap"] <= o["table"] * (1 + 1e-12)
            checks["table"] &= o["cap"] <= o["table"] + 1e-6
            checks["cum"] &= cum_cr <= cum_cap * (1 + 1e-9)
            for k, v in o["vis"].items():
                checks["leaf"] &= v >= prev.get(k, 0.0) - 1e-6
                prev[k] = v
        for g in meta["gen"]:
            checks["leaf"] &= all(b >= a - 1e-6 for a, b in zip(g["series"], g["series"][1:]))
            leaf = g["series"][-1] - g["beta"]  # what the distributor leaf holds: S0 + grant + Season 1 credits
            built = g["s0"] + g["grant"] + g["activity"] + (g["stream"] - g["held_stream"])
            checks["nobeta"] &= leaf >= -1e-6 and abs(leaf - built) <= 1e-6 * max(1.0, built)
    for runs_ in ([simulate(d, s, case) for case in BETA_CASES for s in SCENARIOS], list(whale_runs.values())):
        for sim, _ in runs_:
            for o in sim:
                sh = o["gen_credited"] / o["credited"]
                worst_share = min(worst_share, sh)
                checks["share"] &= sh >= o["phi"] - 1e-9
    rates_ok = all(rate(e + 1) <= rate(e) for e in range(12))
    caps_ok = all(table_cap(w + 1) <= table_cap(w) and floor_cap(w + 1) <= floor_cap(w) for w in range(1, 52))
    env_ok = envelope() <= TODAY
    P(f"- weekly credited <= this week's cap <= table cap (every week, every run): {checks['cap'] and checks['table']}")
    P(f"- cumulative credited <= cumulative caps: {checks['cum']}")
    P(f"- cumulative leaf totals never fall (each cohort bucket, each Genesis wallet, the whale): {checks['leaf']}")
    P(f"- every Genesis leaf = S0 + grant + Season 1 credits, beta KTK excluded (scorer assertion): {checks['nobeta']}")
    P(f"- base rate non-increasing: {rates_ok}; table and floor caps non-increasing: {caps_ok}")
    P(f"- per-position envelope {envelope():.3f} per $1-day <= 10: {env_ok}")
    P(f"- Genesis weekly share >= that week's share (20%), every week (4 beta cases x 3 scenarios + {len(whale_runs)} "
      f"whale runs): {checks['share']} (lowest week {pct(worst_share)})")
    live = [min(o["gen_credited_live"] / o["credited"] for o in simulate(d, s, overrides={"genesisShare": dict(
        CONFIG["genesisShare"], activation=True)})[0]) for s in SCENARIOS]
    P(f"- info, activation variant only: counting just the share paid to wallets already activated (the rest is held "
      f"for them), the lowest week is {', '.join(f'{s} {pct(v)}' for s, v in zip(SCENARIOS, live))}")

    if "--json" in argv:
        p = argv[argv.index("--json") + 1]
        with open(p, "w") as f:
            json.dump({"config": CONFIG, "sha256": chash(CONFIG), "assume": ASSUME,
                       "scenarios": {s: sims[s][0] for s in SCENARIOS}}, f, indent=1, default=float)
        P(f"\nwrote {p}")


def envelope_for(ov):
    if not ov or ov == "TEAM":
        return envelope()
    backup = json.loads(json.dumps(CONFIG))
    try:
        for k, v in ov.items():
            CONFIG[k] = v
        return envelope()
    finally:
        CONFIG.clear()
        CONFIG.update(backup)


if __name__ == "__main__":
    main(sys.argv[1:])
