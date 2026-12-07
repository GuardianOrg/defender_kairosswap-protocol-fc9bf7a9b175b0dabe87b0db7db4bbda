# Krystal Rush S1: the social and game layer

Companion to `tasks/plan-krystals-relaunch.md` (v3.1). It was built by four design lanes (daily loop, progression, social, content engine), a repo audit, a fun/slow-start/buildability critique and a merge.

Merged spec v1, 2026-10-15. It combines the four lane designs, the repo audit and the critique. The critique's verdicts and its ten fixes are applied, and the conflicts that remained are settled in §3.0. The incentive layer (plan v3.1) is unchanged. Numbers in [brackets] are placeholders, filled from the manifest at post time.

## 0. TL;DR

1. **Build around the daily loop.** It is the only part that works with 3 players, because everyone plays against the Aave rate. Crews, boards and walls switch on once there are people to fill them.
2. **Kairos Noon (12:00 UTC) is the daily moment.** The round locks and the Map repaints. At about 12:30 results land on `/mine`, and the team posts the day's card.
3. **The free action is the Daily Call:** UP or DOWN on the Aave borrow rate, plus an optional **Kairos Number** guess.
   - Calls never mint. They build Spark, which multiplies paid Krystals inside the 1.5× cap.
   - Once a player is capped, the Number is the skill game.
4. **The Map** is a 16-cell heatmap. It shows where buyers get up to +50% today and where LPs get up to +100%.
5. **Losing is a moment, never a punchline.** The "Mended in gold" line names the House pool your loss landed in and offers you a Seat there.
6. **One verb for every payoff: the Crack.** Geodes crack on a first trade. Ore cracks at maturity: 30d from Dec 4, and 90d with a Diamond core from Feb 2.
7. **Status comes from count, not date.** Founder # and Seat # are numbered from the first block. Counters lead with what moves: "Founder+: 63 of 100 left".
8. **A crew is a captain's referral tree.** It needs no new signature and goes live at House Level 1. Referrals pay 20%/5% on referees' paid Krystals only. Welcome starts at the referee's first paid action.
9. **Capture now, compute later.**
   - Nov 4 ships only what records data or must be seen live, about 20 engineer-days.
   - That fits only if the engine credits its weekly items from Nov 10.
   - Crystals, badges, profiles and stamps follow Nov 18–28.
10. **Honest numbers.**
    - Paid and gasless wallets are always reported separately.
    - Miner Zero and insiders are excluded from every count.
    - Card numbers are rendered on the server.
    - Nothing external says what Krystals become.

## 1. The three signature moments

### Kairos Noon: "The rate picked a loser."
- **12:00 UTC:** the round locks, the Map is fixed for the day and 1d Rigs settle.
- **About 12:30:** RateUpDown's closing checkpoint lands, and `/mine` shows:
  - your Number (the 24h reveal);
  - your Call from two days ago (the 48h reveal);
  - how your Ore moved;
  - today's blue and red cells;
  - one next rung.
- **The team posts the same card.**
- **Why it works small:** the opponent is Aave, so it works with 3 players.

### Mended in gold: the loss moment
- **What every losing settlement says:** "The rate went the other way. [2,050] Krystals mined at Mine Rate [98]. Your loss landed in the [USDT-90d] House, [Hot] today: LPs +100%. Take a Seat."
- **Why it's ours:** this is Papertrade's "lose money, become the house" in our shape. A loss becomes ownership and a route into LP.
- **The seam:** the permanent gold seam on the crystal is kept for big losses only, a liquidation or 50% or more of collateral lost on rate.
- **When:** live as a `/mine` line from the first 1d settlements on Thu Nov 5. The share card follows on Nov 11.

### The Crack
- **The cracks:**
  - Geodes crack on a first qualifying trade, from Nov 4.
  - Ore cracks at maturity: 30d from Dec 4, 60d from Jan 3, and 90d with the Diamond core from Feb 2.
- **The rules:** amounts are fixed, the interior is random and cosmetic, and every crack is numbered.
- **Why it matters:** it is the reason to hold to maturity. It also gives each player a staggered personal calendar instead of one cliff.

Level-ups are the communal beat, but they are not a signature moment. They are undated, and with a slow start the first may be weeks away.

## 2. A new player's first 30 days

Maya has a $500 wallet and Aave V3 USDC debt. She arrives on Wed Nov 11 through a captain's link posted in a Telegram group. Base case: the House is still at Level 0.

| Day | She sees | She does |
|---|---|---|
| **0, Wed Nov 11** | On `/geode`: a sealed Nodule with 400 Krystals inside that "cracks on your first trade". After she joins, `/mine` reads "Locked. Day 1. Spark 1.01× · banked. Number reveals Fri, Call Sat", with the Starter Rig below | Types her address; no wallet is needed. Joins in two prompts: first Terms plus referral, then her first Call (UP, Number 4.91%). Adds Noon to her calendar |
| **1, Thu Nov 12** | The Map: USDC-90d BUY_FLOATING is blue, with buyers at +43%. "Founder+: 31 of 100 left" | Calls from the 12:30 Telegram post. Her streak is 2 |
| **3, Sat Nov 14** | Friday's Number was 3bp off. Today's card says "Called it". The Starter Rig is USDC-90d at $1,000 a side: about $18 locked and about $6–12 in fees and gas, with first-Rig gas back up to $3.60 | Opens the Rig. The Nodule cracks for 400 Krystals. She is FOUNDER #071, confirmed at tomorrow's Noon. Her stack is "1.40× of 1.50×" (Spark 1.06 × Founder+ 1.20 × Welcome 1.10) |
| **7, Wed Nov 18** | Her first Krystal Wednesday: Ore base, a Holding-stream share and the Geode. Crystals ship today, and she taps her Nodule open (Rutile interior). Her crystal is a clear Shard that "turns Emerald Sat". Badge: First Rig. One banked freeze | Shares her Founder card. Sends her link to one friend |
| **14, Wed Nov 25** | Sunday's missed day read "Streak held at 11: you hold USDC-90d." Referrals: 1 joined, 0 paid. If Level 1 landed on Nov 18, crews go live now ("Crew #4 · +6%") and her stack reaches 1.50× (max) | Calls. Watches the Level bars |
| **30, Fri Dec 11** | "Stack 1.50× (max). Calls keep it there. The Number is the game now: #[6] on the Oracle board." Her Ore cracks Feb 12. "Your loss landed in the USDC-90d House, Warm today: LPs +60%. Take a Seat" | Takes a $200 Seat, or doesn't. Either way she is a daily caller with a position, a number and a crystal |

**The teaser cohort hits the cap at once, and the card says so.**
- Dev is a Design Partner who has called since Oct 21.
- On Nov 4 he has 14 lit days and about 5 WINs, so his banked Spark is 1.24×.
- His first Rig makes him Founder+, so his stack is 1.24 × 1.20 = 1.49× on day one.
- For Dev the Call is upkeep, and the Number is the game.
- Crew boost and Welcome exist for late joiners: a week-6 newcomer sits at about 1.05 × 1.10 × 1.20 ≈ 1.39×.

## 3. Feature specs

### 3.0 Shared rules and resolved conflicts

Rules every feature follows:
- **Free actions never mint.** They multiply paid Krystals inside the 1.5× cap, or unlock cosmetics.
- **Randomness is cosmetic only,** and its odds are published in the rulebook.
- **Social actions earn nothing.** Sharing, posting, following and joining earn nothing. Links carry `?rid=`, which pays only on referees' paid Krystals.
- **Privacy and losses.** $ is off by default on every card, handles are opt-in, and nothing ranks losses in $.
- **Empty-room rules:**
  - the Call split shows only once 10 or more people have called that round;
  - boards appear at 7 ranked wallets;
  - walls appear only past 100 entries.
- **Twelve nouns at launch:** Krystals, Mine Rate, Rig, Ore, Crack, the House, Seat, Founder #, Call, Number, Spark, the Map. Other terms appear only where they are relevant.
- **Frozen rules.** Everything is frozen in the Oct 29 rulebook and its configHash.

| Question | Decision |
|---|---|
| Call resolver | Medians from `hourlyRates(T)` plus the 1bp `TIE_BAND`. VOID only on `curveChanged`. Never use `getRound().outcome`: `_settle` in `/home/user/protocol/packages/hardhat/contracts/updown/RateUpDown.sol` refunds every round where one side is empty |
| Call signature | `DailyCall v1 {wallet, round, market, dir, number, nonce}`, frozen Oct 21, with no `cell` field. One Call per wallet per round; the last signature before T counts |
| Join | Two prompts. No one-signature Join, no CrewJoin and no Call key at launch |
| Practice reveals | Computed in the browser with the existing `closedMedians`/`hourlyRates` helpers. The engine resolver (shadow run Oct 28) then recomputes everything from Oct 21 |
| Number target | m1 of round T, the median of [T, T+24h). Ties are shared |
| Oracle of the Day | Named from Oct 23. Its freeze goes only to Verified wallets (at least one paid action), from Nov 4 |
| Spark timing | The week's time-averaged Spark, applied at the Wednesday close |
| Charge | A rulebook term only. The UI says "Spark · banked" |
| Storm Day | The adaptive rule, applied to the Call's medians. Storm Watch is information only. No kink trigger |
| Welcome | Starts at the referee's first paid action |
| Geode root | v1 on Oct 21 (it can only add wallets), final on Oct 29, full list on Nov 4. Uncracked Geodes lapse. Gem names now mean tenor only |
| Balance state | Fixed at Noon. The live colour is only a hint |
| Crystal words | Form means size and colour means tenor. A seam means a liquidation or a rate loss of 50% or more. Prism is a chip |
| Deepest Miner | All Krystals credited that week, shown in Krystals. One board, with a Near me view |
| House vs Miners | Folded into the Wednesday card as community-LP P&L. No season score |
| Noon post | One post, at about 12:30 UTC |
| Level unlocks | Live at the Wednesday close after the Level-up |
| Routes | `/crew/[slug]`, `/s/[id]` and `/og/[kind]`. Use `?rid=`, not `?ref=` |
| MCP tools | Nov 11, to fit capacity. Miner Zero uses the web UI in week 1 |
| "Spark" name collision | Geode copy says "SparkLend", so "Spark" only ever means the multiplier |

### 3.1 Daily loop

**D1. Kairos Noon and `/mine`.** `/mine` *is* the Noon card: one mobile scroll of Results, then Your Mine, then the Map, then one next rung.
- **Rules:** the next Call window opens at 12:00:00. The next rung depends on the player's state:
  - no position: the Starter Rig;
  - 1d positions only: the coldest 90d cell;
  - a loss that landed in a Warm or Hot pool: Take a Seat;
  - already capped: the House.
- **Paid tie:** shows provisional Ore, today's Krystals, the Mine Rate and "Stack x of 1.50×". Every rung is a paid action.
- **Slow start:** every number is about you or about Aave.
- **Share hook:** the Noon card.
- **Ships:**
  - Oct 21: a shell with the Call, the Number, banked Spark, a Noon countdown, a 3-day reveal strip and a calendar file.
  - Nov 4: the full card.

**D2. Daily Call.** "USDC borrow rate: UP or DOWN? Will Friday's average beat Thursday's?" Two thumb-sized buttons, a USDT toggle and one gasless EIP-712 signature.
- **Rules:**
  - The window is [T−24h, T).
  - **WIN:** the median of [T+24h, T+48h) beats the median of [T, T+24h) by 1bp or more in your direction.
  - **PUSH:** the move is under 1bp.
  - A wrong Call reads "Not this time", and the day still counts. "Missed day" means no Call was made.
  - No "Back it with $5" until Level 2 and counsel.
- **Paid tie:** each WIN in the last 15 rounds adds 0.02 to Spark.
- **Slow start:** there is no pot and no opponent.
- **Share hook:** a "Called it" line on the Noon card.
- **Build:**
  - a `daily_calls` table: primary key wallet + round, an `ai_ci` wallet column, and the channel the Call came from;
  - POST accepted only before T, and only from a wallet with a `users` row;
  - rate limits per IP and per wallet;
  - a generic EOA + ERC-1271 signature verifier;
  - the clock helpers move to `packages/shared`.
- **Ships:** Oct 21 (fallback: Fri Oct 23).

**D3. Kairos Number and Oracle of the Day.** An optional stepper under the Call, prefilled with the last 24h median and adjusted in 1bp taps.
- **Rules:**
  - The Number reveals at T+24h, a day before the Call, so every round pays off twice.
  - Oracle of the Day is the smallest error in each market.
  - The Number never feeds Spark.
- **Paid tie:** the Oracle wins a banked freeze, and freezes protect Spark.
- **Slow start:** with 20 callers it is winnable most weeks. It is the game for players who are already capped.
- **Share hook:** "Oracle of the Day · guessed 4.91%, actual 4.913%."
- **Ships:**
  - Oct 21: the Number field.
  - From Oct 23: Oracle of the Day named.
  - Nov 11: the chip and the board.
  - Nov 18: a drawer for rate nerds (utilization, kink).

**D4. The Map.** A 4×4 grid.
- Rows are USDC/USDT × BUY_FIXED/BUY_FLOATING; columns are 1d, 30d, 60d and 90d.
- The 1d column is grey ("no boosts").
- Each cell shows its colour, its boost and its utilization. Tapping a cell opens a trade or an LP deposit there.

Details:
- **Rules:** colours use semantic tokens `--color-cold/warm/hot` in `globals.aurora.css`.
- **Paid tie:** pure routing to paid positions and LP.
- **Slow start:** being small helps. About $7k of 90d notional moves a seeded side by one point, so one Design Partner's $100k-a-side Rig moves two cells by about 14 points.
- **Share hook:** it is the image in the daily post.
- **Ships:** Nov 4. If ready, a hint-only Map goes on `/house` from Nov 2.

**D5. Spark: streak, freezes, halving.** A flame, the day count and "Spark 1.21×", marked "· banked" before any paid action. Up to 3 snowflakes show banked freezes.
- **Rules:**
  - A lit day is a Call or a paid action.
  - Spark = 1 + min(0.30, 0.01 × streak + 0.02 × WINs in the last 15 rounds + badge floor).
  - **Missed day, step 1:** the auto-freeze applies first. While you hold an open 60d or 90d swap leg, the streak holds without growing.
  - **Missed day, step 2:** otherwise a banked freeze is used. You get +1 for each Wednesday whose week had a lit day, and +1 for each Oracle title, up to 3.
  - **With neither,** the streak halves ("cooled"). WINs are kept.
  - **Holiday Freeze:** every miss in the rounds locking Dec 24–Jan 1 is frozen.
- **Paid tie:** only a multiplier. Banked Spark is the hook that turns free players into paying ones, and the card says plainly when you are capped.
- **Slow start:** entirely personal.
- **Share hook:** it appears on the Noon card.
- **Ships:** Oct 21. First banked freezes Oct 28. Holiday Freeze code by Dec 15.

**D6. Storm Days.** A Storm card, plus a Storm Watch banner (information only) while the live rate is 50bp or more away from today's running median.
- **Rules:**
  - A Storm Day is when |Δ daily median| ≥ max(50bp, the trailing-90-day 90th percentile of |Δ|), in USDC or USDT.
  - On the 2025–26 USDC replay that happens about 2 times a month. Run the USDT replay before Oct 29.
  - No double WINs and no Storm Krystals.
- **Paid tie:** one badge, "Survived a Rate Shock", adds 0.01 to the badge floor.
- **Slow start:** Aave makes the news, so it works with 3 users.
- **Share hook:** the Storm card. The first Storm after counsel sign-off switches on Rate Regret.
- **Ships:** rule Oct 29; card and banner Nov 11; badge Nov 18.

**D7. Reminders.** Two channels:
- a calendar file with a daily 11:00 UTC event: "Kairos Noon: your Call closes at 12:00 UTC";
- the 12:30 Telegram post, which also says tomorrow's Call is open.

Details:
- **Rules:** at most one ping a day. Never rank taunts, loss alerts or value language. Push, email and Discord DMs are cut, because each new provider key needs a written proposal first.
- **Paid tie:** every reminder opens `/mine`, which ends on the next rung.
- **Slow start:** 30 people and one daily post make a room.
- **Share hook:** the post can be forwarded.
- **Ships:** Oct 21. Bot v1 Nov 11.

### 3.2 Progression and identity

**P1. Founder # and Seat #.** A Space Mono chip, `FOUNDER #037`. LPs also get `SEAT #014 · USDT-90d`.
- **Rules:**
  - **Founder #** is the order (block, tx, log) of a wallet's first qualifying paid action: a swap at the minimum, $100 or more of LP held 24h, or a Staked Call from Level 2.
  - It stays provisional until the position survives one Noon mark.
  - #1–100 are Founder+ (+20%); #101–1,000 get +10%.
  - Insiders and Miner Zero get no number. A number voided at season end is struck through, and one more is issued.
  - **Seat #** is the order of a wallet's first LP of $100 or more held 24h, while community LP is under $1M.
  - Both numbers are permanent and can't be transferred.
  - Design Partners are ready at 12:00; they don't get access before Noon.
- **Paid tie:** numbers come only from paid actions.
- **Slow start:** the slow start *is* the feature, because early numbers stay low.
- **Share hook:** the Founder card (Nov 4) and the Seat card (Nov 11).
- **Ships:** Nov 4. This can't slip, because numbering starts at the first block.

**P2. Geodes: the checker and the Crack.** `/geode` takes any address or ENS name, with no wallet needed. It shows the tier, "1 of N in this tier", why the wallet qualified and what opens it.
- **Rules:**
  - Snapshot at the Oct 13 pin.
  - **Tiers, with fixed contents:** Pebble 100 · Nodule 400 · Hollow 2,000 · Cavern 8,000 · Mother Geode 30,000 Krystals. The total is capped at 16M, paid pro-rata if exceeded.
  - **v1 root:** Aave V3 USDC/USDT borrowers plus the beta (SparkLend if ready). We promise in writing that later updates only add wallets. Pendle, Boros and Papertrade cohorts go in only if they are ready by Oct 28.
  - **Opening:** any minimum swap, or $100 of LP held 24h. From Level 2, after counsel, a $5 Staked Call opens Pebble and Nodule.
  - **Interior:** keccak(address ‖ crack blockhash) picks Clear 60%, Rutile 20%, Phantom 12%, Twin 6% or Aurora 2%.
- **Paid tie:** cracking a Geode needs a paid action.
- **Slow start:** it needs no Kairos users at all, and "[37] cracked of [N] sealed" is honest at any size.
- **Share hook:** five static tier images on Oct 21; the crack card on Nov 18.
- **Ships:** checker Oct 21 (never slips); a crack line on `/mine` Nov 4; the ceremony Nov 18, replayed for every crack so far.

**P3. The crystal.** `KrystalShowcase.tsx` is split into pure geometry, a static `<CrystalSvg>` for OG cards, and the interactive wrapper that keeps the lighting.
- **Rules:** five layers.
  - **Size:** 8 forms by lifetime paid Krystals: Seed 1, Shard 1k, Point 5k, Cluster 25k, Druse 100k, Spire 500k, Cathedral 2.5M, Monolith 10M.
  - **Colour:** the longest tenor held 7 days or more: Quartz (1d), Amethyst (30d), Sapphire (60d), Emerald (90d). It never downgrades.
  - **Gold seams:** one for each position liquidated, or with 50% or more of its collateral lost on rate.
  - **Diamond core:** a 90d position held to maturity, so none before Feb 2.
  - **Geode interior.**

  Other rules:
  - The arrangement is seeded from the address.
  - Prism is a chip, not geometry.
  - Storm, Holiday, Witness and Oracle are profile stamps.
  - The S1 Specimen is the crystal's parameters written into the Feb 3 manifest, not an NFT.
- **Paid tie:** every input is paid.
- **Slow start:** personal, and "Diamond core #3" is rare by construction.
- **Share hook:** a card on each size or colour change. Sell the Diamond core, not Emerald: every Starter Rig reaches Emerald in a week.
- **Ships:** v1 Nov 18; stamps Nov 28; seams Dec 1–4; Diamond core by Feb 1.

**P4. Badges (six, not twelve).**
- **Rules:** each badge adds 0.01 to the badge floor (max 0.06), and the floor never decays.
  - First Rig.
  - First Seat.
  - The Hedger: BUY_FIXED against your own Aave debt.
  - Answered the Map: opened in a Cold cell, or held LP in a Warm or Hot one.
  - Held to Maturity.
  - Survived a Rate Shock.
- **Paid tie:** each badge is a paid action, and the floor multiplies paid Krystals only.
- **Slow start:** personal, and paced by maturities.
- **Share hook:** a row on the profile.
- **Ships:** Nov 18, computed back to Nov 4.

**P5. Profile `/u/[address]`.** A thin server page showing:
- the crystal and ENS name;
- the chips and one title;
- stats: Krystals this season, Ore growing, markets held (x/16);
- badges, streak and crew;
- one button for visitors: "Mine with [maya.eth]" → `/get-started?rid=`.

Details:
- **Rules:** everything is derived. $ is off by default, and nothing ranks losses. Counsel writes the footer. `/portfolio/[address]` covers this until Nov 18.
- **Paid tie:** the button binds a referral.
- **Slow start:** the Mine Log (Nov 28) turns small-cohort facts into status: "Active the week Level 1 unlocked, one of [38]."
- **Share hook:** a per-address OG image, which is also the invite preview.
- **Ships:** Nov 18.

### 3.3 Crews, referrals and competition

**C1. Referrals.** An Invite sheet one tap from `/mine`, and a panel listing referees as joined, paid or live.
- **Rules:**
  - A referral binds at the first Terms signature and is never overwritten.
  - Tier 1 gets 20% and tier 2 gets 5% of the referee's paid Krystals, on top, from a 10M reserve.
  - A referee goes live after a paid position held 72h, or $100 of LP held 7 days. Earnings are then backpaid.
  - Welcome gives the referee 1.10× for 14 days from their first paid action.
  - `/referral/:id/count` counts signers today; it gets split into joined and paid.
- **Paid tie:** referrals pay only on paid Krystals.
- **Slow start:** everyone is a referrer, and tier 2 credits captains.
- **Share hook:** the referrer's profile card is the link preview.
- **Ships:** binding works today. Engine math Nov 10; panel Nov 11.

**C2. Captain crews.** A crew is a captain's referral tree, numbered permanently, with a page at `/crew/[slug]`. The existing Terms `referrer` field decides who is in it.
- **Rules:**
  - **Captains:** 10–15, by invitation.
  - **Membership:** your crew is the captain at the root of your referral chain, up to 50 members in bind order. Anyone past 50 has no crew. No switching in S1.
  - **Boost:** +1% per active member, up to +25%. Active means $25 or more of collateral or LP on 3 of the week's 7 days, or a settled paid position. Callers add nothing.
  - **Board:** the sum of the square roots of each active member's paid Krystals. A crew needs 3 active members to rank.
  - **Open crews (Level 2):** these need a CrewJoin signature.
  - **Chest (Level 3):** 0.25M a week, pro-rata to Crew Score. No crew takes more than 30%, and only members who joined 7 or more days earlier are paid. The captain's 5% is a founder call.
- **Paid tie:** the boost sits inside the cap, as the catch-up path for late joiners.
- **Slow start:** crews are dead below about 20 players, so they wait for Level 1. The links capture membership from Oct 21.
- **Share hook:** "Crew #4 · +[6]% ([6] active). 3 more active → +[9]%."
- **Ships:** built Nov 5–13; live at the close after Level 1.

**C3. Boards and titles.** Engine-backed `/boards` with Near me, Verified and Open tabs. The browser Score, the Points card and the Booby prize (`CompetitionBoard.tsx`, `QuestAnnouncement.tsx`) are retired on Nov 4.
- **Rules:**
  - **Oracle:** rolling 15 rounds; 7 Calls to rank; ranked by WINs, then by Number error.
  - **Deepest Miner:** Krystals credited that week.
  - **Crews:** from Level 1.
  - **House MVP (December):** the most community-LP $-days in Warm or Hot cells.
  - **Agents (Dec 9):** a spotlight until 5 agents each serve 3 or more paid wallets.
  - **One title chip** covers Oracle of the Day, Deepest Miner, Crew of the Week and House MVP. Names are opt-in, nobody holds a weekly title twice running, and titles carry no Krystals.
- **Paid tie:** none. The prize is a chip, or a freeze.
- **Slow start:** Near me hides two-person tables, and an empty board reads "opens at 7 · [4] so far".
- **Share hook:** opt-in title lines in posts.
- **Ships:** Oracle and Deepest Miner Nov 11; Crews at Level 1; House MVP Dec 2; Agents Dec 9.

### 3.4 Community goals

**G1. House Levels.** Two bars on `/mine` and `/house`, pinned in Telegram.
- **Rules:**
  - Levels follow plan §4.3.
  - A Level watch post goes out when both bars pass 80%.
  - A Level-up brings a card ("the Mine deepened"), the drop (pro-rata to paid Krystals) and "You built X%": your share of the week's growth in community LP and in backing used, averaged.
  - A Witness stamp replaces the random facet.
- **Paid tie:** the drop and "You built" come only from paid activity.
- **Slow start:**
  - Level 1 is sized for the Design Partners, and Level watch turns a $4k gap into a story.
  - A DAO hedge too big for today's pools becomes a Level-watch story, not a pitch. A 90d side holds about $0.6M at the kink.
- **Share hook:** the Level-up card and the Level watch post.
- **Ships:** bars Nov 4; cards Nov 11.

**G2. Public `/house`.** Read-only, no wallet needed. It shows:
- the Level bars and the Map;
- the Mine Rate, Founder+ left and the next Seat #;
- community vs treasury share for each pool;
- Miner Zero's trades, marked.

Details:
- **Rules:** data comes only from the indexer and the manifest. Krystal figures are provisional until Wednesday. No addresses appear without opt-in.
- **Paid tie:** every cell ends in Open or Take a Seat.
- **Slow start:** "Next Seat #015" makes 10 users look like a race.
- **Share hook:** the Map tile.
- **Ships:** Nov 2 if ready. Pledges Nov 11 (founder call). The handoff tracker comes at Level 2. This trims plan §10 #5.

### 3.5 Share and content engine

**S1. Card Forge.**
- **Pieces:**
  - `/og/[kind]` renders a PNG: nodejs runtime on Amplify SSR, vendored OFL fonts, Aurora tokens, matching `thumbnail.png`.
  - `/s/[id]` is the share page.
  - Each card row freezes its payload and configHash.
- **Rules:**
  - Never take text from the URL, so nobody can render a fake receipt.
  - $ off by default, handles opt-in, one "firsts" line per card.
  - Keep `ShareProfitButton`'s share chain and delete its canvas.
  - Attribution comes from `?rid=` plus the card id, in MySQL.
- **Paid tie:** each card records a paid action or ends in one paid CTA.
- **Slow start:** low numbers are the brag.
- **Ships:**
  - Nov 4: Founder and Noon cards.
  - Nov 11: loss, Seat, Storm, Level-up and Wednesday cards.
  - Nov 18: crystal card.
  - Dec 1–4: Ore crack card.

**S2. Noon post.** One post at about 12:30 UTC on X and Telegram.
- **Rules:**
  - It leads with the rate and the Map.
  - It reads "Practice day N" until Nov 3, then "Day N of the Mine".
  - Caller counts appear in the weekly post only. The Oracle is named only if they opted in.
  - Posted by hand (5 minutes) until the bot is approved.
- **Paid tie:** it points at the boosted cells.
- **Slow start:** the news is the rate, not our user count.
- **Ships:** Oct 21.

**S3. Krystal Wednesday.** A card and a 6-post thread, drafted from the manifest and edited by hand.
- **Always in it:**
  - paid vs gasless wallets, even at 41, with insiders and Miner Zero excluded;
  - Krystals credited;
  - community-LP spread and rate P&L, with treasury on its own line;
  - cells that flipped, the Level bars and Founder+ left;
  - opt-in titles.
- **Never in it:** a $/Krystal ratio or a season score.
- **Slow start:** "0.25M split among [63] wallets" is true, and it is our best line.
- **Ships:** a labelled dry run Oct 28; live Nov 11.

**S4. Rate Regret.**
- **What:** shown in the Geode result. It compares the variable interest a wallet actually paid with a labelled proxy: a 30d fix re-set monthly at the trailing 7-day rate, estimated fees included.
- **Scope:** Aave V3 USDC/USDT over 12 months, from debt-token Mint/Burn events.
- **Rules:**
  - "Saved" is shown as proudly as "cost".
  - Receipts under $10 of interest are hidden.
  - Counsel reviews the copy.
- **When it goes live:** in calm rates the result is noise, so it switches on at the first Storm Day after counsel. If there is none by Dec 16, publish the aggregate only.
- **Paid tie:** its only CTA is a paid fix with the Borrower Seal.
- **Ships:** built Nov 5–25.

**S5. Researcher pack.** Version 0.9 goes to 10–20 analysts on Oct 26.
- **Contents:**
  - the draft rulebook;
  - the Mine Rate curve and the Balance Engine;
  - cost ranges, with fees and expected Krystals in separate columns;
  - an Aave hourly CSV;
  - "known weaknesses" at design level.
- **Calculator:** Oct 29.
- **Rules:**
  - Never "fees per 1,000 Krystals".
  - No payment, no perks, no required post and no review of their conclusions.
  - Every piece is linked, critical ones included.
- **Cost:** founder time only.

**S6. Telegram.** One group with forum topics (Noon, Rigs, The House, Crews, Agents, Help) plus an announcements channel, set up by hand on Oct 21.
- **Rules:**
  - Nothing rewards joining or posting.
  - The team is in the room 12:00–14:00 UTC.
  - No Discord.
- **Bot:** v1 broadcasts from Nov 11, after the proposal: Noon, Level watch, Level-ups and Storms. v2 (wallet link, DMs, inline Calls) comes later.

### 3.6 Agents

**A1. MCP tools (Nov 11).**
- `get_mine_rate`, `get_heatmap` and `get_krystals`.
- `build_daily_call`, which returns typed data that the agent signs and POSTs.
- `build_rig` ships with the Rig builder.
- Fix the stale "five tools" header. Build each API route first, then the tool.

**A2. Miner Zero.** A team-run agent wallet.
- **Status:** labelled and listed in the insider registry. It earns 0 Krystals, is excluded from every count and board, and its trades are marked on `/house`.
- **Each Noon:** it posts one pick and makes its Call. It opens a $1,000-a-side Rig only where buyers get +40% or more, capped at $50 a week.
- **Framing:** this is the team moving the Map, and we say so.
- **Phases:** by hand Nov 4, via MCP Nov 11, automated Dec 9.

**A3. Agent codes and the auto-miner (Dec 9).**
- First check that trailing calldata survives batched and smart-wallet calls.
- Agent codes earn no Krystals in S1.
- The auto-miner is MIT-licensed, dry-run by default, keeps keys local and has a hard weekly budget.

## 4. Ship plan

**Capacity:**
- Oct 15–Nov 4 gives about 52 engineer-days. After review churn and the engine, indexer, Rig builder and ops, about 14 are left for this layer.
- The cut below needs about 20.
- So the engine must **build to the first credit**. The streams, House cut, referral tiers, Welcome, drops, Founding Vein and MP are all credited weekly and can be computed after the fact. Making them due Nov 10 frees about 6 days.
- That leaves no slack.

| Teaser, Wed Oct 21 Noon | Days |
|---|---|
| Remove the EarlyAccessGate on prod (founder decision) | 0.25 |
| Geode checker v1, v1 root, 5 static tier images | 3.5 |
| Join (existing Terms + referral) + Daily Call API + Call UI with Number | 4.75 |
| `/mine` shell with calendar file | 1.5 |
| **Total** | **10.0** |

| The Mine opens, Wed Nov 4 Noon | Days |
|---|---|
| Engine read API (`/mine/state`, `/mine/wallet/:addr`) | 1.5 |
| The Map | 2.5 |
| `/mine` as the Noon card | 1.0 |
| Public `/house`, read-only | 1.0 |
| Card Forge + Founder and Noon cards | 3.0 |
| Founder # / Seat # chip and counter | 0.5 |
| Retire the Booby prize, browser Score and Points card; take KTK off the crystal | 0.5 |
| **Total** | **10.0** |

- **Engine items due Nov 4:**
  - the Call resolver;
  - streak, Spark, freezes and halving;
  - Balance states;
  - Mine Rate and Ore marks;
  - provisional Founder and Seat numbers;
  - the Geode crack record.
- **Teaser fallback:** Calls go live Fri Oct 23. That gives 12 banked days, and the first reveals move to Oct 25–26. The Geode checker never slips.
- **If Nov 4 slips:**
  1. Move Card Forge to Nov 11; the founder posts `/mine` screenshots instead. This saves 3 days.
  2. Then move `/house` to Nov 11, which saves 1 more.
- **Never cut:** the Call API, the Geode checker, the Map, `/mine` or the Founder counter.

**Nov 5–18 (about 23.5 days, plus 2.5 conditional)**
- **By Nov 11:**
  - MCP tools (1);
  - Wednesday card and thread draft (1);
  - loss and Seat cards (1);
  - Oracle board and chip (1.5);
  - Deepest Miner (1);
  - referral panel (1);
  - Storm card, Storm Watch and Level-up card (1);
  - Telegram bot v1 (1.5).
- **Nov 5–13:** captain crews (3.5), switched off until Level 1.
- **By Nov 18:**
  - crystal v1, `/u/[address]`, profile OG and the crack ceremony (8);
  - six badges (2);
  - Number drawer (1);
  - Call key (2.5), only if D7 data shows people dropping off at the signature.

**Unlocked by House Level** (each switches on at the Wednesday close after the Level-up)
- **Level 1:** captain crews, the crew board and Crew of the Week.
- **Level 2:**
  - Staked Calls mine (after counsel), which brings the "Back it" toggle and the $5 Geode opener.
  - Open crews via CrewJoin (2).
  - The handoff tracker (1).
- **Level 3:** Crew Chest (2) and Tenor of the Week on the Map (0.5).
- **Level 4:** Rekt Refund (after counsel).
- **Level 5:** Founding Seats close.

**Dated later in S1**
- **Sat Nov 28 (Crystallize Day):** stamps and the Mine Log (2).
- **Dec 1–4:** seams (1.5); day-30 templates, Ore crack card and House MVP (1.5).
- **First Storm Day after counsel:** Rate Regret (2).
- **Dec 9:** agent codes, Agent spotlight, the auto-miner and automated Miner Zero (3+).
- **Dec 15:** Holiday Freeze code.
- **Feb 1–3:** the Diamond core and the Specimen.

**S2 or later**
- Telegram bot v2 (5.5).
- On-demand Rate Regret (2).
- Partner kit, after Level 1 at the earliest.
- DAO forum template, after counsel.
- One opt-in Wall.
- Push and weekly email, each by written proposal.
- Discord, for builders only.
- Guest Call and a Telegram Mini App.

**Cut from S1**
- Map Calls, Rekindle and Storm double WINs.
- Crystal facets, the frost rim and plinths.
- Crew Goals, crew switching, leagues and House Patrons.
- The Storm Rider and Cold Front titles.
- The 12-tile lesson path.
- Push, daily email, Discord and the roles bot.
- The sim repo and story images.
- Any $ loss ranking.

## 5. Content calendar

Roles:
- **F:** founder.
- **C:** comms owner. This is the founder unless someone else is named, about 45 minutes a day.
- **E:** engineer on call.
- **Caps:** captains.
- **MZ:** Miner Zero operator.

| Date | Public | Behind the scenes |
|---|---|---|
| Oct 15–20 | — | F: ~150 named DMs to land 10–15 captains. Telegram set up. Counsel reads the Geode and Join copy |
| **Wed Oct 21** | 12:00 C: one thread with one action ("check your Geode"). Live: checker, v1 root hash, Join, practice Calls; Telegram opens. 12:30: Practice day 1 | Caps get their links; E on call |
| Thu Oct 22 | C: Geode tier counts | F: captain calls |
| Fri Oct 23 / Sat Oct 24 | C: first Number reveal / first Call reveal | |
| Sun Oct 25 | F: "How the Mine Rate works" thread | Final edit of the researcher pack |
| Mon Oct 26 | — | F: researcher pack goes out |
| Tue Oct 27 | C: "What the Map will show" (labelled mock-up) | First captain call |
| Wed Oct 28 | C: Krystal Wednesday dry run, labelled "shadow run" | E: engine shadow run |
| Thu Oct 29 | F: rulebook, configHash, final Geode root, Rig calculator | |
| Fri Oct 30 | F: X Space with 1–2 researchers; link every piece | E: indexer release |
| Oct 31–Nov 1 | C: 40-second phone recording of the Starter Rig; "1,000 Founder badges, 0 taken" | Design Partner walk-throughs |
| Mon Nov 2 | F: treasury deposit thread with tx hashes; `/house` goes public | |
| Tue Nov 3 | F: "Tomorrow at Noon" | Caps briefed; counsel checks launch copy |
| **Wed Nov 4** | 12:00 the Mine opens. 12:30 Day 1 post. Founder cards as they confirm. 18:00 F: honest day-one numbers | Everyone on call |

**Daily, from Nov 4**
- **12:00–14:00 UTC:** someone is in the Telegram group (F and E take turns).
- **12:30:** C posts the Noon card.
- **About 13:00:** MZ posts Miner Zero's pick.
- **30 minutes a day:** C replies to shared cards.
- **On a Storm Day:** C adds the Storm card.

**Weekly**
- **Tuesday:** captain call (F).
- **Wednesday 12:30:** Krystal Wednesday card and thread. C drafts it and E checks the numbers.
- **Thursday:** a Level watch post if both bars pass 80%; otherwise "what the Map did this week".
- **Friday:** the Founder count and the next Seat number.
- **Weekend:** a researcher's piece, or a Rig breakdown from a volunteer.

| Week | Beats |
|---|---|
| W1, Nov 4–10 | Nov 5: first 1d settlements and the first "Mended in gold" lines. First Oracle freeze. Nov 10: the engine's first-credit items |
| W2, Nov 11–17 | First live Krystal Wednesday. Boards; loss, Seat, Level-up and Storm cards; bot v1; MCP. A Level-up post if reached |
| W3, Nov 18–24 | Crystals, profiles and the crack ceremony ("every Geode cracked so far opens today"). Badges. Crews go live if Level 1 landed |
| W4, Nov 25–Dec 1 | Root proposed Nov 25. Sat Nov 28 is Crystallize Day: first Base delivery, stamps, Mine Log. Dec 1: W4 numbers against targets, reported honestly |

## 6. Sample copy

**Geode checker**
- Result: "Sealed Nodule Geode. 1 of [41,200] Nodules. Why: Aave V3 USDC borrower before Oct 13. Inside: 400 Krystals, fixed. Cracks on your first trade from Nov 4."
- Empty: "No Geode sealed here. Calls are free, and every day you call banks Spark for your first trade."
- X post: "Borrowed USDC or USDT on Aave before Oct 13? Your wallet may hold a sealed Geode. Check any address, no connect needed: kairosswap.com/geode"

**Join and Call**
- Join prompt: "Accept the Terms and join Krystal Rush. Free, no gas. Invited by [maya.eth]."
- Locked: "Locked. Day [14]. Spark [1.24]× · banked, switches on with your first trade. Number reveals [Fri], Call [Sat]."

**Results**
- WIN: "Called it. UP: Thu [4.87%] → Fri [4.95%]."
- Streak halved: "Missed day. Streak cooled [18] → [9]. Your WINs are kept."
- Capped: "Stack 1.50× (max). Calls keep it there."

**Cards**
- Founder: "FOUNDER #037. Krystal Rush S1. Founder+: [63] of 100 left."
- Seat: "SEAT #014, USDT-90d House. Founding Seats close at $1M of community LP."
- Mended in gold: "The rate went the other way. [2,050] Krystals mined at Mine Rate [98]. My loss landed in the [USDT-90d] House." CTA: "[Hot] today: LPs +100%. Take a Seat."
- Crack: "Nodule cracked: 400 Krystals. Geode #[12], Rutile interior."
- Ore crack: "Held 90 days. Ore cracked: [1,240] → [6,200] Krystals (4× tenor, +25% for holding to maturity)."
- Storm: "Storm Day: Aave USDC borrow +[0.72]% in 24h. Positions held through it earn Survived a Rate Shock."
- Level watch: "Level watch: community LP $[20.6]k of $25k, House in use [33]% of 35%."
- Level-up: "House Level 1. The Mine deepened: 40M → 50M, Mine Rate [94] → [95]. You built [2.1]% of it, one of [41] wallets active this week."
- Referral: "[maya.eth] invited you. Your first 14 days of paid mining get +10%, starting with your first trade."
- Rate Regret (after counsel): "Aave V3 USDC, last 12 months. Floating interest paid: $[3,410]. A 30d fix re-set monthly at the trailing 7-day rate, estimated fees included: $[2,126]. Floating cost $[1,284] more. Simple proxy, not a Kairos quote." The other outcome: "Floating saved $[312]."
- Profile footer (counsel writes the final wording): "Krystals are season points."

**Posts**
- Noon: "Kairos Noon, Day [9]. Aave USDC borrow [5.38]% ([+0.07]), USDT [6.02]% ([−0.11]). Blue: [USDT-90d BUY_FIXED], buyers +[43]%. Red: [USDC-30d BUY_FLOATING], LPs +100%. Mine Rate [97.6]. Tomorrow's Call is open until 12:00 UTC. Calls are free."
- Wednesday, first post: "Krystal Wednesday, week [2]. [1.84M] Krystals credited to [63] paid wallets; [412] gasless callers. Insiders and Miner Zero excluded. Manifest + configHash: [link]"
- Wednesday, LP post: "Community LPs this week: spread $[1,050], rate P&L $[+262]. Treasury LP, reported separately: $[…]."
- Miner Zero: "Miner Zero, Day [3]. Team-run, earns 0 Krystals, excluded from every count. Bluest cell: [USDC-90d BUY_FLOATING], buyers +[43]%. Opened a $1,000-a-side Rig: [tx]."
- Deposit: "Treasury LP is in: $50,000 across 16 pools (tx hashes below). It earns zero Krystals and hands over to community LPs by a published rule."
- Day one: "Day one of the Mine: [14] paid wallets, [230] gasless callers, $[8.2]k community LP, Level 0. Small, real, on-chain."
- Captain DM: "We open a loss-mining game on Aave borrow rates on Nov 4. Would you captain a crew? It's your referral tree, numbered from the first block. No payment, no perks, nothing to post."
- Researcher DM: "Draft rulebook, Mine Rate curve, cost ranges and three years of Aave hourly rates. Numbers freeze Oct 29. Please try to break it. No payment, no perks, no review of what you write."

## 7. Metrics

**How we count**
- Sources are MySQL and the indexer only, never Mixpanel.
- Counts come first, then percentages. Any cohort under 30 is labelled "small n".
- Insiders and Miner Zero are excluded.
- A lit day is a Call or a paid action.

| Metric | W1 (Nov 10) | W4 (Dec 1) | W13 (Feb 2) |
|---|---|---|---|
| Daily lit wallets (7-day average) | 40 | 200 | 1,000 |
| Gasless callers / paid wallets, cumulative | 200 / 40 | 1,200 / 250 | 8,000 / 2,500 |
| Paid D1 / D7 / D30 (lit day) | 60% / 40% / – | 60% / 40% / – | 60% / 40% / 25% |
| Free-caller D1 / D7 / D30 | 40% / 20% / – | 40% / 20% / – | 40% / 20% / 10% |
| Paid wallets with capital still in at day 30 | – | – | 50% |
| Callers who pay within 14 days | 25% (teaser cohort) | 15% | 15% |
| Weekly active callers on a 7+ day streak | 30% | 30% | 30% |
| Calls carrying a Number | 40% | 40% | 35% |
| Captains / crews with 3+ active / paid wallets in a crew | 10–15 / – / – | 12 / 6 / 50% | 30 / 25 / 30% |
| Shares per weekly active wallet (`/s/` rows created) | 0.2 | 0.3 | 0.3 |
| Card-attributed Joins, cumulative | 10 | 80 | 600 |
| Referees joined → live / referred share of new paid wallets | 35% / 70% | 25% / 50% | 20% / 35% |
| Geode addresses checked / cracked, cumulative | 1,500 / 15 | 5,000 / 100 | 20,000 / 800 |
| Telegram members (not counting the team) | 60 | 200 | 1,000 |

These targets sit below plan §11 (paid 50/500/5k, callers 300/2k/15k, Geodes 20/200/2k) on purpose, because we start from ~3 users and ~2k followers. Beating them by 2× means we are on plan.

**Decision triggers**
- **Free-caller D7 under 15%,** with people dropping off at the second signature: build the Call key in the Nov 18 slot.
- **A Number on under 20% of Calls by W3:** hide the stepper behind "Add a Number".
- **Under 0.1 shares per active wallet at W4:** stop adding new kinds of card.
- **No rise in active members two weeks after crews go live:** stop crew work and keep referrals.

## 8. Open questions for the founder

1. **Build to the first credit?** Moving the weekly-credited engine items to Nov 10 is what makes Nov 4 fit. Without it, Card Forge and `/house` slip to Nov 11.
2. **EarlyAccessGate:** remove it on prod before Oct 21? Otherwise only wallets with a code can Join.
3. **Founder inside or outside the 1.5× cap?** Teaser Founder+ players sit at 1.49× on day one. My recommendation: keep it inside, and say so plainly on the card.
4. **Auto-freeze for $100 or more of 60/90d LP,** so passive LPs get no daily chores? My recommendation: yes.
5. **Geodes:**
   - a v1 root that can only add wallets, with the final root on Oct 29;
   - uncracked Geodes lapse;
   - the new tier names;
   - whether to name Papertrade traders as a cohort.
6. **`/get-started`:** make the Starter Rig a choice inside the flow, and add a Share step to the success screen? The Share step reverses an earlier design choice.
7. **Proposals:** approve the Telegram bot token now, since it is needed by Nov 11. SES, VAPID keys and X API posting can wait.
8. **Crews:**
   - who the 10–15 captains are;
   - the active bar ($25 held on 3 days of the week);
   - the captain's 5% of the Chest;
   - members past 50 left without a crew, and no switching.
9. **Referral go-live:** a paid position held 72h, or $100 of LP held 7 days?
10. **Miner Zero:** run it at all? Who operates it? Is $50 a week the right cap?
11. **Comms owner:** who carries about 45 minutes a day, plus the Wednesday thread?
12. **Counsel order:**
    1. Join and Geode copy (by Oct 20);
    2. Rate Regret;
    3. Staked Calls and the $5 Geode opener;
    4. the profile footer;
    5. the DAO forum template;
    6. the Rekt Refund.
13. **Targets:** track this base case (40 / 250 / 2,500 paid wallets) next to plan §11, and publish neither as a promise?