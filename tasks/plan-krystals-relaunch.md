# Krystals S1 v3.1: "Krystal Rush" (plan, 2026-10-15)

Status: **proposal for founder review.** v3.1 adapts v3 to the real starting point: **~$50k of treasury LP (maybe more), ~3 users, ~2k X followers.** Treat the start as slow.

Changes from v3:
- The 72h Genesis flash event is gone. Instead there are **House Levels**: TVL milestones that only unlock when deposits *and* buy-side demand both rise.
- A **Balance Engine** keeps the two in sync: idle pools pay buyers more; pools near the utilization kink pay LPs more.
- The treasury seeds the House with $50k and **hands it over** to community LPs by a published rule.

v2 ("The Krystal Mine") and v1 (Fee Credit) are in git history.

**How v3 was built:**
- 19 research and design agents.
- 110 case studies of 2023–2026 launches in ten lanes: perps, Papertrade and loss games, yield/rates, pre-deposits and sales, consumer games, vampire attacks, chain launches, post-season outcomes, plus two gap-fill lanes.
- A ranked playbook.
- Three independent designs scored by three judges. The mine-first design didn't complete; only its data replay survived.

**Fixed premises** (founder):
- massive attention and wallet distribution through a farming game that is fun and sticky;
- bootstrap TVL, LP depth and swap buying on every side of every market, with bigger incentives on longer markets;
- keep supply and demand roughly in sync;
- hedged-pair loss mining is the flywheel.

The only guards are **no free mint** and **House solvency**. Everything else is recorded and judged only at season end, against rules published on day one.

---

## 0. TL;DR (plain language)

1. **The pitch:** "Every day, the Aave rate picks a loser. Losers mine Krystals." The Mine opens **Wed Nov 4 at Kairos Noon** (12:00 UTC, the daily moment). There's no 72-hour event that could fall flat.
2. **The treasury seeds every pool with $50k total.** That's $500 per 1d side and $3–5k per 30/60/90d side, deposited ≥24h before the open so the fee curve is settled.
   - It earns zero Krystals.
   - It **hands over to the community by a published rule:** it only withdraws from pools that are well used and mostly community-owned.
3. **House Levels replace the flash event.** Each Level has two bars:
   - **House size** (community LP);
   - **House in use** (utilization of the 30–90d pools).

   Both must fill to level up. Each level-up deepens the Mine, raises the weekly Krystal streams, unlocks features and drops a bonus to everyone active that week. No dates are promised.
4. **The Balance Engine runs a 16-pool heatmap.** Each market side gets a daily state:
   - **Cold** (under 30% used): buyers there earn up to +50%.
   - **Warm** (70–85% used): LPs there earn up to +100%.
   - **Hot** (at or above the 85% kink): LPs get the full +100%, buyer boosts switch off, and the treasury may top up.

   Buyers chase blue cells and LPs chase red ones. Supply and demand stay in sync on their own.
5. **The Mine.** Every $1 a position loses mines Krystals at a public Mine Rate.
   - It starts at 100 per $1 lost and only falls as the Mine is dug. A slow start therefore keeps the rate high for early users, with no calendar clock.
   - Hedged pairs ("Rigs") are one click.
   - There are two veins: the **Daily Mine** (1d + Calls, 25%) and the **Deep Mine** (30/60/90d, 75%).
6. **Longer markets earn more.** Long positions grow Ore that cracks at maturity: 2×/3×/4× plus 25% for holding to maturity. On replayed 2025–26 Aave data, a 90d Rig mines roughly 3–7× more Krystals per $ of fees than a 1d Rig.
7. **LPs ("the House") earn three ways:**
   - real yield (the spread plus losers' losses);
   - a weekly Krystal stream weighted 1/2/2.5/3× by tenor;
   - a 10% cut of everything mined in their pools.

   On top of that:
   - Multiplier Points that grow while you stay and burn if you leave;
   - lock pledges;
   - **Founding Seats** for the first $1M of community LP, with permanent numbers.
8. **Early-bird by count, not by date.**
   - **Founder badge** for the first 1,000 paid wallets: +10% (+20% for the first 100).
   - Fixed weekly streams split among few early users give big early shares.
9. **The daily habit is free.** A gasless Daily Call builds your streak, which multiplies everything you mine (up to 1.5× with crews and referrals). Calls never mint on their own.
10. **Distribution with no ad budget:**
    - sealed **Geodes** for ~250k pre-qualified wallets (the biggest lever);
    - **Rate Regret** receipts;
    - referrals at 20% + 5% on top;
    - crews;
    - first-trade gas refunds paid from fee revenue;
    - founder-led onboarding of 20–50 Design Partners.
11. **Targets are honest for the start:** ~50 paid wallets in week 1, ~500 by week 4, 5k by week 13 (stretch 15k), and $2.5M of community LP by W13 (stretch $10M).

---

## 1. Do now, before any public hint (still open)

1. **Read live state:**
   - KTK `mintingEnabled/owner/totalSupply` and `isApprovedMinter(Klaim v1)`;
   - `Klaim.paused`;
   - whether the old Views' core still has public-mint test markets;
   - mainnet `Admin.getProtocolFeeRate()`.
2. **Freeze legacy minting:** `setMintingEnabled(false)`, `removeApprovedMinter(Klaim v1)`, `Klaim.pauseClaiming()`.
3. **Create a Safe and move admin roles before the treasury deposits.** The deployer EOA `0xFA2a…591A` holds `PROTOCOL_MULTISIG`, the SwapStoreGovernor owner and guardian, and KTK, and it receives RateUpDown fees. A loss-mining game is a honeypot (Drift and Ostium lost funds to admin and oracle failures). Confirm who holds the RateUpDown owner key `0xb5Ff…c9B9` (needed for `setSettings`).
4. **Pin S0** (beta + Mainnet Pioneers) to the last block of 2026-10-13. The **Geode snapshot** uses the same pin.
5. **Book the reviewer** for the Base ledger (small contract, so a light review is fine). **Counsel** reviews Staked Calls, the Rekt Refund (lottery law), loss rewards and all copy.

---

## 2. What we copied from whom

| Mechanic | Precedent | Evidence | Our version |
|---|---|---|---|
| Loss → reward on a public reflexive curve | Papertrade | 100 PAPER per $1 lost; the curve itself became CT content (Delphi, Blockworks) | Mine Rate per $1 lost (ex-fees), with a public curve and calculator |
| Paired meta with a price anyone can compute | Papertrade, Pendle YT, Binance Alpha | A modelable cost per reward made farming the topic | One-click Rig showing fees and expected Krystals (never "$ per Krystal" externally) |
| Fixed weekly budget, credited weekly | Hyperliquid (1M then 700k/wk), Lighter, Variational, Ostium | Weekly drops became social moments; tiny early user counts meant huge early shares | Fixed weekly Holding and House streams that grow with House Levels; Krystal Wednesday |
| Collective progress bars | Notcoin's community goals, Hamster's shared milestones | Shared goals are the most shareable pre-scale object | House Levels with two bars (size and use) and level-up drops |
| Big flash deposits fade | Plasma (caps filled in <1h, then stablecoins −72% in 2 months), Berachain (−88% after a shared expiry), MegaETH (cap misfire, $400M refunded) | Flash events need an audience we don't have yet | No flash window; Levels open-ended; Founding Seats by tranche |
| Utilization-aware incentives | Avantis skew rebates; Ostium Boost Windows; Ethena routing multipliers to what it needed | Incentives pointed at the constraint moved the constraint | Balance Engine: idle pools pay buyers, near-kink pools pay LPs |
| Activity-conditioned vesting | Initia VIP (f = 0.5) | Rewards vest only while the user stays | Founding Vein vests weekly while you keep ≥50% of your Founding LP |
| Loyalty points that burn on exit | GMX Multiplier Points | Stakers stayed for years | LP MP accrue by tenor and burn pro-rata on withdrawal; they carry to S2 |
| Qualify elsewhere, activate here | Blur care packages | ~78% of ETH NFT volume | Geodes from a past-block snapshot, opened by a paid action, fixed contents |
| Daily puzzle and streaks with freezes | Hamster Combo, Polymarket, Binance Alpha 15-day window, Duolingo | 7-day streakers stay ~3.6× more (unverified) | Gasless Daily Call at Kairos Noon. Charge banks before your first paid action. A missed day halves the streak, never resets it |
| Additive referrals | Hyperliquid/edgeX (25% additive), Aster (10/5) | Recruiting without taking from the referee | 20% tier 1 + 5% tier 2 on paid Krystals, on top |
| Capped team boost | Notcoin Squads, Aster teams | Squads turned channels into recruiters; uncapped teams became cartels | Crews of ≤50 inside a 1.5× player cap |
| Count-based early bird | Variational's permanent +10% for early users | Early-user status that doesn't depend on a date | Founder badge for the first 1,000 paid wallets |
| Raise-only capacity as news | Boros (every OI raise was news); Papertrade cut caps and OI fell 93.7% | Growth announcements beat restrictions | Every Level-up and every "pool went Hot → deeper" is announced |
| USDC refunds on losses | Variational ($2.55M refunded), Shuffle draws | Every refund became a screenshot | Weekly Rekt Refund draw funded by protocol fees (pending counsel) |
| Frozen rulebook | Hamster, Usual and Variational rule drift (counterexamples) | Mid-season changes destroyed trust | Rulebook + configHash frozen before open; changes apply only next season |

---

## 3. Player types and loops

| Player | Every day (Kairos Noon) | Every week (Krystal Wednesday) | The season |
|---|---|---|---|
| **Miner / trader** (both sides, all tenors) | Noon card: yesterday's mined Krystals, today's Mine Rate, the 16-pool heatmap (where the boosts are), Ore moving with the Aave rate | Manifest and scoreboard; Level progress; Tenor of the Week (from Level 3) | Ore cracks at maturity (30d, 60d, 90d), staggered daily |
| **LP ("the House")** | `/house`: your pools' colour, utilization, Krystals mined into your pools, spread earned | House stream credited; Founding Vein tranche | MP compound; Seat number permanent |
| **Small wallet** | Free Daily Call (30 seconds on mobile); streak and Charge | Optional $5 Staked Call (from Level 2); crew rank | Starter Rig (USDC-90d, ~$18 locked) auto-freezes the streak; Geode cracks; crystal grows |
| **Hedger / borrower** | Nothing required. "Your hedge mined today" when rates sit below your fix | Hedge statement | Borrower Seal +25%; roll via `/borrow` |
| **Crew** (from Level 1) | Crew streak and Call accuracy | Crew rank; Crew Chest (from Level 3) | Crew crystal; the crew carries into S2 |
| **AI agent** | Signs the user's Call, rolls Rigs toward Cold markets, posts the Noon card | Agent board | Open-source auto-miner |

**Funnel:** free Call → Starter Rig → Rigs at size → the House. Each settlement card offers the next rung, e.g. "Your loss landed in the USDT-90d House, which is Hot today: LPs earn +100%. Take a Seat."

---

## 4. Incentive spec

### 4.1 Corrected economics (replay of the Aave hourly index, `research/data/aave/mainnet/usdc`)

| | Expected loss on the losing leg per $1M | Fees per $1M pair (spread + PF 0.05% + gas) | Krystals at R = 100, incl. multipliers | Fees per 1,000 Krystals |
|---|---|---|---|---|
| **1d** | $3–6/day in 2025–26 (fat-tailed: median 4–11bp vs mean 12–23bp); $10–16/day in 2023–24 | $7.5–8.7/day | 300–600/day | **≈$12–26** |
| **30d** | $290–590 | $830–1,915 + $41 + $3.6 | × 2 × 1.25 | ≈$6–25 |
| **60d** | $410–1,510 | $1,678–4,768 + $82 + $3.6 | × 3 × 1.25 | ≈$4–25 |
| **90d** | $830–2,490 | $2,542–8,213 + $123 + $3.6 | × 4 × 1.25 | **≈$2–20** |

- **Volatility is the fuel.** Mined Krystals scale with how far rates move. A spiking Aave rate is a "**Storm Day**": bigger mines and a natural content beat.
- **Publish ranges, never point estimates.** Show fees and expected Krystals as two separate numbers.

### 4.2 The Mine

- **Mine Rate:** `R(day) = 100 × (1 − D_vein)`. D is the fraction of the vein dug, counting provisional Ore. Forfeited Ore returns to the vein.
  - There's no calendar Ignition: a slow start keeps D low and the rate high, so early users get the deepest rate whatever the date.
  - A Level-up enlarges the Mine, which lowers D and visibly *raises* R ("the Mine deepened").
- **Two veins:**
  - **Daily Mine:** 25% (1d swaps + Staked Calls).
  - **Deep Mine:** 75% (30/60/90d).

  1d digging can never drain the long-market budget. Eight asset×tenor veins remain an option (dial #4).
- **Daily integral:** everyone settling on the same UTC day gets that day's settled rate, posted at Noon and settled at the next Noon. No day can windfall, and no vein can exceed its size.
- **Mine size by House Level** (only rises):

  | Level | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
  |---|---|---|---|---|---|---|---|---|
  | Mine size | 40M | 50M | 65M | 80M | 100M | 125M | 160M | 200M |

- **Mined loss:**
  - It is the realized **rate P&L loss excluding all fees** (premium, util, PF, early-exit fee, bounty). On buyer-side liquidation, the collateral lost counts. Escrowed payouts count at close.
  - Credit goes to the payer: `caller`, or `onBehalfOf` via an allowlisted router.
  - Mining against a pool you LP in is credited × (1 − your share of that pool), same wallet.
- **Ore (30/60/90d):**
  - The engine marks each position's **net accrued** loss daily, from `SwapCreated` terms and the Aave index, cross-checked with `getSwapNetAmount`.
  - Increases are credited at that day's R. Decreases are returned last-in-first-out at the rates they were credited, so oscillation never nets Krystals.
  - At settlement or early exit, base 1× crystallizes.
  - The **tenor premium and the +25% hold-to-maturity bonus crystallize at maturity**. An early exit returns them to the vein. Liquidation keeps the premium and loses only the +25%.

### 4.3 House Levels: TVL milestones kept in sync with demand

Each Level has **two bars**, and both must fill, measured as 7-day averages at the Wednesday close:
1. **House size:** community LP across the 16 pools. Treasury is excluded.
2. **House in use:** LP-weighted average utilization of the 30/60/90d pools, including treasury LP. 1d is excluded because its backing per $ is tiny.

| Level | House size (community LP) | House in use | Unlocks (all announced as a level-up) |
|---|---|---|---|
| 0 (launch) | treasury $50k | — | Mine (40M), Rigs, Daily Calls (free), Founding Seats T1, Geodes; streams **0.25M/week each** |
| 1 | $25k | ≥35% | Mine 50M; streams 0.5M/week; Crews; level-up drop 0.25M |
| 2 | $100k | ≥35% | Mine 65M; Staked Calls mine (after counsel); treasury handoff begins; drop 0.5M |
| 3 | $250k | ≥35% | Mine 80M; streams 1M/week; Tenor of the Week; Crew Chest; drop 1M |
| 4 | $500k | ≥40% | Mine 100M; Rekt Refund (fee-funded, after counsel); drop 1.5M |
| 5 | $1M | ≥40% | Mine 125M; streams 2M/week; Founding Seats close; drop 2M |
| 6 | $2.5M | ≥45% | Mine 160M; drop 3M |
| 7 | $5M+ | ≥45% | Mine 200M; streams 4M/week; drop 4M |

- **Level-up drop:** paid to every wallet active that week, pro-rata to its paid Krystals that week, so every user has a reason to recruit both LPs and buyers.
- **Levels never go down.** Unlocks persist.
- **Why two bars:** deposits alone can't level up, and neither can trading alone. LPs need buyers and buyers need LPs, so both sides promote each other.

### 4.4 The Balance Engine (per pool, set daily at Noon)

`U` is each side pool's utilization as the contract measures it (seasoned).

| State | U | Buyers opening that day | LPs in that pool that day |
|---|---|---|---|
| **Cold** (blue) | < 30% | up to **+50%**, scaling as `+50% × (30% − U)/30%`, locked at open | base |
| **Balanced** | 30–70% | base | base |
| **Warm** (amber) | 70–85% | base (boosts off) | ramps to **+100%** at 85% |
| **Hot** (red) | ≥ 85% (kink) | base | **+100%**; if Hot for 48h, the treasury may top up from any extra budget |

- **Scope:** Balance boosts apply to the 30/60/90d pools only. 1d pools are almost never constrained.
- **Fixed for the day:** the state is set at Noon and held all day, so there's no intraday gaming.
- **This replaces the thin-side boost.** Each side of a market has its own pool, so a lopsided market shows one Cold side and one Hot side automatically: buyers go to the Cold side, LPs to the Hot side.
- **Display:** a **16-cell heatmap** on `/mine`, `/house` and the Noon card. It's also a fun board to watch.

### 4.5 Treasury LP and the handoff

**Seed: $50k, ≥24h before Nov 4.** That's at least 24h before the first buy, so the utilization fee is seasoned.

| Per side | Seed | Notional it supports at 50% use | at the 85% kink |
|---|---|---|---|
| 1d | $500 | ~$15M/day | ~$25M/day |
| 30d | $3,000 | ~$0.73M | ~$1.24M |
| 60d | $4,000 | ~$0.49M | ~$0.83M |
| 90d | $5,000 | ~$0.35M | ~$0.60M |
| **Total (16 sides)** | **$50,000** | | |

- **Fair-launch terms:** treasury LP earns **zero Krystals**, is listed in the insider registry, and earns only the spread like any LP. It's at risk: roughly flat against hedged pairs, and it loses to directional traders who are right.
- **Small seeds are deliberate.** A $50k trader running a big 90d Rig fills a pool fast and turns it Hot, and that is exactly what calls in LPs.
- **Handoff rule (published day one), checked weekly per pool:** the treasury withdraws up to **50%** of its remaining LP in that pool only if:
  - (a) the pool has been Balanced or Cold all week;
  - (b) community LP is ≥ **2×** the treasury's;
  - (c) utilization would stay ≤ **60%** afterwards.

  It keeps a 10% floor until community LP is ≥10× its own.
  - Withdrawals draw on the pool's free liquidity, which community deposits create. The 12h profit vest applies.
  - Every step is announced ("USDT-90d House is now 90% community"), and **"the House is 100% community"** is a season milestone.
- **"Maybe more":** any extra treasury budget is held as a **top-up tranche** for pools that stay Hot for 48h, released in $5k clips, each announced.

### 4.6 Krystal sources

| # | Source | Rule | Bounded by |
|---|---|---|---|
| 1 | Mining, 1d | Realized loss × R | Daily Mine |
| 2 | Mining, 30/60/90d (Ore) | Net accrued loss × R; at maturity × tenor (2/3/4×) × 1.25 | Deep Mine |
| 3 | Holding stream | Weekly pool by Level (0.25M → 4M), split by buyer collateral × days × tenor (1/2/3/4) × Cold boost. Both legs earn. Base credited weekly; tenor premium at maturity | Fixed weekly pool |
| 4 | House stream | Weekly pool by Level (0.25M → 4M), split by community LP $ × days (after 24h) × LP tenor (1/2/2.5/3) × Seat class × (1 + MP) × pledge × Warm/Hot boost; bracket capped at 2.5× | Fixed weekly pool |
| 5 | Founding Vein | **10M** to Founding Seat holders (the first $1M of community LP), pro-rata to LP $-days in their first 30 days. Vests 1/13 weekly while you keep ≥50% of your Founding LP; missed tranches go to stayers | One-time |
| 6 | House cut | +10% on top of every crystallized mined Krystal, paid to that pool's LPs. Treasury and the miner's own share are excluded | Mine × 10% |
| 7 | Level-up drops | 0.25M → 4M per Level (§4.3), pro-rata to that week's paid Krystals | Level ladder |
| 8 | Staked Calls (`/predict`, from Level 2) | A losing settled round mines **0.05 × R** per $ on the first $50 of net loss per wallet per round, then **0.015 × R** (parity with a 1d Rig). Ties, refunds and one-address both-sides bets mine 0 | Daily Mine |
| 9 | Geodes | Fixed contents: Quartz 100 · Amethyst 400 · Sapphire 2,000 · Emerald 8,000 · Diamond 30,000 | ≤16M, pro-rata if exceeded |
| 10 | Referrals | Tier 1 **20%** + tier 2 **5%** of the referee's paid Krystals, on top. The referee gets 1.10× for 14 days. Bound at first Terms acceptance | ≤10M reserve |
| 11 | Crew Chest (from Level 3) | 0.25M/week to the top crews | Fixed weekly |
| 12 | S0 (beta + Pioneers) | From provenance at the pin; sqrt or flat tiers; per-wallet cap | ≤5M |
| 13 | Daily Call, quests, badges | **Never mint.** They multiply or unlock crystal forms | — |

- **Season envelope:** bounded by the Level reached. At Level 3 by W13 it's ≈ Mine 80M + streams ≈25M + drops ≈2M + Founding Vein 10M + Geodes ≤16M + referrals ≤10M + S0 ≤5M + House cut ≤8M ≈ **≤160M**. At Level 7 it's ≈ ≤330M.
- **Base ledger envelope:** `genesisAllowance` 25M, `maxWeekly` 40M, cumulative.

### 4.7 Multiplier stacks

- **Position stack** (locked at open):
  - tenor × 1.25 at maturity;
  - × max(Cold boost, Tenor of the Week);
  - × Borrower Seal (+25% on BUY_FIXED notional up to the wallet's own Aave V3 variable debt, read on-chain at open).
  - Everything except tenor and hold-to-maturity is capped at **2.0×**.
- **Player stack:** `Spark × Crew × Welcome × Prism × Founder`, capped at **1.5×** and applied to that week's paid Krystals.
  - **Spark** = `1 + min(0.30, 0.01 × streak days + 0.02 × correct Calls in a rolling 15 days + badge floor)`.
  - **Charge:** Spark banks before your first paid action and switches on with it.
  - **Freezes:** 1 per week, plus automatic while you hold a 60/90d position. A miss halves the streak; it never resets it.
  - **Crew:** +1% per active member, up to +25%.
  - **Prism:** +10% for holding positions in all 16 market ids.
  - **Founder:** +10% for the first 1,000 paid wallets (+20% for the first 100).

### 4.8 Worked examples (2025–26 calm-rate replay; PF 0.05% APR; gas $1.80 per transaction)

**A. "Maya", $500 wallet, week 1.**
- She is one of the first 100 paid wallets, so her Founder badge is +20%. She has an Amethyst Geode.
- Starter Rig: USDC-90d at $1,000/leg, ~$18 locked, ~$6–12 of fees and gas (gas refunded from fee revenue).
- **Ore:** at R ≈ 100 (the Mine is barely dug), $0.83–2.49 of expected loss × 100 × 5 × 1.2 ≈ **500–1,500**.
- **Holding stream:** the week-1 pool is 0.25M split among perhaps 50 wallets, so even small positions get a visible share, ≈ **1,000–5,000**.
- **Geode:** **400**.

**B. $50k trader, 90d hedged pairs.**
- **Capacity:** at launch the 90d sides support ~$0.6M of notional each (treasury seed only). A $0.6M/leg pair uses about $11k of collateral.
- **Pools turn Hot** the same day, so 90d LPs earn +100% and the treasury may top up.
- **Fees per 1,000 Krystals:** ≈ **$2–10** at R ≈ 100, against $12–26 for a 1d Rig. Most of it cracks at maturity.

**C. $25k early LP.**
- She takes a **Founding Seat** (1.5×, permanent number) across 60/90d pools with a 90d pledge.
- **Founding Vein:** if community LP is ~$250k in her first 30 days, she has ≈10% of the 10M ≈ **1M**, vesting weekly while she stays.
- **House stream:** an outsized share while the House is small.
- **On top:** the House cut and +100% on Hot days.
- **Real yield:** the spread from every Rig that hits her pools.

---

## 5. Bootstrapping plan (slow start assumed)

**Starting point:** ~3 users, ~2k followers, $50k of treasury LP. There's no paid media, so distribution has to come from owned and earned levers.

1. **Weeks −3 to 0, founder-led.**
   - Personally onboard **20–50 Design Partners**: Aave borrowers and loopers, DAO treasuries, Pendle/Boros traders, Papertrade players, rates-curious friends of the team.
   - Each gets a Founding Seat slot and a crew to captain.
   - Goal: ~$25k of community LP and real Rigs on day one, so Level 1 is reachable in week 1.
2. **Geodes are the reach.** Snapshot ~250k pre-qualified wallets.
   - "Check your wallet" is the most shareable hook available at zero cost. Every crack is a share card.
   - Run the Geode checker from **Oct 21** as the teaser.
3. **Rate Regret receipts** for any Aave borrower ("floating cost you $X more than a fix"), so every borrower who shares one is an ad.
4. **The heatmap is the content.** The daily Noon post shows which markets are blue (buyers paid more) and which are red (LPs paid more). It runs automatically, and the boosts change daily, which gives people a reason to come back.
5. **Level-ups are the event.** These replace one flash event that might flop with a ladder of small public wins, each with a drop that rewards everyone active.
6. **Researcher pack.** Send the spec, curve and replay-based cost ranges to 10–20 CT researchers and farming accounts before Nov 4. That's how Papertrade got its first wave of analysis.
7. **Agents.** The open-source auto-miner rolls Rigs toward Cold markets. It works as a distribution channel and as a demo of the game.

**Targets (base / stretch):**

| | W1 (Nov 10) | W4 (Dec 1) | W13 (Feb 2) |
|---|---|---|---|
| Paid wallets (cumulative) | 50 / 150 | 500 / 1.5k | 5k / 15k |
| Gasless callers (cumulative) | 300 / 1k | 2k / 6k | 15k / 50k |
| Community House LP | $25k / $100k | $250k / $1M | $2.5M / $10M |
| House Level reached | 1 / 2 | 3 / 5 | 5–6 / 7 |
| Market ids with ≥$100k open (of 16) | 6 / 10 | 12 / 16 | 16 |
| Natural hedgers (BUY_FIXED with Aave debt, or `/borrow`) | 5 | 50 | 300 |
| X followers | 3k | 6k | 20k |

---

## 6. Fun and sticky layer

> The full spec, with the new player's first 30 days, the Nov 4 cut, the content calendar, sample copy and metrics, is in `tasks/plan-krystals-social-game.md`. Where the two disagree, that spec wins: six badges, crews as captains' referral trees, new Geode tier names, and the boards' empty-room rules.

- **One daily moment: Kairos Noon** (12:00 UTC, the RateUpDown lock). Each player gets one personal **Noon card**:
  - the Call from two days earlier reveals;
  - the closest "Kairos Number" (rate guess to 0.01%) wins Oracle of the Day plus a freeze;
  - yesterday's mined Krystals and Ore post;
  - the Mine Rate and the 16-pool heatmap update;
  - 1d Rigs settle.

  Storm Days and Level-ups get their own cards.
- **Show-offs:** the evolving **crystal** (`KrystalShowcase.tsx`, parameterized):
  - size by lifetime Krystals;
  - colour by longest tenor held (1d Quartz, 30d Amethyst, 60d Sapphire, 90d Emerald);
  - a Diamond core for holding 90d to maturity;
  - gold Kintsugi seams on rekt days;
  - **Prism** when all 16 ids are held;
  - share cards via a new `next/og` route: Noon, crack day, Seat #N, Geode reveal, Level-up.
- **Competition:**
  - Oracle board (rolling 15 days);
  - Crew rankings;
  - Deepest Miner;
  - House MVP;
  - Agent board;
  - an opt-in weekly "biggest contributors to the House" board, never name-and-shame.
- **Reasons to return tomorrow:** your streak and Charge, a heatmap that changes daily, Ore crack countdowns, and your crew needs your Call.
- **Reasons to return next season:** the crystal, MP and Seat numbers persist; +10% carry-over; a fresh Mine.
- **Dropped:** post-to-earn (dead since X's Jan 2026 ban), follow/retweet quests, hard streak resets, and 72h flash events.

---

## 7. Wallet-distribution engine

| Lever | Mechanism | Precedent | Cost |
|---|---|---|---|
| **Geodes** | Snapshot at the Oct 13 pin, hash published Oct 21. Cohorts: Aave V3/Spark/Morpho USDC/USDT borrowers (top tiers; natural hedgers), Pendle/Boros/Spectra, Papertrade/HyperEVM traders, beta. They open on a $5 Staked Call, any minimum swap, or $100 LP held 24h; Sapphire and up need a swap or LP | Blur | Krystals only |
| **Join + free Call + Charge** | One gasless signature from Oct 21 (Terms, referral bind, first Call) | Hamster, Polymarket, Binance Alpha | — |
| **Starter Rig** | USDC-90d $1,000/leg preset on `/get-started` | Binance Alpha farmers paid spread knowingly | — |
| **First-Rig gas refund** | ≤$3.60 in USDC per first Rig for Geode holders, from protocol-fee revenue only | — | revenue-funded |
| **Referrals** | 20% / 5% additive, referee welcome bonus | Hyperliquid, edgeX, Aster | Krystals only |
| **Crews** (from Level 1) | ≤50 members, crew codes; Design Partners captain the first crews | Notcoin Squads | Krystals only |
| **Agents / integrators** | MCP auto-miner, API build codes | Hyperliquid builder codes | — |
| **Researcher pack** | Spec + cost ranges to 10–20 analysts before Nov 4 | Papertrade | — |
| **S2: Base markets** | Cents of gas for small wallets | — | — |

Wallet KPIs are reported honestly: paid wallets separately from gasless callers, the insider registry excluded, and linked-wallet estimates published alongside.

---

## 8. Launch sequence

| Date | What happens |
|---|---|
| Oct 15–17 | §1: freeze KTK, pause Klaim, Safe, S0/Geode pin. Start Design Partner outreach |
| **Wed Oct 21 Noon** | **Teaser:** Geode checker (hash published), Rate Regret receipts, free Daily Call practice (Charge starts banking), Join signature |
| Oct 25–27 | Researcher pack |
| **Oct 28** | **Queue PF at 0.05% APR** (active Oct 31). RateUpDown `setSettings(50_000e6, 1e6)`. Engine shadow run |
| **Oct 29** | **Rulebook + configHash frozen** (Levels, Balance Engine, handoff rule, Seats) |
| Oct 30 | Indexer release promoted (RateUpDown events, `txFrom`, fee-table `txHash`) |
| **Mon Nov 2** | **Treasury deposits $50k** across the 16 pools (≥24h before the first buy) |
| **Wed Nov 4 Noon** | **The Mine opens:** Rigs, Founding Seats T1, heatmap, Geodes crack, first Noon card. Design Partners go first |
| Weekly from Nov 11 | **Krystal Wednesday:** manifest, Level check, House vs Miners, handoff steps |
| As reached | **Level-ups** (never dated in advance) |
| Nov 25 → **Sat Nov 28** | **First Base root** (W1–3 + S0 + Geodes) after a 72h timelock: Crystallize Day |
| Dec 4 → | First 30d cracks |
| Dec 9 | Agent week: auto-miner open-sourced |
| Dec 16 | Halftime report (Level, heatmap history, House APY, wallets) |
| Dec 24–Jan 1 | Holiday Freeze (every streak auto-frozen) |
| Jan 3 → | 60d cracks |
| Feb 2 → | 90d cracks (staggered) |
| **Wed Feb 3** | S1 final root; **S2 opens** with a fresh Mine, +10% carry-over, Levels carried over |

---

## 9. Guards (exactly two) and the record-everything policy

1. **No free mint.** A Krystal comes only from:
   - (a) a rate loss on a position the wallet paid for;
   - (b) collateral or LP capital held;
   - (c) a settled losing Staked Call;
   - (d) shares derived from (a)–(c): House cut, referrals, drops, Chest, multipliers;
   - (e) a Geode opened by a paid action.

   Losses exclude every fee. Free actions only multiply, inside the 1.5× cap. Treasury LP earns 0.
2. **House solvency.**
   - Every position is fully collateralized, and each side pool can only sell up to its own free LP, so an LP's maximum loss is its backing.
   - The Balance Engine switches buyer boosts off at ≥70% utilization.
   - While a pair's 2σ net-DV01 loss exceeds 15% of its LP, the heavy side mines base only; above 25%, new heavy-side notional earns 0 Krystals (it still trades).
   - **1d supply-toggle risk:** alternating Aave supply is cheap and can push the 24h realized rate toward the 62.5bp cap. So 1d gets hard Krystal-eligible caps that rise with Levels.
   - Admin roles sit on the Safe.
3. **Record everything; judge at season end.**
   - Recorded: payer, owner, `tx.from`, funder, LP shares, referral, crew, agent code, Call signatures.
   - The rulebook is frozen before the open.
   - Season-end filters (insider registry, blocked jurisdictions at accrual, contract-bug exploits) are listed in it from day one. Anything removed is redistributed to everyone (Lighter).

---

## 10. Build cut for Nov 4 (≈11 engineer-weeks; 3–4 engineers)

| # | Item | Due |
|---|---|---|
| 1 | Ops: §1 actions, PF queue, `setSettings`, Geode snapshot, treasury deposit script | Oct 17–Nov 2 |
| 2 | Join signature + Daily Call API (EIP-712 → MySQL) on the `termsAttestation`/`referralAttestation` pattern; `/mine` mobile shell; Geode checker | **Oct 21** |
| 3 | Indexer release: RateUpDown events, `txFrom`, fee `txHash` (Ponder 67/100 tables; blue/green) | Oct 30 |
| 4 | Engine v1: Noon ECS job, MySQL points ledger, Aave-index marks, Ore with last-in-first-out return, vein integrals, streams, House cut, **Levels**, **Balance Engine states**, Spark, referrals, Geodes, manifest + configHash | Shadow run Oct 28 |
| 5 | `/house`: **16-pool heatmap**, Level bars, Founding Seats and numbers, signed pledges, handoff tracker | Nov 2 |
| 6 | Rig builder: wagmi `useSendCalls` (approve + 2× `buySwap`, not in the repo yet) with a 2-transaction fallback; calculator showing ranges; Starter preset in `/get-started` | Nov 2 |
| 7 | `next/og` cards (none exist yet); crystal parameters | Nov 4 |
| 8 | MCP: `get_mine_rate`, `get_krystals`, `get_heatmap`, `build_rig`, `build_daily_call` | Nov 4 |
| Later | KrystalsLedger + RecipientRegistry (light review → Nov 25 root); Crews (Level 1); Staked-Call mining (Level 2, counsel); Tenor of the Week and Crew Chest (Level 3); Rekt Refund (Level 4, counsel); Mine Pools, House Vault, auto-roll, Base markets (S2) | |

**Retire or hold:**
- Replace the browser-computed leaderboard score.
- Don't run Horizon Quest alongside S1.

---

## 11. KPIs

| KPI | W1 | W4 | W13 |
|---|---|---|---|
| Paid wallets (cumulative) | 50 | 500 | **5k** (15k stretch) |
| Gasless callers (cumulative) | 300 | 2k | 15k |
| Geodes activated | 20 | 200 | 2k |
| Daily active (Call or paid) | 50 | 400 | 3k |
| Paid-wallet retention D1 / D7 / D30 | 60 / 40 / – | 60 / 40 / 25 | 60 / 40 / 25 |
| Community House LP | $25k | $250k | $2.5M |
| House Level | 1 | 3 | 5–6 |
| Treasury share of House LP | ~65% | ~20% | <5% |
| Days per pool spent Balanced | — | ≥50% | ≥60% |
| Health | weekly: notional ÷ DV01, pools Hot >48h, net exposure vs thresholds | | |

**Headlines:** wallets, Level, House APY, Krystals mined and spread paid to LPs, never raw notional.

---

## 12. External narrative (copy makes no promises about future value)

> Kairos turns the Aave borrow rate into a daily game. Every day the rate moves and someone ends up on the wrong side. On Kairos, being wrong mines Krystals, at a public Mine Rate that falls as the Mine is dug. Call the rate for free every day to build your streak. Open a Rig, both sides of a swap in one click, on any tenor. Longer markets grow Ore that cracks at maturity. Every loss lands in the House: open LP pools anyone can join, where LPs earn the spread. Blue markets pay buyers more. Red markets pay LPs more. Fill both and the House levels up.

1. "The Mine opens Wed Nov 4, 12:00 UTC. Every day the Aave rate picks a loser. Losers mine Krystals. Founding Seats are open, and the first 100 wallets get the Founder badge."
2. "Borrowed USDC or USDT on Aave before Oct 13? Your wallet may hold a sealed Geode. Check it. It cracks on your first trade."
3. "Kairos Noon, day 9: USDT-90d is red (LPs +100% today), USDC-60d BUY_FLOATING is blue (buyers +40%). Calls are free, and your streak multiplies everything you mine."
4. "House Level 2 unlocked: $100k of community LP and the House 38% in use. The Mine just deepened to 65M, and everyone active this week shares the level-up drop."
5. "Treasury handoff: the USDC-30d House is now 90% community."

**Copy rules:**
- No token, airdrop, allocation, price or value language.
- No promises about what Krystals become.
- Never "$ per Krystal".
- Counsel sets the Terms wording.
- No "insurance", "wash-proof" or "can't be farmed".

---

## 13. Founder decisions

1. **Treasury seed split** ($500 per 1d side; $3k/$4k/$5k per 30/60/90d side). Is there any "maybe more" for a Hot-pool top-up tranche?
2. **Handoff rule:** 50% steps, 2× community, ≤60% use after withdrawal, 10% floor. Too fast or too slow?
3. **Level thresholds** ($25k → $5M community LP; 35–45% use) and what each unlocks.
4. **Mine structure:** two veins (25/75) or eight; Mine size by Level (40M → 200M).
5. **Balance Engine bands** (Cold <30%, Warm 70–85%, Hot ≥85%) and boost sizes (+50% buyers, +100% LPs).
6. **PF:** 0.05% APR or 0.10%. Queue by Oct 28.
7. **Staked Calls (Level 2) and the Rekt Refund (Level 4):** both need counsel.
8. **Geode cohorts and tier sizes,** especially naming Papertrade traders.
9. **Design Partners:** who are the first 20–50?
10. **Safe signers** and the timeline for moving every admin role.

---

## Appendix A. Research coverage

- **Lanes and cases:** perps (11), Papertrade and loss games (11), yield/rates (12), pre-deposit and sales (10), consumer (12), vampire (12), chains (12), post-season outcomes (12), plus two gap lanes (8: friend.tech, PoolTogether, Celestia's stake-for-drops, GMX esGMX/MP, Initia VIP, TGE leverage unwinds, pre-market FDV venues, Sanctum Wonderland).
- **Source data:** the full case JSON, playbook, designs and judge outputs live in the session scratchpad. They are not committed.
- **Verification caveat:** consumer, chain, post-season and vampire lane numbers were partly unverified (search-only). Re-verify any figure before external use.

## Appendix B. Settled pieces carried from v2

- **Base claims:** soulbound mint-only `KrystalsLedger` (`contracts/krystals/ledger/`), with one cumulative merkle total per account across all seasons: `mint = cumulative − synced`.
  - The leaf is bound to chain, contract, account and recipient.
  - Roots: one pending root at a time, 72h timelock, a guardian Safe that shares no signers with the proposer, and a time-based supply envelope.
  - Relayer delivery; `KrystalsRecipientRegistry` on mainnet for contract wallets; EIP-7702 EOAs are treated as EOAs.
- **Infra:** the points ledger lives in MySQL `kairos_db`. The engine runs as an ECS scheduled task reading the live indexer colour through a read-only role, plus an archive RPC.
- **Season config:** canonical JSON hashed into every manifest and root.
