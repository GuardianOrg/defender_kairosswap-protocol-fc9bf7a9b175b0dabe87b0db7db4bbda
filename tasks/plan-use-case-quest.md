# Playbook Quest: a use-case trading quest with a daily dashboard (2026-11-03)

Round 2, after Vince's feedback:
- "dead simple dashboard with apple polish"
- "each cta needs to trigger a transaction to complete the trade (trades off this page should count also and show up here)"
- "rules should limit botting by rewarding size and accuracy"

Every number below lives in one config, `packages/nextjs/utils/quests/playbookQuest.ts`, and the page derives its copy from it. All of them are proposals.

## Round 4: production-ready, with referrals (2026-11-05)

Vince: "make your best effort to finish this up as I've described. The goal and incentives should align to show users the
use cases for swaps, make it easy, and also heavily incentivize referrals that push actual trading volume and DAU up. Keep
going until you have this ready to deploy to production; you may not ask questions."

**What changed:**
- **Referrals:** a new category taking half the pot ($500), scored on the server. See
  `tasks/plan-quest-referrals.md`.
- **The $1,000 split:**
  - referrals $500: top 3 $200/$100/$50, plus a raffle of 6 × $25;
  - points board $250: top 5 at $100/$60/$40/$25/$25;
  - every-section club $150 ($25 each, up to 6);
  - 14-day-streak club $100 ($25 each, up to 4).
- **One pipeline:** `utils/quests/playbookData.ts` (reads) and `playbookTrades.ts` (classification) are shared by the
  dashboard, the referral route and the final calc.
- **Launch:** `/quest` opens on production once `NEXT_PUBLIC_PLAYBOOK_QUEST_START` / `_END` are set (QuestGate).
  - Before that it opens on preview hosts only, counting a rolling week.
  - Once it has dates it gets real metadata, a sitemap entry and a "Quest" nav link.
  - The page has upcoming, live and ended states, and nothing is read before the start.
  - The mock-standings toggle shows only on preview hosts.
- **Carry card:** shows the best trade a wallet can buy itself (`isWalletBuyable`: no Hyperliquid basis trades, no KYC
  T-bill funds).
- **Payout:** a final-calc script, a prize allocator, the prize tree and a `PlaybookQuestPrizes` deployment, all
  following the Horizon pipeline (`scripts/questPlaybookFinal.md`).

**Deploy order (production):**
1. `INTERNAL_API_KEY` (`openssl rand -hex 32`, one per environment) in Secrets Manager `kairos/api/{env}`. The same
   value goes in Amplify as `KAIROS_API_INTERNAL_KEY`. Amplify also needs `RPC_URL_MAINNET` and `RPC_URL_BASE`, which it
   already has. No schema migration is needed.
2. Merge. The API and the app deploy, and `/quest` stays hidden on production.
3. Counsel signs off on the raffle and the official rules.
4. Choose the length: `PLAYBOOK_QUEST_DAYS` (7 or 14) in `utils/quests/playbookQuest.ts`.
5. Set `NEXT_PUBLIC_PLAYBOOK_QUEST_START` (unix seconds, a UTC midnight) and rebuild. The page, nav link, announcement
   and sitemap go live, and the referral board starts scoring. The end date follows from the length.
6. Smoke test on dev first: make one trade per section, and sign up a second wallet with an invite link and trade.
   Every section should tick within a minute, and the referral row should show the friend within about 2 minutes.

## Round 3: one best card per section

Vince: "Again this should be a dumb click the button type page. Each section should show only one opportunity or predict
card (highest yield) with a see all button. Eg 30,60,90 markets should show whatever the best spread is even if negative
for the buyer. We will also be improving the carry page to have one click trades (similar to the Aave page)."

Each section is now a title, its status (done, trades, points), "See all", and one card: the full page's own first card,
ranked by the same hooks, so the dashboard and the page can't disagree. The best is shown even when it's negative.

| Section | The one card | Ranked by (same as) | Button | See all |
|---|---|---|---|---|
| Today's 24h swap | Predict's hero card (`PredictBookCard`) | The best current spread across the real-USDC Base 1-day books (`useBestBook`, moved out of the homepage hero; a book's on-chain `seriesSpacing` keeps dev's 7-day books out) | Up / Down open Predict's own ticket | `/predict` |
| Fixed-rate loan | "Borrow USDC fixed for 90 days · 4.82%" vs Aave variable | The lowest fixed rate over every live coin and term at a 10,000 loan (`useTermRates`, /borrow's "from" rates) | Get this rate → Borrow Fixed sheet on that coin and term | `/borrow` |
| Carry trade | /carry's card (`CarryCard`) | /carry's own ranking (`useCarryOpportunities`, moved out of the page: USDT, longest term, 10,000) | Borrow fixed → the sheet preset to the card's asset, term and amount | `/carry` |
| 30 / 60 / 90-day swap | The swap Predict card (`PredictionCard`) | The highest APR over every rate and both sides at the term (`useSideQuote`, as /predict's swap cards) | Up / Down → the swap sheet on that market and side | `/markets?term=30d` |

One-click carry: the carry card's button is the seam. Today it opens Borrow Fixed preset to the card; once /carry gets a
one-click carry trade (the loan and the move into the yield asset in one transaction, like Borrow Fixed on /aave), the same
button opens that flow instead and nothing else on the dashboard changes. Some cards can never be one click (Hyperliquid basis
trades, KYC-only T-bill funds).

## What the dashboard is

`/quest` is one column, behind `QuestGate`.
- **Unscheduled:** only localhost and dev.kairosswap.com serve it. Its metadata is `noindex` with neutral wording,
  because production still renders it.
- **With dates:** it opens everywhere, indexed, with a nav link.

**Top to bottom** (round 4, after "make this simple"):
1. **The title:** "Day 6 of 21 · $1,000 USDC in prizes · 15 days left", or "Starts …" / "Ended …".
2. **How it works:** four steps with a worked example.
3. **The summary card:** points, rank, day streak, "N of 6 quests done".
4. **Quests:** seven numbered items: the daily 24h swap, the fixed-rate loan, the carry trade, the 30/60/90-day swaps
   and inviting friends. Each shows:
   - its name and what to do;
   - how it earns points, with a worked number;
   - its bonuses as chips, and today's status.
   The trade card, or the invite link, is folded under a button and loads only when opened.
5. **Prizes:** who wins and how much, each row's value its pool, adding up to $1,000.

There is no separate rules list: each rule sits on the quest it belongs to.

On preview hosts, the Live / Day 1 / Day 6 / Last day buttons switch the progress to mock standings; the cards always
read live data.

### Every button sends the real transaction on the page, reusing the audited trade code

| Card | Opens | Reused as-is |
|---|---|---|
| Predict | Predict's own ticket (`PredictTicket` → `PredictOrder`): approval, deposit and take in one multicall, then `TradeSuccess` | The ticket holds the Base network exemption (`holdBookChain`) while open, so it works off an order book page |
| Fixed-rate loan, Carry trade | `QuestLoanSheet` → Borrow Fixed, preset to the card's coin and term (and the carry's amount) | `BorrowFixedFlow`: the `/borrow` page body moved into a component unchanged. A wallet with an unfixed Aave loan also gets "Fix its rate" (`/portfolio`'s `LockRateModal`) |
| 30 / 60 / 90-day swap | `QuestSwapSheet`, preset to the card's rate and side | `OrderWidget`: the market pages' quote, slippage, approval and `buySwap` |

`QuestChainGate` asks for Ethereum before an Ethereum card or sheet mounts, because they quote on the app's network.

### Trades made anywhere count

`usePlaybookStanding` reads the quest window from the indexer with the Horizon Quest's own pipeline:
- `fetchCompetitionSwaps`, with open swaps valued on-chain through `valueOpenSwaps`;
- `fetchCompetitionBookActivity` + `readCompetitionBooks`;
- `swapPositions` / `bookTradePositions`, which give notional, time held, P/L and expiry, takers only.

It scores every wallet, so rank and entrants are real, and refreshes every minute. After a trade from the dashboard it re-reads at 5s, 15s, 30s, 60s and 120s.

**Classification:**

| On-chain | Row |
|---|---|
| A swap whose `caller` is the Borrow Fixed router: /borrow, /carry, the quest sheet, `LockRateModal`, the API | Fixed-rate loan, which also ticks Carry trade (see Q1) |
| A swap with a 30/60/90-day term | That term's row |
| A Predict trade on a 1-day book, or a 1-day swap | Today's 24h swap (see Q5) |
| Anything else (a 7-day swap, or a trade on Predict's 7-day books) | Not counted |

- **Hold time** stops when a swap leaves the opening wallet (sold or wrapped).
- **Pending ticks:** a trade mined from this browser ticks its row at once and scores nothing until the indexer has it. This uses the store's optimistic swaps, which every swap path already adds, and today's Predict fill.
- **Quest dates:** `NEXT_PUBLIC_PLAYBOOK_QUEST_START` / `_END`. Never the Horizon Quest's `NEXT_PUBLIC_QUEST_*`, because its claims are open until 1 Jan 2027. Unscheduled, the dashboard counts the last 7 days so testers see their trades tick.

## Rules: size and accuracy, so botting doesn't pay

- **A box ticks** with the first trade of at least **$1,000 notional**, held a day or to expiry.
- **Points per trade** = notional ÷ $100 × days held during the quest × term multiplier (1d 1×, 30d 2×, 60d 3×, 90d 4×, the Krystals ladder) × **2 if it called the rate right**. "Right" means in profit at close, at settlement, or at the quest's end if still open.
- **Daily trades** also take the streak multiplier: 1.5× from 3 days, 2× from 7, 2.5× from 14. A missed day resets the streak. One trade counts per UTC day, the biggest.
  - They count the hours until the 00:00 UTC settlement, so trading earlier in the day scores more.

**Why this resists bots:**
- Points are linear in size, so splitting one trade into ten, or across ten wallets, earns exactly the same.
- Dust earns nothing.
- Accuracy rewards being right, not trading often.
- Holding both sides of a market has the same expected points as one directional trade, with less variance, so it isn't an exploit and needs no rule (the flywheel lesson, 2026-10-15).
- Makers earn nothing, as in the Horizon Quest.

**Worked examples:**

| Trade | Points |
|---|---|
| $10,000 Predict trade opened at 12:00 UTC (12 hours to settlement), called right, on a 7-day streak | 100 × 0.5 × 1 × 2 × 2 = 200 |
| $5,000 30-day loan, 5 days into the quest, rates rose | 50 × 5 × 2 × 2 = 1,000 |
| $10,000 90-day swap held all 21 days, wrong side | 100 × 21 × 4 × 1 = 8,400 |

## Prizes ($1,000; round 4 split)

| Pool | Rule | $ |
|---|---|---|
| Top 3 on referral points | $200, $100, $50 | 350 |
| Referral raffle | 6 × $25; a ticket per friend at 1,000+ points, up to 5 | 150 |
| Top 5 on points | $100, $60, $40, then 4th–5th $25 | 250 |
| Every section done | $25 each, up to 6 wallets; more share the pool | 150 |
| 14-day streak | $25 each, up to 4 wallets; more share the pool | 100 |
| **Total** | | **1,000** |

- **Ties** share a rank and split the places they cover equally, as in the Horizon Quest.
- **Club money** nobody qualifies for stays unallocated, and the final calc reports it.
- **The board ranks quest points, never profit.** Size, time and accuracy feed the points.
- **The raffle** was ruled out in round 1 as a lottery risk. Vince asked for one with referrals, so it is built. Counsel
  signs off before launch.

## Moved off the page (kept as options)

Badges, a rotating daily double, streak freezes, a Wordle-style share grid, a tenor-ladder bonus, social proof ("86 questers did today's swap"), weekly fresh starts, squads and a cosmetic daily crate. Any of these can come back one at a time. The research sources are in round 1 of this doc's history.

## Decisions taken (round 4; the brief said to decide)

1. **Carry trade:** every Borrow Fixed router loan ticks both Fixed-rate loan and Carry trade, scoring once. On-chain,
   the router has no carry tag.
2. **A direct `/fix-rate` buy** (fixing a Morpho loan) counts in its term's row, and Aave fixes count as loans.
3. **Size basis is notional; term multipliers stay.** Longer terms are the use case worth showing, and they reward it.
4. **Accuracy stays ×2 on the main board.** It is left out of referral points.
5. **A mainnet 1-day swap counts as the daily trade** alongside Predict's 1-day books. 7-day books and swaps don't.
6. **Name, length and schedule:** "Playbook Quest", 21 days, set by `NEXT_PUBLIC_PLAYBOOK_QUEST_START` / `_END`.
7. **Prize structure:** the split above. Unallocated club money stays with the team, as in Horizon.
8. **Ties** split equally.
9. **The carry card** ranks only trades a wallet can buy itself.

## Not verified here

The sandbox can't reach the chains' RPCs or the indexer:
- the sheets show their own error and empty states;
- live progress can't load.

The sheet mechanics were checked: open, network gate, close. The referral board route, the API's internal endpoint and
the V13 migration were checked by tests and a local server smoke test, but never against the real database, indexer or
RPCs.

Before launch, on the dev host with real wallets:
- send one trade per row, and confirm each ticks within a minute;
- confirm a trade made on /predict, /borrow and a market page ticks too;
- open an invite link in a fresh wallet, sign the Terms and trade, and confirm the referrer's row shows the friend.
